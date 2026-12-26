import { object, type Json } from "./shared";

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
