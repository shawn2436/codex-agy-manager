import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { CancellationToken } from "vscode";
import { HttpError, requestJson } from "../../http";
import { authorize, cancellationSignal } from "../../oauth";
import type { Account, CodexTokens, Quota } from "../../shared";
import { findAccount, sameTokens, type Store } from "../../store";
import { currentFile, expiry, identity, parseTokens, writeAuth } from "./auth";
import { quotaWindows } from "./quota";

const clientId = "app_EMoamEEZ73f0CkXaXp7hrann";
const tokenEndpoint = "https://auth.openai.com/oauth/token";
const usageEndpoint = "https://chatgpt.com/backend-api/wham/usage";

export class CodexProvider {
  private reading?: ReturnType<CodexProvider["readActive"]>;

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
    return (await this.readActive())?.id;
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
      return query(await this.ready(id, tokens.accessToken));
    });
    const quotas = quotaWindows(data);
    if (!quotas.length) throw new Error("Codex 未返回可用额度。");
    return quotas;
  }

  private async readActive() {
    const file = await currentFile();
    if (!file?.tokens) return undefined;
    const account = findAccount(this.store.list(), { platform: "codex", ...identity(file.tokens) });
    return { id: account?.id, tokens: file.tokens, raw: file.raw };
  }

  private save(tokens: CodexTokens): Promise<Account> {
    const fields = identity(tokens);
    const label = fields.email ?? fields.userId ?? fields.accountId;
    if (!label) throw new Error("无法识别 Codex 账户。");
    const id = `codex.${randomUUID()}`;
    return this.store.save({ id, platform: "codex", label, ...fields }, tokens);
  }

  private async ready(id: string, rejected?: string): Promise<CodexTokens> {
    let tokens = await this.store.tokens(id, "codex");
    this.reading ??= this.readActive().finally(() => { this.reading = undefined; });
    const current = await this.reading.catch(() => undefined);
    if (current?.id === id && current.tokens.updatedAt >= tokens.updatedAt && !sameTokens(current.tokens, tokens)) {
      tokens = await this.store.updateTokens(id, "codex", current.tokens, tokens);
    }

    const now = Date.now() / 1000;
    const accessExpiry = expiry(tokens.accessToken);
    const due = (accessExpiry > 0 && accessExpiry < now + 300) || expiry(tokens.idToken) < now + 300;
    if (rejected && rejected !== tokens.accessToken) return tokens;
    if (!rejected && (!due || (!tokens.refreshToken && (!accessExpiry || accessExpiry > now)))) return tokens;
    if (!tokens.refreshToken) throw new Error("Codex 登录已过期，请重新登录。");

    const updated = await this.store.renew(id, "codex", tokens, async () => {
      const data = await requestJson(tokenEndpoint, "Codex 登录续期", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: tokens.refreshToken, client_id: clientId })
      }, 25000);
      return parseTokens(data, tokens);
    });
    if (current?.id === id) {
      try {
        await writeAuth(updated, current.raw);
      } catch {
        throw new Error("Codex 凭据已续期，但无法同步 auth.json。");
      }
    }
    return updated;
  }
}
