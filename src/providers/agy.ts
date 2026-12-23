import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import {
  array, authorize, cancellationSignal, HttpError, jwt, number, object, requestJson, resetTime, string,
  type Account, type AgyTokens, type Json, type Quota
} from "../shared";
import type { Store } from "../store";
import { AgyHub, statusEmail } from "./agyHub";
import { AgyState, resolveAgyOAuthClient, systemTokens, writeSystemTokens } from "./agyStorage";

const google = {
  tokenUrl: "https://oauth2.googleapis.com/token",
  scopes: [
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/experimentsandconfigs"
  ]
};

const dailyHost = "https://daily-cloudcode-pa.googleapis.com";
const productionHost = "https://cloudcode-pa.googleapis.com";
const standardPools = ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];

function family(text: string): "Gemini" | "Claude & GPT" | undefined {
  if (/orchestrator|image|banana|argon/i.test(text)) return undefined;
  if (/gemini/i.test(text)) return "Gemini";
  if (/claude|\b3p\b|\bgpt\b/i.test(text)) return "Claude & GPT";
  return undefined;
}

function sortOrder(quota: Quota): number {
  const poolBase = quota.pool === "Gemini" ? 0 : 10;
  const winOffset = /\b5h\b/i.test(quota.label) ? 0 : /\b7d\b/i.test(quota.label) ? 1 : 2;
  return poolBase + winOffset;
}

function finalize(quotas: Quota[]): Quota[] {
  const result = [...quotas];
  const hasAny5h = result.some((q) => /\b5h\b/i.test(q.label));
  if (hasAny5h) {
    for (const pool of ["Gemini", "Claude & GPT"] as const) {
      const weekly = result.find((q) => q.pool === pool && /\b7d\b/i.test(q.label));
      const has5h = result.some((q) => q.pool === pool && /\b5h\b/i.test(q.label));
      if (weekly && Math.round(weekly.percent) === 0 && !has5h) {
        result.push({ label: `${pool} 5h`, pool, percent: 0 });
      }
    }
  }
  return result.sort((a, b) => sortOrder(a) - sortOrder(b));
}

function quotaEntry(label: string, pool: "Gemini" | "Claude & GPT", raw: Json): Quota | undefined {
  if (raw.disabled === true) return undefined;
  const resetAt = resetTime(raw.resetTime ?? raw.reset_time);
  let fraction = number(raw.remainingFraction ?? raw.remaining_fraction);
  if (fraction === undefined && resetAt) fraction = 0;
  if (fraction === undefined || fraction < 0 || fraction > 1) return undefined;
  return { label, pool, percent: fraction * 100, resetAt };
}

function inferWindow(resetAt?: string): string | undefined {
  if (!resetAt) return undefined;
  const remainingMs = Date.parse(resetAt) - Date.now();
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return undefined;
  return remainingMs <= 5.5 * 3600 * 1000 ? "5h" : "7d";
}

function modelQuota(label: string, raw: Json): Quota | undefined {
  const pool = family(label);
  if (!pool) return undefined;
  const info = object(raw.quotaInfo ?? raw.quota_info);
  const resetAt = resetTime(info.resetTime ?? info.reset_time);
  const suffix = inferWindow(resetAt);
  return quotaEntry(suffix ? `${pool} ${suffix}` : pool, pool, info);
}

function localModels(status: Json): Quota[] {
  const config = object(status.cascadeModelConfigData);
  return array(config.clientModelConfigs).flatMap((entry) => {
    const value = object(entry);
    const label = string(value.label) ?? string(value.modelId) ?? string(object(value.modelOrAlias).model);
    const result = label && modelQuota(label, value);
    return result ? [result] : [];
  });
}

