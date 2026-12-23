import { request as http } from "node:http";
import { request as https } from "node:https";
import { readFile, readdir, readlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { object, string, type Json } from "../shared";
import { isAgyIde } from "./agyStorage";

const service = "exa.language_server_pb.LanguageServerService";

interface Backend {
  pid: number;
  ppid: number;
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

function option(args: string[], name: string): string | undefined {
  const index = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  if (index === -1) return undefined;
  return args[index] === name ? args[index + 1] : args[index].slice(name.length + 1);
}

function validPort(raw: string | undefined): number | undefined {
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

async function backends(): Promise<Backend[]> {
  const processes = await readdir("/proc");
  const uid = process.getuid?.();
  const candidates = await Promise.all(processes.filter((entry) => /^\d+$/.test(entry)).map(async (entry) => {
    const path = `/proc/${entry}`;
    try {
      if ((await stat(path)).uid !== uid) return undefined;
      const name = (await readFile(join(path, "comm"), "utf8")).trim();
      if (name !== "agy" && !name.startsWith("agy-") && !name.startsWith("language_server")) return undefined;
      const executable = await readlink(join(path, "exe"));
      const statText = await readFile(join(path, "stat"), "utf8");
      const closeParen = statText.lastIndexOf(")");
      const ppid = closeParen === -1 ? 0 : Number(statText.slice(closeParen + 2).trim().split(/\s+/)[1]) || 0;
      const files = await readFile(join(path, "cmdline"), "utf8");
      const args = files.split("\0").filter(Boolean);
      const binary = basename(executable);
      if (/^language_server(?:$|[_-])/.test(binary)) {
        return { pid: Number(entry), ppid, name: "language_server" as const, executable, args };
      }
      if (/^agy(?:$|[_-])/.test(binary) && option(args, "--hub-port")) {
        return { pid: Number(entry), ppid, name: "agy" as const, executable, args };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }));

  const hostDir = dirname(process.execPath);
  const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const extensionPath = (vscode.extensions.getExtension("google.google-antigravity") ??
    vscode.extensions.getExtension("google.antigravity"))?.extensionPath;
  function score(candidate: Backend): number {
    const belongsTo = (directory: string) => {
      const path = relative(directory, candidate.executable);
      return path !== ".." && !path.startsWith("../");
    };
    const matchesWorkspace = workspaceDir && option(candidate.args, "--add-dir") === workspaceDir ? 5 : 0;
    return (belongsTo(hostDir) || (extensionPath && belongsTo(extensionPath)) ? 10 : 0) +
      matchesWorkspace +
      (candidate.name === (isAgyIde() ? "language_server" : "agy") ? 1 : 0);
  }
  const valid = candidates.filter((candidate): candidate is Backend => candidate !== undefined);
  const owned = valid.filter((c) => c.ppid === process.pid || c.ppid === process.ppid);
  const pool = owned.length ? owned : valid;
  return pool.sort((a, b) => score(b) - score(a) || b.pid - a.pid);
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
  private cached?: Session;

  async current(): Promise<{ session: Session; status: Json } | undefined> {
    const list = await backends().catch(() => []);
    if (this.cached && list[0]?.pid === this.cached.pid) {
      const status = await this.status(this.cached).catch(() => undefined);
      if (status) return { session: this.cached, status };
      this.cached = undefined;
    }

    for (const backend of list) {
      const hit = await this.probeBackend(backend);
      if (hit) {
        this.cached = hit.session;
        return hit;
      }
    }
    this.cached = undefined;
    return undefined;
  }

  private async probeBackend(backend: Backend): Promise<{ session: Session; status: Json } | undefined> {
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
    return probes.find((probe) => probe !== undefined);
  }

  async verify(session: Session, email: string): Promise<boolean> {
    return statusEmail(await this.status(session).catch(() => ({}))) === email;
  }

  async quota(session: Session): Promise<Json> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await rpc(session, "RetrieveUserQuotaSummary", { forceRefresh: true }, 5000);
        if (Object.keys(object(res.response)).length > 0) return res;
      } catch {
        if (attempt === 1) throw new Error("AGY 本地额度查询失败。");
      }
      if (attempt === 0) await delay(500);
    }
    return {};
  }

  accessToken(session: Session): Promise<Json> {
    return rpc(session, "GetHubOAuthAccessToken");
  }

  async synchronize(email: string, before?: Awaited<ReturnType<AgyHub["current"]>>): Promise<boolean> {
    const list = await backends().catch(() => []);
    const activeSessions = (await Promise.all(list.map((b) => this.probeBackend(b))))
      .filter((item): item is { session: Session; status: Json } => item !== undefined);
    const primary = activeSessions[0] ?? before;
    if (!primary) return false;

    const stale = activeSessions.filter((item) => statusEmail(item.status) !== email);
    if (stale.length === 0 && await this.verify(primary.session, email)) return true;

    const targets = stale.length ? stale : [primary];
    const isLsp = list.some((b) => b.pid === primary.session.pid && b.name === "language_server");
    if (isLsp) {
      await Promise.all(targets.map((item) => rpc(item.session, "Restart", {}, 2000).catch(() => undefined)));
    } else {
      for (const item of targets) {
        try {
          process.kill(item.session.pid, "SIGTERM");
        } catch {
          continue;
        }
      }
      await delay(250);
      void this.syncEditor();
    }

    this.cached = undefined;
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
