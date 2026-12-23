import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { CancellationToken } from "vscode";
import {
  authorize, cancellationSignal, HttpError, jwt, number, object, requestJson, resetTime, string,
  type Account, type CodexTokens, type Json, type Quota
} from "../shared";
import type { Store } from "../store";

const clientId = "app_EMoamEEZ73f0CkXaXp7hrann";
const tokenEndpoint = "https://auth.openai.com/oauth/token";
const usageEndpoint = "https://chatgpt.com/backend-api/wham/usage";
const authClaim = "https://api.openai.com/auth";

function authPath(): string {
  const codexHome = process.env.CODEX_HOME?.trim().replace(/^['"]|['"]$/g, "");
  return join(codexHome || join(homedir(), ".codex"), "auth.json");
}

function identity(tokens: CodexTokens) {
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

function matches(account: Account, current: ReturnType<typeof identity>): boolean {
  if (account.accountId && current.accountId && account.accountId !== current.accountId) return false;
  if (account.userId && current.userId) return account.userId === current.userId;
  if (account.email && current.email) return account.email === current.email;
  return Boolean(account.accountId && account.accountId === current.accountId);
}

function parseTokens(data: Json, previous?: CodexTokens, updatedAt = Date.now()): CodexTokens {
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

async function currentFile(): Promise<{ raw: string; tokens?: CodexTokens } | undefined> {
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

async function writeAuth(tokens: CodexTokens, expected?: string): Promise<boolean> {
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
    if (expected !== undefined && await readFile(path, "utf8").catch(() => undefined) !== expected) return false;
    await rename(temporary, path);
    return true;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

function expiry(token: string): number {
  return number(jwt(token).exp) ?? 0;
}

function windowLabel(seconds: number | undefined, fallbackWeekly: boolean): string {
  if (seconds !== undefined && seconds > 0) {
    if (seconds >= 86400) return `${Math.round(seconds / 86400)}d`;
    if (seconds >= 3600) return `${Math.round(seconds / 3600)}h`;
    return `${Math.max(1, Math.round(seconds / 60))}m`;
  }
  return fallbackWeekly ? "7d" : "5h";
}

function parseRateLimit(limit: Json, prefix?: string): Quota[] {
  const primary = object(limit.primary_window ?? limit.primaryWindow);
  const secondary = object(limit.secondary_window ?? limit.secondaryWindow);
  const duration = (value: Json) => number(value.limit_window_seconds ?? value.limitWindowSeconds);
  const present = [primary, secondary].filter((value) => Object.keys(value).length > 0);
  const windows = [...present].sort((a, b) => (duration(a) ?? Infinity) - (duration(b) ?? Infinity));
  const values = windows.flatMap((entry) => [
    number(entry.used_percent ?? entry.usedPercent),
    number(entry.remaining_percent ?? entry.remainingPercent)
  ]).filter((value): value is number => value !== undefined && value > 0 && value <= 100);
  const scale = values.length && values.every((value) => value < 1) ? 100 : 1;
  const now = Date.now();

  return windows.flatMap((value, index) => {
    const used = number(value.used_percent ?? value.usedPercent);
    const remaining = number(value.remaining_percent ?? value.remainingPercent);
    const left = number(value.remaining ?? value.requests_left ?? value.requestsLeft);
    const total = number(value.limit ?? value.requests_limit ?? value.requestsLimit);
    const percent = used !== undefined ? 100 - used * scale : remaining !== undefined ? remaining * scale :
      (left !== undefined && total !== undefined && total > 0 ? left / total * 100 : undefined);
    if (percent === undefined || percent < 0 || percent > 100) return [];
    const seconds = duration(value);
    const fallbackWeekly = windows.length === 2 ? index === 1 : value === secondary;
    const base = windowLabel(seconds, fallbackWeekly);
    const label = prefix ? `${prefix} ${base}` : base;
    const after = number(value.reset_after_seconds ?? value.resetAfterSeconds ?? value.reset_after ?? value.resetAfter);
    const resetAt = resetTime(value.reset_at ?? value.resetAt ?? value.reset_time ?? value.resetTime) ??
      (after !== undefined && after >= 0 ? resetTime(now + after * 1000) : undefined);
    return [{ label, percent, resetAt }];
  });
}

function quotaWindows(data: Json): Quota[] {
  const limit = object(data.rate_limit ?? data.rateLimit);
  const results = parseRateLimit(limit);
  if (!results.length) {
    const codeReview = object(data.code_review_rate_limit ?? data.codeReviewRateLimit ?? data.code_review);
    results.push(...parseRateLimit(codeReview, "Review"));
  }
  const credits = object(data.credits);
  if (!results.length && Object.keys(credits).length > 0) {
    if (credits.unlimited === true) {
      results.push({ label: "Credits", percent: 100, note: "无限" });
    } else if (credits.balance !== undefined && credits.balance !== null) {
      const balance = String(credits.balance);
      results.push({ label: "Credits", percent: credits.has_credits === false ? 0 : 100, note: balance });
    }
  }
  if (!results.length && limit.allowed === true && limit.limit_reached === false) {
    const plan = string(data.plan_type ?? data.planType);
    results.push({ label: plan ? plan.toUpperCase() : "额度", percent: 100, note: "无限" });
  }
  return results;
}

export class CodexProvider {
  constructor(private readonly store: Store) {}

  async login(cancellation: CancellationToken): Promise<Account> {
    const verifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
    const { code, redirect } = await authorize([1455], "/auth/callback", (redirectUri, state) => {
      const query = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: "openid profile email offline_access api.connectors.read api.connectors.invoke",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        id_token_add_organizations: "true",
        codex_cli_simplified_flow: "true",
        state,
        originator: "codex_vscode"
      });
      return `https://auth.openai.com/oauth/authorize?${query}`;
    }, cancellation, 300000);
    const cancel = cancellationSignal(cancellation);
    try {
      const data = await requestJson(tokenEndpoint, "Codex 授权", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier
        }),
        signal: cancel.signal
      });
      return await this.save(parseTokens(data));
    } finally {
      cancel.dispose();
    }
  }

  async importCurrent(): Promise<Account> {
    const current = await currentFile();
    if (!current?.tokens) throw new Error("未找到当前 Codex OAuth 登录。");
    return this.save(current.tokens);
  }

  async active(): Promise<string | undefined> {
    const tokens = (await currentFile())?.tokens;
    return tokens ? this.find(tokens)?.id : undefined;
  }

  async switchTo(id: string): Promise<void> {
    const tokens = await this.ready(id);
    try {
      await writeAuth({ ...tokens, updatedAt: Date.now() });
    } catch {
      throw new Error("无法写入 Codex auth.json。");
    }
  }

  async refresh(id: string): Promise<Quota[]> {
    const tokens = await this.ready(id);
    const query = (current: CodexTokens) => requestJson(usageEndpoint, "Codex 额度查询", {
      headers: {
        Authorization: `Bearer ${current.accessToken}`,
        Accept: "application/json",
        ...(current.accountId ? { "ChatGPT-Account-Id": current.accountId } : {})
      }
    });
    const data = await query(tokens).catch(async (error: unknown) => {
      if (!(error instanceof HttpError) || error.status !== 401) throw error;
      return query(await this.ready(id, true));
    });
    const quotas = quotaWindows(data);
    if (!quotas.length) throw new Error("Codex 未返回可用额度。");
    return quotas;
  }

  private find(tokens: CodexTokens): Account | undefined {
    const current = identity(tokens);
    const accounts = this.store.list("codex").filter((account) => matches(account, current));
    const exact = accounts.find((account) => account.userId === current.userId && account.accountId === current.accountId);
    return exact ?? (accounts.length === 1 ? accounts[0] : undefined);
  }

  private save(tokens: CodexTokens): Promise<Account> {
    const fields = identity(tokens);
    const label = fields.email ?? fields.userId ?? fields.accountId;
    if (!label) throw new Error("无法识别 Codex 账户。");
    const id = this.find(tokens)?.id ?? `codex.${randomUUID()}`;
    return this.store.save({ id, platform: "codex", label, ...fields }, tokens);
  }

  private async ready(id: string, force = false): Promise<CodexTokens> {
    let tokens = await this.store.tokens(id, "codex");
    const current = await currentFile().catch(() => undefined);
    const disk = current?.tokens;
    const active = disk && this.find(disk)?.id === id;
    if (active && disk.updatedAt >= tokens.updatedAt &&
        (disk.accessToken !== tokens.accessToken || disk.refreshToken !== tokens.refreshToken || disk.idToken !== tokens.idToken)) {
      tokens = disk;
      await this.store.updateTokens(id, "codex", tokens);
    }

    const now = Date.now() / 1000;
    const accessExpiry = expiry(tokens.accessToken);
    const due = (accessExpiry > 0 && accessExpiry < now + 300) || expiry(tokens.idToken) < now + 300;
    if (!force && (!due || (!tokens.refreshToken && (!accessExpiry || accessExpiry > now)))) return tokens;
    if (!tokens.refreshToken) throw new Error("Codex 登录已过期，请重新登录。");

    const data = await requestJson(tokenEndpoint, "Codex 登录续期", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: tokens.refreshToken, client_id: clientId })
    }, 25000);
    const updated = parseTokens(data, tokens);
    await this.store.updateTokens(id, "codex", updated);
    if (active && current) {
      try {
        await writeAuth(updated, current.raw);
      } catch {
        throw new Error("Codex 凭据已续期，但无法同步 auth.json。");
      }
    }
    return updated;
  }
}
