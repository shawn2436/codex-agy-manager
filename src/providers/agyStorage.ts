import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, readlink, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import * as vscode from "vscode";
import { jwt, object, resetTime, string, type AgyTokens } from "../shared";

export interface AgyOAuthClient {
  clientId: string;
  clientSecret: string;
}

const credentialFile = join(homedir(), ".gemini", "jetski-standalone-oauth-token");
const credentialService = "gemini:antigravity";
const knownClientIdHash = "bf00c418024ba6bf";
const knownClientSecretHash = "1d2f041093fd95aa";
const maxScanBytes = 1024 * 1024 * 1024;
const scanChunkBytes = 4 * 1024 * 1024;
const scanOverlapBytes = 256;
let cachedOAuthClient: AgyOAuthClient | undefined;

const tokenKey = "antigravityUnifiedStateSync.oauthToken";
const userKey = "antigravityUnifiedStateSync.userStatus";
const pictureKey = "antigravity.profileUrl";
const onboardingKey = "antigravityOnboarding";
const tokenSentinel = "oauthTokenInfoSentinelKey";
const userSentinel = "userStatusSentinelKey";

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

async function runningAgyBinaries(): Promise<string[]> {
  const uid = process.getuid?.();
  const entries = await readdir("/proc").catch(() => [] as string[]);
  const found = await Promise.all(entries.filter((entry) => /^\d+$/.test(entry)).map(async (entry) => {
    const procDir = `/proc/${entry}`;
    try {
      if ((await stat(procDir)).uid !== uid) return undefined;
      const comm = (await readFile(join(procDir, "comm"), "utf8")).trim();
      if (comm !== "agy" && !comm.startsWith("agy-") && !comm.startsWith("language_server")) return undefined;
      return await readlink(join(procDir, "exe"));
    } catch {
      return undefined;
    }
  }));
  return found.filter((entry): entry is string => Boolean(entry));
}

async function oauthCandidateBinaries(): Promise<string[]> {
  const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const antigravityDirs = await Promise.all(
    [...pathDirs.map((dir) => join(dir, "antigravity")), join(homedir(), ".local", "bin", "antigravity")]
      .map((entry) => realpath(entry).then(dirname, () => undefined))
  );
  const extensionPath = (vscode.extensions.getExtension("google.google-antigravity") ??
    vscode.extensions.getExtension("google.antigravity"))?.extensionPath;
  const candidates = [
    process.env.AGY_BIN?.trim(),
    ...(await runningAgyBinaries()),
    ...pathDirs.map((dir) => join(dir, "agy")),
    join(homedir(), ".local", "bin", "agy"),
    "/usr/local/bin/agy",
    "/usr/bin/agy",
    ...antigravityDirs.filter((dir): dir is string => Boolean(dir)).map((dir) => join(dir, "resources", "bin", "language_server")),
    ...(extensionPath ? [join(extensionPath, "bin", "language_server_linux_x64"), join(extensionPath, "bin", "language_server")] : []),
    join(dirname(process.execPath), "resources", "bin", "language_server"),
    join(homedir(), ".local", "opt", "Antigravity-x64", "resources", "bin", "language_server"),
    "/usr/share/antigravity/resources/bin/language_server",
    "/opt/Antigravity/resources/bin/language_server"
  ].filter((entry): entry is string => Boolean(entry));
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const target = await realpath(candidate).catch(() => candidate);
    if (seen.has(target)) continue;
    seen.add(target);
    const info = await stat(target).catch(() => undefined);
    if (info?.isFile() && info.size > 0 && info.size <= maxScanBytes) resolved.push(target);
  }
  return resolved;
}

