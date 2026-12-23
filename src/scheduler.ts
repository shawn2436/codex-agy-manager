import * as vscode from "vscode";
import type { AgyProvider } from "./providers/agy";
import type { CodexProvider } from "./providers/codex";
import type { Store } from "./store";
import type { Platform } from "./shared";

export interface RefreshResult {
  succeeded: number;
  failed: number;
}

export function intervalKey(platform: Platform): string {
  return platform === "codex" ? "codexRefreshIntervalMinutes" : "agyRefreshIntervalMinutes";
}

export function getRefreshInterval(platform: Platform): number {
  const configured = vscode.workspace.getConfiguration("accountManager").get<number>(intervalKey(platform), 5);
  return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : 5;
}

export class Scheduler implements vscode.Disposable {
  private readonly queues: Record<Platform, Promise<unknown>> = {
    codex: Promise.resolve(),
    agy: Promise.resolve()
  };
  private readonly jobs = new Map<string, Promise<RefreshResult>>();
  private readonly configuration: vscode.Disposable;
  private readonly timers: Partial<Record<Platform, NodeJS.Timeout>> = {};
  private disposed = false;

  constructor(
    private readonly store: Store,
    private readonly codex: CodexProvider,
    private readonly agy: AgyProvider,
    private readonly output: vscode.OutputChannel,
    private readonly onChange: () => Promise<void>
  ) {
    this.configuration = vscode.workspace.onDidChangeConfiguration((event) => {
      let changed = false;
      for (const platform of ["codex", "agy"] as const) {
        if (event.affectsConfiguration(`accountManager.${intervalKey(platform)}`)) {
          this.schedulePlatform(platform);
          changed = true;
        }
      }
      if (changed) void this.onChange();
    });
    this.schedulePlatform("codex");
    this.schedulePlatform("agy");
  }

  run<T>(platform: Platform, operation: () => Promise<T>): Promise<T> {
    const task = this.queues[platform].then(() => {
      if (this.disposed) throw new Error("Account Manager 已关闭。");
      return operation();
    });
    this.queues[platform] = task.catch(() => undefined);
    return task;
  }

  async refresh(id?: string): Promise<RefreshResult> {
    if (id) {
      const account = this.store.get(id);
      if (!account) return { succeeded: 0, failed: 0 };
      return this.refreshTargets(account.platform, id);
    }
    const [codexRes, agyRes] = await Promise.all([
      this.refreshPlatform("codex"),
      this.refreshPlatform("agy")
    ]);
    return {
      succeeded: codexRes.succeeded + agyRes.succeeded,
      failed: codexRes.failed + agyRes.failed
    };
  }

  refreshPlatform(platform: Platform): Promise<RefreshResult> {
    return this.refreshTargets(platform);
  }

  private refreshTargets(platform: Platform, id?: string): Promise<RefreshResult> {
    const key = id ?? platform;
    const pending = this.jobs.get(key) ?? (id ? this.jobs.get(platform) : undefined);
    if (pending) return pending;

    const task = this.run(platform, async () => {
      const accounts = this.store.list(platform).filter((account) => !id || account.id === id);
      if (!accounts.length) return { succeeded: 0, failed: 0 };
      const live = platform === "agy" ? await this.agy.quotaSession() : null;
      const result = { succeeded: 0, failed: 0 };
      await Promise.all(accounts.map(async (account) => {
        if (this.disposed) return;
        try {
          const quotas = platform === "codex" ? await this.codex.refresh(account.id) : await this.agy.refresh(account.id, live);
          await this.store.saveSnapshot(account.id, quotas);
          result.succeeded++;
        } catch (error) {
          result.failed++;
          this.output.appendLine(`⚠️ ${account.label}  ${errorMessage(error)}`);
          if (id) throw error;
        }
      }));
      return result;
    }).finally(async () => {
      try {
        if (!this.disposed) await this.onChange();
      } finally {
        this.jobs.delete(key);
      }
    });

    this.jobs.set(key, task);
    return task;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timers.codex);
    clearTimeout(this.timers.agy);
    this.configuration.dispose();
  }

  private schedulePlatform(platform: Platform): void {
    clearTimeout(this.timers[platform]);
    this.timers[platform] = undefined;
    if (this.disposed) return;
    const minutes = getRefreshInterval(platform);
    if (minutes === 0) return;
    this.timers[platform] = setTimeout(() => {
      void this.refreshPlatform(platform).catch((error: unknown) => {
        if (!this.disposed) this.output.appendLine(`⚠️ ${errorMessage(error)}`);
      }).finally(() => this.schedulePlatform(platform));
    }, Math.min(minutes * 60000, 2147483647));
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code) return `本机操作失败（${code}）。`;
    if (error instanceof SyntaxError) return "数据格式无效。";
    return error.message;
  }
  return "操作失败，请重试。";
}