function pools(response: Json): Map<string, Quota> {
  const result = new Map<string, Quota>();
  const read = (values: unknown, group?: string) => {
    for (const entry of array(values)) {
      const value = object(entry);
      const id = string(value.bucketId);
      const window = string(value.window);
      const name = group ?? string(value.displayName) ?? id;
      if (!name) continue;
      const pool = id && standardPools.includes(id) ? family(id) : family(name);
      if (!pool) continue;
      const duration = window === "weekly" || window === "7d" || /weekly|7d/i.test(id ?? "")
        ? "7d"
        : window === "5h" || /5h/i.test(id ?? "")
          ? "5h"
          : window;
      const item = quotaEntry(duration ? `${pool} ${duration}` : pool, pool, value);
      if (item) result.set(id ?? item.label, item);
    }
  };
  read(response.buckets);
  for (const entry of array(response.groups)) {
    const group = object(entry);
    read(group.buckets, string(group.displayName));
  }
  return result;
}

function localPools(envelope: Json): Quota[] {
  return finalize([...pools(object(envelope.response)).values()]);
}

function supplementPools(measured: Quota[], models: Quota[]): Quota[] {
  const covered = new Set(measured.map(({ pool }) => pool));
  const extra = new Map<string, Quota>();
  for (const item of models) {
    if (!item.pool || covered.has(item.pool)) continue;
    const prev = extra.get(item.pool);
    if (!prev || item.percent < prev.percent) extra.set(item.pool, item);
  }
  return finalize([...measured, ...extra.values()]);
}

async function upstreamQuota(accessToken: string, version: string): Promise<Quota[]> {
  const issues: unknown[] = [];
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": `antigravity/${version} (aidev_client; os_type=linux; arch=${process.arch === "arm64" ? "arm64" : "amd64"})`
  };

  async function call(host: string, method: string, body: Json, timeout = 8000): Promise<Json> {
    try {
      return await requestJson(`${host}/v1internal:${method}`, "AGY 额度查询", {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      }, timeout);
    } catch (error) {
      issues.push(error);
      return {};
    }
  }

  const onboarding = await call(productionHost, "loadCodeAssist", {}, 4000);
  const project = string(onboarding.cloudaicompanionProject);
  const body = project ? { project } : {};

  const [dailySummary, prodSummary, prodModels] = await Promise.all([
    call(dailyHost, "retrieveUserQuotaSummary", body, 6000),
    call(productionHost, "retrieveUserQuotaSummary", body, 6000),
    call(productionHost, "fetchAvailableModels", body, 6000)
  ]);

  const merged = new Map<string, Quota>();
  const addAll = (entries: Map<string, Quota>) => {
    for (const [key, value] of entries) {
      if (!merged.has(key)) merged.set(key, value);
    }
  };
  addAll(pools(dailySummary));
  addAll(pools(prodSummary));

  if (project && !standardPools.every((key) => merged.has(key))) {
    const [dailyPlain, prodPlain] = await Promise.all([
      call(dailyHost, "retrieveUserQuotaSummary", {}, 6000),
      call(productionHost, "retrieveUserQuotaSummary", {}, 6000)
    ]);
    addAll(pools(dailyPlain));
    addAll(pools(prodPlain));
  }

  const extractModels = (resp: Json) => Object.entries(object(resp.models)).flatMap(([id, raw]) => {
    const item = object(raw);
    const result = modelQuota(string(item.displayName) ?? id, item);
    return result ? [result] : [];
  });

  let models = extractModels(prodModels);
  if (!models.length && ![...merged.values()].some((entry) => entry.pool === "Gemini")) {
    models = extractModels(await call(dailyHost, "fetchAvailableModels", body, 6000));
  }

  if (models.length) return supplementPools([...merged.values()], models);
  if (merged.size) return finalize([...merged.values()]);
  const authError = issues.find((issue) => issue instanceof HttpError && issue.status === 401);
  if (authError) throw authError;
  throw new Error("AGY 上游未返回可用额度。");
}

function parseTokens(payload: Json, previous?: AgyTokens): AgyTokens {
  const accessToken = string(payload.access_token);
  if (!accessToken) throw new Error("AGY 未返回访问令牌。");
  return {
    ...previous,
    accessToken,
    refreshToken: string(payload.refresh_token) ?? previous?.refreshToken,
    idToken: string(payload.id_token) ?? previous?.idToken,
    expiresAt: Date.now() + (number(payload.expires_in) ?? 3600) * 1000
  };
}

async function googleTokens(operation: string, parameters: Record<string, string>, signal?: AbortSignal): Promise<Json> {
  const { clientId, clientSecret } = await resolveAgyOAuthClient();
  return requestJson(google.tokenUrl, operation, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...parameters, client_id: clientId, client_secret: clientSecret }),
    signal
  });
}