async function extractOAuthClientFromFile(filePath: string): Promise<AgyOAuthClient | undefined> {
  const ids = new Set<string>();
  const secrets = new Set<string>();
  let matchedId: string | undefined;
  let matchedSecret: string | undefined;
  const handle = await open(filePath, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const buffer = Buffer.allocUnsafe(scanChunkBytes);
    let tail = "";
    let position = 0;
    while (position < maxScanBytes) {
      const { bytesRead } = await handle.read(buffer, 0, scanChunkBytes, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const text = tail + buffer.subarray(0, bytesRead).toString("latin1");
      if (!matchedId) {
        for (const match of text.matchAll(/\d{10,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com/g)) {
          ids.add(match[0]);
          if (shortHash(match[0]) === knownClientIdHash) {
            matchedId = match[0];
            break;
          }
        }
      }
      if (!matchedSecret) {
        for (const match of text.matchAll(/GOCSPX-[A-Za-z0-9_-]{28}/g)) {
          secrets.add(match[0]);
          if (shortHash(match[0]) === knownClientSecretHash) {
            matchedSecret = match[0];
            break;
          }
        }
      }
      if (matchedId && matchedSecret) return { clientId: matchedId, clientSecret: matchedSecret };
      tail = text.length > scanOverlapBytes ? text.slice(-scanOverlapBytes) : text;
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  const clientId = matchedId ?? (ids.size === 1 ? [...ids][0] : undefined);
  const clientSecret = matchedSecret ?? (secrets.size === 1 ? [...secrets][0] : undefined);
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

export async function resolveAgyOAuthClient(): Promise<AgyOAuthClient> {
  const config = vscode.workspace.getConfiguration("accountManager");
  const configuredId = config.get<string>("agyOAuthClientId", "").trim();
  const configuredSecret = config.get<string>("agyOAuthClientSecret", "").trim();
  if (configuredId && configuredSecret) {
    return { clientId: configuredId, clientSecret: configuredSecret };
  }
  if (cachedOAuthClient) return cachedOAuthClient;
  for (const binary of await oauthCandidateBinaries()) {
    const extracted = await extractOAuthClientFromFile(binary);
    if (extracted) {
      cachedOAuthClient = extracted;
      return extracted;
    }
  }
  throw new Error("未在本机找到 AGY OAuth 凭据，请先安装 agy 或在设置中配置 accountManager.agyOAuthClientId 与 accountManager.agyOAuthClientSecret。");
}

function secretTool(args: string[], input?: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const command = spawn("secret-tool", args, { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => command.kill(), 3500);
    command.stdout.on("data", (data: Buffer) => chunks.push(data));
    command.stdin.on("error", () => undefined);
    command.on("error", () => resolve(undefined));
    command.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? Buffer.concat(chunks).toString("utf8") : undefined);
    });
    command.stdin.end(input);
  });
}

function decodeCredential(value: string | undefined): AgyTokens | undefined {
  if (!value?.trim()) return undefined;
  try {
    const data = object(JSON.parse(value.trim().startsWith("{") ? value : Buffer.from(value, "base64").toString("utf8")));
    const token = object(data.token ?? data);
    const accessToken = string(token.access_token) ?? "";
    const refreshToken = string(token.refresh_token);
    if (!accessToken && !refreshToken) return undefined;
    const expiry = resetTime(token.expiry);
    return {
      accessToken,
      refreshToken,
      expiresAt: expiry ? Date.parse(expiry) : undefined,
      idToken: string(data.id_token ?? token.id_token),
      isGcpTos: data.is_gcp_tos === true
    };
  } catch {
    return undefined;
  }
}

export async function systemTokens(): Promise<AgyTokens | undefined> {
  const stored = decodeCredential(await secretTool(["lookup", "service", credentialService, "username", "antigravity"])) ??
    decodeCredential(await secretTool(["lookup", "service", credentialService]));
  return stored ?? decodeCredential(await readFile(credentialFile, "utf8").catch(() => undefined));
}

export async function writeSystemTokens(tokens: AgyTokens): Promise<void> {
  const raw = JSON.stringify({
    token: {
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      token_type: "Bearer",
      expiry: new Date(tokens.expiresAt ?? 0).toISOString()
    },
    id_token: tokens.idToken ?? ""
  });
  const temporary = `${credentialFile}.${randomUUID()}.tmp`;
  await mkdir(dirname(credentialFile), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, raw, { flag: "wx", mode: 0o600 });
    await rename(temporary, credentialFile);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  await secretTool(["store", `--label=${credentialService}`, "service", credentialService, "username", "antigravity"], raw);
}

function varint(value: number): Buffer {
  let remaining = BigInt(value);
  const bytes: number[] = [];
  while (remaining >= 128n) {
    bytes.push(Number((remaining & 127n) | 128n));
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function lengthField(field: number, data: string | Buffer): Buffer {
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]);
}

function numberField(field: number, value: number): Buffer {
  return Buffer.concat([varint(field * 8), varint(value)]);
}

function unified(sentinel: string, payload: Buffer): string {
  const row = lengthField(1, payload.toString("base64"));
  return lengthField(1, Buffer.concat([lengthField(1, sentinel), lengthField(2, row)])).toString("base64");
}

function encodeState(email: string, tokens: AgyTokens): Array<[string, string | null]> {
  const oauth = Buffer.concat([
    lengthField(1, tokens.accessToken),
    lengthField(2, "Bearer"),
    lengthField(3, tokens.refreshToken ?? ""),
    lengthField(4, numberField(1, Math.max(0, Math.floor((tokens.expiresAt ?? 0) / 1000)))),
    ...(tokens.idToken ? [lengthField(5, tokens.idToken)] : []),
    ...(tokens.isGcpTos && !/@(?:gmail|googlemail)\.com$/i.test(email) ? [numberField(6, 1)] : [])
  ]);
  const userStatus = tokens.userStatus ?? unified(userSentinel, Buffer.concat([
    lengthField(3, email), lengthField(7, email)
  ]));
  return [
    [tokenKey, unified(tokenSentinel, oauth)],
    [userKey, userStatus],
    [onboardingKey, "true"],
    [pictureKey, tokens.picture ?? null]
  ];
}

function fields(data: Buffer): Map<number, Buffer | bigint> {
  let offset = 0;
  const result = new Map<number, Buffer | bigint>();
  const read = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    throw new Error("AGY 状态编码无效。");
  };

  while (offset < data.length) {
    const tag = Number(read());
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      result.set(field, read());
    } else if (wire === 2) {
      const length = Number(read());
      if (length > data.length - offset) throw new Error("AGY 状态编码无效。");
      result.set(field, data.subarray(offset, offset + length));
      offset += length;
    } else if ((wire === 1 || wire === 5) && data.length - offset >= (wire === 1 ? 8 : 4)) {
      offset += wire === 1 ? 8 : 4;
    } else {
      throw new Error("AGY 状态编码无效。");
    }
  }
  return result;
}

