import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { object, resetTime, string, type AgyTokens } from "../../shared";

const credentialFile = join(homedir(), ".gemini", "jetski-standalone-oauth-token");
const credentialService = "gemini:antigravity";

function secretTool(args: string[], input?: string): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const command = spawn("secret-tool", args, { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    const writeFailed = () => reject(new Error("AGY 状态库和凭据文件已更新，但 Linux 密钥环同步失败，可能仍保留旧账户。请检查密钥环后重试。"));
    const timer = setTimeout(() => command.kill(), 3500);
    command.stdout.on("data", (data: Buffer) => chunks.push(data));
    command.stdin.on("error", () => undefined);
    command.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (input !== undefined && error.code !== "ENOENT") writeFailed();
      else resolve(undefined);
    });
    command.on("close", (code) => {
      clearTimeout(timer);
      if (input !== undefined && code !== 0) writeFailed();
      else resolve(code === 0 ? Buffer.concat(chunks).toString("utf8") : undefined);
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
  try {
    await mkdir(dirname(credentialFile), { recursive: true, mode: 0o700 });
    await writeFile(temporary, raw, { flag: "wx", mode: 0o600 });
    await rename(temporary, credentialFile);
  } catch {
    throw new Error("AGY 状态库已更新，但 Linux 凭据文件写入失败。");
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  await secretTool(["store", `--label=${credentialService}`, "service", credentialService, "username", "antigravity"], raw);
}
