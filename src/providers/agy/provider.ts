import { randomUUID } from "node:crypto";
import type { CancellationToken } from "vscode";
import { HttpError, requestJson } from "../../http";
import { authorize, cancellationSignal } from "../../oauth";
import { jwt, number, resetTime, string, type Account, type AgyTokens, type Json, type Quota } from "../../shared";
import { withFileLock, type Store } from "../../store";
import { systemTokens, writeSystemTokens } from "./credentials";
import { AgyHub, statusEmail, type AgySessions } from "./hub";
import { resolveAgyOAuthClient } from "./oauthClient";
import { combineQuotas, upstreamQuota } from "./quota";
import { AgyState } from "./state";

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

export class AgyProvider {
  private readonly db: AgyState;
  private readonly hub = new AgyHub();
  private pendingEmail?: string;

  constructor(private readonly store: Store, globalStoragePath: string) {
    this.db = new AgyState(globalStoragePath);
  }

  async login(cancellation: CancellationToken): Promise<Account> {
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
      if (existing && accessToken && await this.hub.verify(live.session, currentEmail)) {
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
    const address = this.store.get(id)?.email;
    if (!address) throw new Error("AGY 账户缺少邮箱。");
    const tokens = await this.ready(id);
    await withFileLock("agy", async () => {
      await this.db.write(address, tokens);
      this.pendingEmail = address;
      await writeSystemTokens(tokens);
    });
    const switched = await this.hub.synchronize(address).catch(() => false);
    if (switched) this.pendingEmail = undefined;
    return switched;
  }

  async refresh(id: string, live?: AgySessions): Promise<Quota[]> {
    const account = this.store.get(id);
    if (!account?.email) throw new Error("AGY 账户缺少邮箱。");
    const sessions = live ?? await this.hub.sessions();
    const current = sessions.get(account.email);
    const queryUpstream = async () => {
      const tokens = await this.ready(id);
      try {
        return await upstreamQuota(tokens.accessToken);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 401) throw error;
        const renewed = await this.ready(id, tokens.accessToken);
        return upstreamQuota(renewed.accessToken);
      }
    };

    if (!current) return queryUpstream();
    const response = await this.hub.quota(current.session).catch(() => ({} as Json));
    if (!await this.hub.verify(current.session, account.email)) return queryUpstream();
    return combineQuotas(response, current.status, queryUpstream);
  }

  quotaSession(): Promise<AgySessions> {
    return this.hub.sessions();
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

  private async ready(id: string, rejected?: string): Promise<AgyTokens> {
    const tokens = await this.store.tokens(id, "agy");
    if (rejected && rejected !== tokens.accessToken) return tokens;
    if (!rejected && tokens.accessToken && (tokens.expiresAt ?? 0) > Date.now() + 60000) return tokens;
    return this.store.renew(id, "agy", tokens, () => refreshToken(tokens));
  }
}