function bytes(value: Buffer | bigint | undefined): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.alloc(0);
}

function payload(value: string, sentinel: string): Map<number, Buffer | bigint> {
  const entry = fields(bytes(fields(Buffer.from(value, "base64")).get(1)));
  if (bytes(entry.get(1)).toString() !== sentinel) return new Map();
  const row = fields(bytes(entry.get(2)));
  return fields(Buffer.from(bytes(row.get(1)).toString(), "base64"));
}

function decodeState(oauth: string, userStatus?: string, picture?: string): { email?: string; tokens: AgyTokens } | undefined {
  const token = payload(oauth, tokenSentinel);
  const accessToken = bytes(token.get(1)).toString();
  const refreshToken = bytes(token.get(3)).toString() || undefined;
  if (!accessToken && !refreshToken) return undefined;
  const status = userStatus ? payload(userStatus, userSentinel) : new Map();
  const idToken = bytes(token.get(5)).toString() || undefined;
  const email = [status.get(7), status.get(3)]
    .map((value) => bytes(value).toString().trim().toLowerCase())
    .find((value) => /^[^\s@]+@[^\s@]+$/.test(value))
    ?? string(jwt(idToken).email)?.toLowerCase();
  const expiry = fields(bytes(token.get(4))).get(1);
  return {
    email,
    tokens: {
      accessToken,
      refreshToken,
      expiresAt: typeof expiry === "bigint" && expiry > 0n ? Number(expiry) * 1000 : undefined,
      idToken,
      isGcpTos: token.get(6) === 1n,
      picture,
      userStatus: email ? userStatus : undefined
    }
  };
}

