import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import * as vscode from "vscode";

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
