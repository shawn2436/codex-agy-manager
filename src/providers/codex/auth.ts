import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { jwt, number, object, string, type CodexTokens, type Json } from "../../shared";
import { withFileLock } from "../../store";

const authClaim = "https://api.openai.com/auth";

function authPath(): string {
  const codexHome = process.env.CODEX_HOME?.trim().replace(/^['"]|['"]$/g, "");
  return join(codexHome || join(homedir(), ".codex"), "auth.json");
}

export function identity(tokens: CodexTokens) {
  const id = jwt(tokens.idToken);
  const access = jwt(tokens.accessToken);
  const claims = object(id[authClaim]);
  const accessClaims = object(access[authClaim]);
  const profileClaim = "https://api.openai.com/profile";
  const email = [id.email, id.preferred_username, id.upn, object(id[profileClaim]).email,
    access.email, access.preferred_username, access.upn, object(access[profileClaim]).email]
    .map(string).find((value) => value !== undefined);
  return {
    accountId: tokens.accountId ?? ([
      claims.chatgpt_account_id, claims.account_id, accessClaims.chatgpt_account_id, accessClaims.account_id
    ].map(string).find((value) => value !== undefined)),
    userId: string(claims.chatgpt_user_id) ?? string(accessClaims.chatgpt_user_id) ??
      string(accessClaims.user_id) ?? string(id.sub),
    email: email?.toLowerCase()
  };
}

export function parseTokens(data: Json, previous?: CodexTokens, updatedAt = Date.now()): CodexTokens {
  const accessToken = string(data.access_token);
  const idToken = string(data.id_token) ?? previous?.idToken;
  if (!accessToken || !idToken) throw new Error("Codex 登录凭据不完整。");
  const tokens: CodexTokens = {
    accessToken,
    idToken,
    refreshToken: string(data.refresh_token) ?? previous?.refreshToken,
    accountId: string(data.account_id) ?? previous?.accountId,
    updatedAt
  };
  return { ...tokens, accountId: identity(tokens).accountId };
}

export async function currentFile(): Promise<{ raw: string; tokens?: CodexTokens } | undefined> {
  let raw: string;
  try {
    raw = await readFile(authPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("无法读取 Codex auth.json。");
  }
  try {
    const data = object(JSON.parse(raw));
    const tokens = object(data.tokens);
    const updatedAt = Date.parse(string(data.last_refresh) ?? "") || 0;
    return { raw, tokens: string(tokens.access_token) ? parseTokens(tokens, undefined, updatedAt) : undefined };
  } catch {
    throw new Error("Codex auth.json 格式无效。");
  }
}

export async function writeAuth(tokens: CodexTokens, expected?: string): Promise<boolean> {
  const path = authPath();
  const dir = dirname(path);
  const temporary = join(dir, `.auth.json.${process.pid}.${randomUUID()}.tmp`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: {
        id_token: tokens.idToken,
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        account_id: tokens.accountId
      },
      last_refresh: new Date(tokens.updatedAt || Date.now()).toISOString()
    }, null, 2), { flag: "wx", mode: 0o600 });
    return await withFileLock("codex", async () => {
      if (expected !== undefined && await readFile(path, "utf8").catch(() => undefined) !== expected) return false;
      await rename(temporary, path);
      return true;
    });
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export function expiry(token: string): number {
  return number(jwt(token).exp) ?? 0;
}
