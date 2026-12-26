import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as vscode from "vscode";
import { jwt, string, type AgyTokens } from "../../shared";
import { isAgyIde } from "./environment";

const tokenKey = "antigravityUnifiedStateSync.oauthToken";
const userKey = "antigravityUnifiedStateSync.userStatus";
const pictureKey = "antigravity.profileUrl";
const onboardingKey = "antigravityOnboarding";
const tokenSentinel = "oauthTokenInfoSentinelKey";
const userSentinel = "userStatusSentinelKey";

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

export class AgyState {
  constructor(private readonly globalStoragePath?: string) {}

  async read(preferredEmail?: string): Promise<ReturnType<typeof decodeState>> {
    const paths = await this.databasePaths();
    let fallback: ReturnType<typeof decodeState>;
    for (const path of paths) {
      const decoded = await this.readFrom(path).catch(() => undefined);
      if (!decoded) continue;
      if (!preferredEmail || decoded.email === preferredEmail) return decoded;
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