async function refreshToken(tokens: AgyTokens): Promise<AgyTokens> {
  if (!tokens.refreshToken) throw new Error("AGY 登录已过期，请重新登录。");
  return parseTokens(await googleTokens("AGY 登录续期", {
    grant_type: "refresh_token", refresh_token: tokens.refreshToken
  }), tokens);
}

function profile(accessToken: string, signal?: AbortSignal): Promise<Json> {
  return requestJson("https://www.googleapis.com/oauth2/v2/userinfo", "AGY 账户查询", {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal
  });
}

function email(value: unknown): string | undefined {
  return string(value)?.toLowerCase();
}

function agyVersion(): string {
  const hostVersion = /antigravity/i.test(vscode.env.appName) ? vscode.version : undefined;
  const extension = vscode.extensions.getExtension("google.google-antigravity") ??
    vscode.extensions.getExtension("google.antigravity");
  const installed = string(extension?.packageJSON?.version);
  return [hostVersion, installed].find((value) => value && /^2\.\d+\.\d+$/.test(value)) ?? "2.40.0";
}

export class AgyProvider {
  private readonly db: AgyState;
  private readonly hub = new AgyHub();
  private pendingEmail?: string;

  constructor(private readonly store: Store, globalStoragePath: string) {
    this.db = new AgyState(globalStoragePath);
  }

