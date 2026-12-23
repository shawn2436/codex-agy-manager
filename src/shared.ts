import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import * as vscode from "vscode";

export type Platform = "codex" | "agy";
export type Json = Record<string, unknown>;

export interface Quota {
  label: string;
  percent: number;
  resetAt?: string;
  pool?: string;
  note?: string;
}

export interface Snapshot {
  updatedAt: string;
  quotas: Quota[];
}

export interface Account {
  id: string;
  platform: Platform;
  label: string;
  email?: string;
  accountId?: string;
  userId?: string;
  snapshot?: Snapshot;
}

export interface CodexTokens {
  accessToken: string;
  idToken: string;
  refreshToken?: string;
  accountId?: string;
  updatedAt: number;
}

export interface AgyTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  idToken?: string;
  isGcpTos?: boolean;
  picture?: string;
  userStatus?: string;
}

export interface Credentials {
  codex: CodexTokens;
  agy: AgyTokens;
}

export function object(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

export function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function jwt(token: string | undefined): Json {
  const payload = token?.split(".")[1];
  try {
    return payload ? object(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))) : {};
  } catch {
    return {};
  }
}

export function resetTime(value: unknown): string | undefined {
  const numeric = typeof value === "string" && /^\d+(\.\d+)?$/.test(value) ? Number(value) : number(value);
  let ms: number;
  if (numeric !== undefined) {
    ms = numeric >= 1e12 ? numeric : numeric * 1000;
  } else if (typeof value === "string") {
    ms = Date.parse(value);
  } else {
    const timestamp = object(value);
    const seconds = typeof timestamp.seconds === "string" ? Number(timestamp.seconds) : number(timestamp.seconds);
    ms = seconds === undefined ? NaN : seconds * 1000 + (number(timestamp.nanos) ?? 0) / 1e6;
  }
  return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}

export class HttpError extends Error {
  constructor(readonly status: number, operation: string) {
    super(`${operation}失败（HTTP ${status}）。`);
  }
}

export async function requestJson(
  url: string,
  operation: string,
  init: RequestInit = {},
  timeout = 15000
): Promise<Json> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(timeout)])
        : AbortSignal.timeout(timeout)
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpError(response.status, operation);
    }
    return object(await response.json());
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (init.signal?.aborted) throw new Error("已取消登录。");
    throw new Error(`${operation}失败，请检查网络后重试。`);
  }
}

async function listen(server: Server, ports: readonly number[]): Promise<number> {
  for (const port of ports) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, "127.0.0.1");
      });
      return port;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw new Error("无法启动本地登录回调。");
    }
  }
  throw new Error(`登录回调端口已被占用（${ports.join("、")}）。`);
}

export async function authorize(
  ports: readonly number[],
  path: string,
  buildUrl: (redirect: string, state: string) => string,
  cancellation: vscode.CancellationToken,
  timeout: number
): Promise<{ code: string; redirect: string }> {
  const server = createServer();
  const state = randomBytes(32).toString("base64url");
  let timer: NodeJS.Timeout | undefined;
  let subscription: vscode.Disposable | undefined;

  try {
    const port = await listen(server, ports);
    const origin = `http://localhost:${port}`;
    const redirect = origin + path;
    if (cancellation.isCancellationRequested) throw new Error("已取消登录。");
    const callback = new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("登录超时，请重试。")), timeout);
      subscription = cancellation.onCancellationRequested(() => reject(new Error("已取消登录。")));
      server.on("request", (request, response) => {
        let url: URL;
        try {
          url = new URL(request.url ?? "/", redirect);
        } catch {
          response.writeHead(400).end();
          return;
        }
        if (request.method !== "GET" || url.origin !== origin || url.pathname !== path) {
          response.writeHead(404).end();
          return;
        }
        const code = url.searchParams.get("code");
        const error = url.searchParams.has("error");
        response.setHeader("Content-Type", "text/plain; charset=utf-8");
        response.setHeader("Cache-Control", "no-store");
        if (url.searchParams.get("state") !== state || (!code && !error)) {
          response.writeHead(400).end("登录回调无效。");
        } else if (error) {
          response.writeHead(403).end("授权未完成，请返回编辑器。");
          reject(new Error("授权未完成，请重试。"));
        } else if (code) {
          response.writeHead(200).end("✅ 已收到授权，请返回编辑器。");
          resolve(code);
        }
      });
    });

    const opened = Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(buildUrl(redirect, state))))
      .then((success) => {
        if (!success) throw new Error("无法打开浏览器。");
        return callback;
      });
    return { code: await Promise.race([callback, opened]), redirect };
  } finally {
    clearTimeout(timer);
    subscription?.dispose();
    server.close();
    server.closeIdleConnections();
  }
}

export function cancellationSignal(token: vscode.CancellationToken): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const subscription = token.onCancellationRequested(() => controller.abort());
  if (token.isCancellationRequested) controller.abort();
  return { signal: controller.signal, dispose: () => subscription.dispose() };
}
