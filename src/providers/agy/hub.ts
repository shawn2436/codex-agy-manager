import { request as http } from "node:http";
import { request as https } from "node:https";
import { readFile, readdir, readlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { object, string, type Json } from "../../shared";
import { agyExtension, isAgyIde, isAgyProcess } from "./environment";

const service = "exa.language_server_pb.LanguageServerService";

interface Backend {
  pid: number;
  ppid: number;
  started: string;
  name: "agy" | "language_server";
  executable: string;
  args: string[];
}

interface Session {
  pid: number;
  port: number;
  tls: boolean;
  csrf: string;
  extensionPort?: number;
  extensionCsrf?: string;
}

interface LiveSession {
  session: Session;
  status: Json;
}

export type AgySessions = Map<string, LiveSession>;

function option(args: string[], name: string): string | undefined {
  const index = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  if (index === -1) return undefined;
  return args[index] === name ? args[index + 1] : args[index].slice(name.length + 1);
}

function validPort(raw: string | undefined): number | undefined {
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

async function childProcesses(): Promise<string[]> {
  const tasks = `/proc/${process.pid}/task`;
  const threads = await readdir(tasks);
  const children = await Promise.all(threads.map((thread) => readFile(join(tasks, thread, "children"), "utf8")));
  return children.join(" ").trim().split(/\s+/);
}

async function backends(includeAll = false): Promise<Backend[]> {
  const processes = includeAll ? await readdir("/proc") : await childProcesses();
  const uid = process.getuid?.();
  const candidates = await Promise.all(processes.filter((entry) => /^\d+$/.test(entry)).map(async (entry) => {
    const path = `/proc/${entry}`;
    try {
      if ((await stat(path)).uid !== uid) return undefined;
      const name = (await readFile(join(path, "comm"), "utf8")).trim();
      if (!isAgyProcess(name)) return undefined;
      const executable = await readlink(join(path, "exe"));
      const statText = await readFile(join(path, "stat"), "utf8");
      const closeParen = statText.lastIndexOf(")");
      const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
      const ppid = Number(fields[1]);
      const started = fields[19];
      if (!includeAll && ppid !== process.pid) return undefined;
      const files = await readFile(join(path, "cmdline"), "utf8");
      const args = files.split("\0").filter(Boolean);
      const binary = basename(executable);
      if (/^language_server(?:$|[._ -])/.test(binary)) {
        return { pid: Number(entry), ppid, started, name: "language_server" as const, executable, args };
      }
      if (/^agy(?:$|[._ -])/.test(binary) && option(args, "--hub-port")) {
        return { pid: Number(entry), ppid, started, name: "agy" as const, executable, args };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }));

  const hostDir = dirname(process.execPath);
  const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const extensionPath = agyExtension()?.extensionPath;
  function score(candidate: Backend): number {
    const belongsTo = (directory: string) => {
      const path = relative(directory, candidate.executable);
      return path !== ".." && !path.startsWith("../");
    };
    const matchesWorkspace = workspaceDir && option(candidate.args, "--add-dir") === workspaceDir ? 5 : 0;
    return (candidate.ppid === process.pid ? 20 : 0) +
      (belongsTo(hostDir) || (extensionPath && belongsTo(extensionPath)) ? 10 : 0) +
      matchesWorkspace +
      (candidate.name === (isAgyIde() ? "language_server" : "agy") ? 1 : 0);
  }
  const valid = candidates.filter((candidate): candidate is Backend => candidate !== undefined);
  return valid.sort((a, b) => score(b) - score(a) || b.pid - a.pid);
}

async function listeningPorts(pid: number): Promise<number[]> {
  const fdPath = `/proc/${pid}/fd`;
  const [fds, ...tables] = await Promise.all([
    readdir(fdPath),
    ...["tcp", "tcp6"].map((name) => readFile(`/proc/${pid}/net/${name}`, "utf8").catch(() => ""))
  ]);
  const links = await Promise.all(fds.map((fd) => readlink(join(fdPath, fd)).catch(() => "")));
  const inodes = new Set(links.flatMap((link) => /^socket:\[(\d+)\]$/.exec(link)?.[1] ?? []));
  const ports = new Set<number>();
  for (const line of tables.join("\n").split("\n")) {
    const [, local, , state, , , , , , inode] = line.trim().split(/\s+/);
    if (state !== "0A" || !inodes.has(inode)) continue;
    const [address, hex] = local.split(":");
    if (/^(?:00000000|[0-9A-F]{6}7F|0{32}|0{24}01000000|0{16}FFFF0000[0-9A-F]{6}7F)$/i.test(address)) {
      ports.add(Number.parseInt(hex, 16));
    }
  }
  return [...ports];
}

function loopback(
  port: number,
  tls: boolean,
  path: string,
  payload?: Json,
  csrf?: string,
  timeout = 1500
): Promise<string> {
  return new Promise((resolve, reject) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const request = (tls ? https : http)({
      hostname: "127.0.0.1",
      port,
      path,
      method: body === undefined ? "GET" : "POST",
      rejectUnauthorized: false,
      agent: false,
      signal: AbortSignal.timeout(timeout),
      headers: body === undefined ? { "Cache-Control": "no-cache" } : {
        "Content-Type": "application/json",
        Accept: "application/json",
        "Connect-Protocol-Version": "1",
        "x-codeium-csrf-token": csrf,
        "Content-Length": Buffer.byteLength(body)
      }
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        response.resume();
        reject(new Error(`AGY 本地 RPC 失败（HTTP ${status}）。`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) request.destroy();
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function rpc(session: Session, method: string, payload: Json = {}, timeout = 4500): Promise<Json> {
  const raw = await loopback(session.port, session.tls, `/${service}/${method}`, payload, session.csrf, timeout);
  return object(JSON.parse(raw));
}

async function processCsrf(pid: number): Promise<string | undefined> {
  const prefix = "ANTIGRAVITY_SERVER_CSRF_TOKEN=";
  const raw = await readFile(`/proc/${pid}/environ`, "utf8").catch(() => "");
  return raw.split("\0").find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
}

async function hubCsrf(port: number, pid: number): Promise<string | undefined> {
  const home = join(homedir(), ".gemini");
  const dirs = ["antigravity", ...await readdir(home).catch(() => [])];
  const paths = [...new Set([join(home, "daemon"), ...dirs.map((entry) => join(home, entry, "daemon"))])];
  for (const folder of paths) {
    try {
      const data = object(JSON.parse(await readFile(join(folder, `hub_${port}.json`), "utf8")));
      if ((data.pid === undefined || Number(data.pid) === pid) &&
          (data.httpPort === undefined || Number(data.httpPort) === port)) {
        const token = string(data.csrfToken);
        if (token) return token;
      }
    } catch {
      continue;
    }
  }
  const html = await loopback(port, false, "/").catch(() => "");
  return /csrfToken"?\s*:\s*"([^"]+)"/i.exec(html)?.[1];
}

export function statusEmail(status: Json): string | undefined {
  return string(status.email)?.toLowerCase();
}

export class AgyHub {
  private cached?: { started: string; session: Session };

  async current(): Promise<LiveSession | undefined> {
    const list = await backends().catch(() => []);
    if (list.length !== 1) return undefined;
    return this.probeBackend(list[0]);
  }

  private async probeBackend(backend: Backend): Promise<LiveSession | undefined> {
    if (backend.ppid === process.pid && this.cached?.session.pid === backend.pid && this.cached.started === backend.started) {
      const { session } = this.cached;
      const status = await this.status(session).catch(() => undefined);
      if (status) return { session, status };
      this.cached = undefined;
    }
    const ports = await listeningPorts(backend.pid).catch((): number[] => []);
    const hubPort = validPort(option(backend.args, "--hub-port"));
    const httpsPort = validPort(option(backend.args, "--https_server_port"));
    const httpPort = validPort(option(backend.args, "--http_server_port"));
    const csrf = option(backend.args, "--csrf_token") || await processCsrf(backend.pid) ||
      (hubPort && ports.includes(hubPort) ? await hubCsrf(hubPort, backend.pid) : undefined);
    const extensionPort = validPort(option(backend.args, "--extension_server_port"));
    const extensionCsrf = option(backend.args, "--extension_server_csrf_token");
    if (!csrf) return undefined;
    const nonHub = ports.filter((port) => port !== hubPort);
    const ordered = [...new Set([httpsPort, httpPort, ...nonHub, hubPort])]
      .filter((port): port is number => port !== undefined && ports.includes(port));
    const probes = await Promise.all(ordered.map(async (port) => {
      const schemes = port === httpPort || (port === hubPort && port !== httpsPort) ? [false, true] : [true, false];
      for (const tls of schemes) {
        const session: Session = { pid: backend.pid, port, tls, csrf, extensionPort, extensionCsrf };
        const status = await this.status(session).catch(() => undefined);
        if (status) return { session, status };
      }
      return undefined;
    }));
    const hit = probes.find((probe) => probe !== undefined);
    if (hit && backend.ppid === process.pid) this.cached = { started: backend.started, session: hit.session };
    return hit;
  }

  async sessions(): Promise<AgySessions> {
    const list = await backends(true).catch(() => []);
    const hits = await Promise.all(list.map((backend) => this.probeBackend(backend)));
    const result: AgySessions = new Map();
    for (const hit of hits) {
      if (!hit) continue;
      const address = statusEmail(hit.status);
      if (address && !result.has(address)) result.set(address, hit);
    }
    return result;
  }

  async verify(session: Session, email: string): Promise<boolean> {
    return statusEmail(await this.status(session).catch(() => ({}))) === email;
  }

  async quota(session: Session): Promise<Json> {
    for (const forceRefresh of [true, false]) {
      try {
        const res = await rpc(session, "RetrieveUserQuotaSummary", { forceRefresh }, forceRefresh ? 8000 : 3000);
        if (Object.keys(object(res.response)).length > 0) return res;
      } catch {
        if (!forceRefresh) throw new Error("AGY 本地额度查询失败。");
      }
      if (forceRefresh) await delay(300);
    }
    return {};
  }

  accessToken(session: Session): Promise<Json> {
    return rpc(session, "GetHubOAuthAccessToken");
  }

  async synchronize(email: string): Promise<boolean> {
    const list = await backends().catch(() => []);
    if (list.length !== 1) return false;
    const backend = list[0];
    const current = await this.probeBackend(backend);
    if (!current || !statusEmail(current.status)) return false;
    if (statusEmail(current.status) === email) return true;

    this.cached = undefined;
    if (backend.name === "language_server") {
      await rpc(current.session, "Restart", {}, 2000).catch(() => undefined);
    } else {
      void this.syncEditor();
    }
    const deadline = Date.now() + 4000;
    do {
      await delay(250);
      const live = await this.current();
      if (!live || statusEmail(live.status) !== email) continue;
      if (live.session.extensionPort && live.session.extensionCsrf) {
        void rpc(live.session, "ReconnectExtensionServer", {
          extensionServerPort: live.session.extensionPort,
          extensionServerCsrfToken: live.session.extensionCsrf
        }).catch(() => undefined);
      }
      return true;
    } while (Date.now() < deadline);
    return false;
  }

  private async syncEditor(): Promise<void> {
    const commands = await Promise.resolve(vscode.commands.getCommands(true)).catch((): string[] => []);
    for (const command of [
      "antigravity.handleAuthRefresh",
      "antigravity.reconnect",
      "antigravity.triggerUpdate",
      "antigravity.connectHub"
    ]) {
      if (!commands.includes(command)) continue;
      const done = await Promise.race([
        Promise.resolve(vscode.commands.executeCommand(command)).then(() => true, () => false),
        delay(1200, false, { ref: false })
      ]);
      if (done) return;
    }
  }

  private async status(session: Session): Promise<Json> {
    return object((await rpc(session, "GetUserStatus", {}, 1400)).userStatus);
  }
}