  async login(cancellation: vscode.CancellationToken): Promise<Account> {
    const { clientId } = await resolveAgyOAuthClient();
    const { code, redirect } = await authorize([9120, 9121, 9122, 9123, 9124], "/oauth-callback", (redirectUri, state) => {
      const query = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: google.scopes.join(" "),
        access_type: "offline",
        prompt: "select_account consent",
        include_granted_scopes: "true",
        state
      });
      return `https://accounts.google.com/o/oauth2/v2/auth?${query}`;
    }, cancellation, 180000);
    const cancel = cancellationSignal(cancellation);
    try {
      const tokens = parseTokens(await googleTokens("AGY 授权", {
        code, redirect_uri: redirect, grant_type: "authorization_code"
      }, cancel.signal));
      const user = await profile(tokens.accessToken, cancel.signal);
      return await this.save(email(user.email), { ...tokens, picture: string(user.picture) });
    } finally {
      cancel.dispose();
    }
  }

  async importCurrent(): Promise<Account> {
    const live = await this.hub.current();
    const currentEmail = live && statusEmail(live.status);
    const state = await this.db.read(currentEmail).catch(() => undefined);
    if (state?.tokens.refreshToken && state.email && (!currentEmail || currentEmail === state.email)) {
      return this.save(state.email, state.tokens);
    }

    const stored = await systemTokens();
    let storedEmail: string | undefined;
    if (stored) {
      let tokens = stored;
      storedEmail = email(jwt(tokens.idToken).email) ??
        (tokens.accessToken && tokens.accessToken === state?.tokens.accessToken ? state.email : undefined);
      if (!storedEmail) {
        if (tokens.refreshToken && (!tokens.accessToken || (tokens.expiresAt ?? 0) < Date.now())) {
          tokens = await refreshToken(tokens);
        }
        storedEmail = email((await profile(tokens.accessToken).catch(() => ({} as Json))).email);
      }
      if (storedEmail && (!currentEmail || currentEmail === storedEmail)) {
        return this.save(storedEmail, {
          ...tokens,
          ...(state?.email === storedEmail ? { userStatus: state.tokens.userStatus, picture: state.tokens.picture } : {})
        });
      }
    }

    if (currentEmail && live) {
      const existing = this.find(currentEmail);
      const token = await this.hub.accessToken(live.session).catch(() => ({} as Json));
      const accessToken = string(token.accessToken);
      const expiry = resetTime(token.expiry);
      if (existing && accessToken) {
        const saved = await this.store.tokens(existing.id, "agy");
        return this.save(currentEmail, { ...saved, accessToken, expiresAt: expiry ? Date.parse(expiry) : undefined });
      }
      const found = state?.email ?? storedEmail;
      if (found && found !== currentEmail) {
        throw new Error(`当前运行中 AGY 为 ${currentEmail}，但本机持久化凭据属于 ${found}，请点 ＋ 通过 Google 登录添加 ${currentEmail}。`);
      }
    }

    throw new Error("未找到当前 AGY 账户的续期凭据，请点 ＋ 使用 Google 登录添加。");
  }

  async active(): Promise<string | undefined> {
    const live = await this.hub.current();
    let current = live ? statusEmail(live.status) : undefined;
    if (!live && !this.pendingEmail) current = (await this.db.read().catch(() => undefined))?.email;
    if (current === this.pendingEmail) this.pendingEmail = undefined;
    return current ? this.find(current)?.id : undefined;
  }

  async switchTo(id: string): Promise<boolean> {
    const account = this.store.get(id);
    if (!account?.email) throw new Error("AGY 账户缺少邮箱。");
    const tokens = await this.ready(id);
    const before = await this.hub.current();
    await this.db.write(account.email, tokens);
    try {
      await writeSystemTokens(tokens);
    } catch {
      throw new Error("AGY 状态已写入，但无法同步 Linux 登录凭据。");
    }
    const switched = await this.hub.synchronize(account.email, before).catch(() => false);
    this.pendingEmail = switched ? undefined : account.email;
    return switched;
  }

  async refresh(id: string, live?: Awaited<ReturnType<AgyHub["current"]>> | null): Promise<Quota[]> {
    const account = this.store.get(id);
    if (!account?.email) throw new Error("AGY 账户缺少邮箱。");
    const current = live === undefined ? await this.hub.current() : live;
    if (current && statusEmail(current.status) === account.email) {
      const local = await this.hub.quota(current.session).then(localPools, () => []);
      const models = localModels(current.status);
      if (local.length) {
        const combined = supplementPools(local, models);
        if (combined.some((q) => q.pool === "Gemini" && /\b7d\b/i.test(q.label))) return combined;
        try {
          const tokens = await this.ready(id);
          const remote = await upstreamQuota(tokens.accessToken, agyVersion());
          const merged = new Map(combined.map((q) => [q.label, q]));
          for (const q of remote) if (!merged.has(q.label)) merged.set(q.label, q);
          return supplementPools([...merged.values()], []);
        } catch {
          return combined;
        }
      }
      if (models.length) {
        try {
          const tokens = await this.ready(id);
          return await upstreamQuota(tokens.accessToken, agyVersion());
        } catch {
          return supplementPools([], models);
        }
      }
    }
    const tokens = await this.ready(id);
    const query = (currentTokens: AgyTokens) => upstreamQuota(currentTokens.accessToken, agyVersion());
    return query(tokens).catch(async (error: unknown) => {
      if (!(error instanceof HttpError) || error.status !== 401) throw error;
      return query(await this.ready(id, true));
    });
  }

  async quotaSession(): Promise<Awaited<ReturnType<AgyHub["current"]>> | null> {
    return await this.hub.current() ?? null;
  }

  private find(address: string): Account | undefined {
    return this.store.list("agy").find((account) => account.email === address);
  }

  private async save(address: string | undefined, tokens: AgyTokens): Promise<Account> {
    if (!address) throw new Error("无法识别 AGY 账户邮箱。");
    const existing = this.find(address);
    if (!tokens.refreshToken && existing) {
      const previous = await this.store.tokens(existing.id, "agy");
      tokens = { ...previous, ...tokens, refreshToken: previous.refreshToken };
    }
    if (!tokens.refreshToken) throw new Error("AGY 未提供续期凭据，请重新授权。");
    return this.store.save({ platform: "agy", id: existing?.id ?? `agy.${randomUUID()}`, label: address, email: address }, tokens);
  }

  private async ready(id: string, force = false): Promise<AgyTokens> {
    const tokens = await this.store.tokens(id, "agy");
    if (!force && tokens.accessToken && (tokens.expiresAt ?? 0) > Date.now() + 60000) return tokens;
    const refreshed = await refreshToken(tokens);
    await this.store.updateTokens(id, "agy", refreshed);
    return refreshed;
  }
}