const sqliteScript = `
import json, pathlib, sqlite3, sys
path, operation = sys.argv[1:]
uri = pathlib.Path(path).resolve().as_uri()
with sqlite3.connect(uri + ('?mode=ro' if operation == 'read' else '?mode=rw'), uri=True, timeout=5) as db:
    if operation == 'read':
        keys = json.load(sys.stdin)
        marks = ','.join('?' for _ in keys)
        rows = {}
        for k, v in db.execute(f'SELECT key, value FROM ItemTable WHERE key IN ({marks})', keys):
            rows[k] = v.decode('utf-8', 'ignore') if isinstance(v, bytes) else v
        sys.stdout.write(json.dumps(rows))
    else:
        db.execute('BEGIN IMMEDIATE')
        for key, value in json.load(sys.stdin):
            if value is None:
                db.execute('DELETE FROM ItemTable WHERE key = ?', (key,))
            else:
                db.execute('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)', (key, value))
`;

function runSqlite(path: string, operation: "read" | "write", input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", sqliteScript, path, operation], { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), 8000);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stdin.on("error", () => undefined);
    child.on("error", () => reject(new Error("无法启动本机 Python 3 SQLite，请确认已安装 python3。")));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(new Error("无法访问 AGY 状态库，请检查文件及权限。"));
    });
    child.stdin.end(input);
  });
}

export function isAgyIde(): boolean {
  return /antigravity/i.test(vscode.env.appName) || /antigravity/i.test(process.execPath);
}

export class AgyState {
  constructor(private readonly globalStoragePath?: string) {}

  async read(preferredEmail?: string): Promise<ReturnType<typeof decodeState>> {
    const paths = await this.databasePaths();
    let fallback: ReturnType<typeof decodeState>;
    for (const path of paths) {
      const decoded = await this.readFrom(path).catch(() => undefined);
      if (!decoded) continue;
      if (preferredEmail && decoded.email === preferredEmail) return decoded;
      fallback ??= decoded;
    }
    return fallback;
  }

  async write(email: string, tokens: AgyTokens): Promise<void> {
    const paths = await this.databasePaths();
    if (!paths.length) throw new Error("未找到本机 Antigravity 或 VS Code 的 state.vscdb。");
    let target = paths[0];
    for (const path of paths) {
      if (await this.readFrom(path).catch(() => undefined)) {
        target = path;
        break;
      }
    }
    await runSqlite(target, "write", JSON.stringify(encodeState(email, tokens)));
  }

  private async readFrom(path: string): Promise<ReturnType<typeof decodeState>> {
    const raw = await runSqlite(path, "read", JSON.stringify([tokenKey, userKey, pictureKey]));
    const rows = JSON.parse(raw) as Record<string, string | undefined>;
    return rows[tokenKey] ? decodeState(rows[tokenKey], rows[userKey], rows[pictureKey]) : undefined;
  }

  private async databasePaths(): Promise<string[]> {
    const candidates: string[] = [];
    if (this.globalStoragePath) {
      candidates.push(join(dirname(this.globalStoragePath), "state.vscdb"));
    }
    const agy = ["Antigravity", "Antigravity IDE"];
    if (vscode.env.appName.includes("Antigravity IDE")) agy.reverse();
    const products = isAgyIde() ? [...agy, "Code"] : ["Code", ...agy];
    const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
    const roots = [...new Set([config, join(homedir(), ".config")])];
    for (const product of products) {
      for (const root of roots) {
        candidates.push(join(root, product, "User", "globalStorage", "state.vscdb"));
      }
    }
    const existing: string[] = [];
    for (const path of new Set(candidates)) {
      if (await stat(path).then((entry) => entry.isFile(), () => false)) existing.push(path);
    }
    return existing;
  }
}
