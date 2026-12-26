import { createHash } from "node:crypto";
import { open, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import * as vscode from "vscode";
import { agyExtension, isAgyProcess } from "./environment";

interface AgyOAuthClient {
  clientId: string;
  clientSecret: string;
}

const knownClientIdHash = "bf00c418024ba6bf";
const knownClientSecretHash = "1d2f041093fd95aa";
const maxScanBytes = 1024 * 1024 * 1024;
const scanChunkBytes = 4 * 1024 * 1024;
const scanOverlapBytes = 256;
let cachedOAuthClient: Promise<AgyOAuthClient> | undefined;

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
      if (!isAgyProcess(comm)) return undefined;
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
  const extensionPath = agyExtension()?.extensionPath;
  const candidates = [
    process.env.AGY_BIN?.trim(),
    ...(await runningAgyBinaries()),
    ...pathDirs.map((dir) => join(dir, "agy")),
    join(homedir(), ".gemini", "bin", "agy"),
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
  return cachedOAuthClient ??= findOAuthClient().catch((error) => {
    cachedOAuthClient = undefined;
    throw error;
  });
}

async function findOAuthClient(): Promise<AgyOAuthClient> {
  for (const binary of await oauthCandidateBinaries()) {
    const extracted = await extractOAuthClientFromFile(binary);
    if (extracted) return extracted;
  }
  throw new Error("未在本机找到 AGY OAuth 凭据，请先安装 agy 或在设置中配置 accountManager.agyOAuthClientId 与 accountManager.agyOAuthClientSecret。");
}
