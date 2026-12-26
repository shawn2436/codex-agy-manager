import * as vscode from "vscode";
import type { AgyProvider } from "./providers/agy/provider";
import type { CodexProvider } from "./providers/codex/provider";
import type { Store } from "./store";
import { platforms, type Account, type Platform, type Snapshot } from "./shared";

export interface RefreshResult {
  succeeded: number;
  failed: number;
}

export function intervalKey(platform: Platform): string {
  return `${platform}RefreshIntervalMinutes`;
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
  readonly errors = new Map<string, string>();
  private readonly jobs: Record<Platform, Map<string, { query: Promise<string | undefined>; saved: Promise<void> }>> = {
    codex: new Map(),
    agy: new Map()
  };
  private readonly configuration: vscode.Disposable;
  private readonly timers: Partial<Record<Platform, NodeJS.Timeout>> = {};
  private disposed = false;

  constructor(
    private readonly store: Store,
    private readonly codex: CodexProvider,
    private readonly agy: AgyProvider,
    private readonly output: vscode.OutputChannel,
    private readonly onChange: (platform?: Platform) => Promise<void>
  ) {
    this.configuration = vscode.workspace.onDidChangeConfiguration((event) => {
      let changed = false;
      for (const platform of platforms) {
        if (event.affectsConfiguration(`accountManager.${intervalKey(platform)}`)) {
          this.schedulePlatform(platform);
          changed = true;
        }
      }
      if (changed) void this.onChange().catch((error) => this.output.appendLine(`⚠️ ${errorMessage(error)}`));
    });
    for (const platform of platforms) this.schedulePlatform(platform);
  }

  run<T>(platform: Platform, operation: () => Promise<T>, switchingTo?: string): Promise<T> {
    const jobs = this.jobs[platform];
    const wait = switchingTo ? [jobs.get(switchingTo)?.query] : [...jobs.values()].map((job) => job.saved);
    const task = Promise.allSettled([this.queues[platform], ...wait]).then(() => {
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
      return this.refreshTargets(account.platform, account);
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

  async refreshAfterSwitch(platform: Platform, id: string): Promise<void> {
    const prior = this.jobs[platform].get(id);
    if (prior) await prior.saved;
    if (!this.disposed && getRefreshInterval(platform)) await this.refresh(id);
  }

  private async refreshTargets(platform: Platform, target?: Account): Promise<RefreshResult> {
    const accounts = target ? [target] : this.store.list(platform);
    const jobs = this.jobs[platform];
    const fresh = accounts.filter((account) => !jobs.has(account.id));
    if (fresh.length) {
      const updates = new Map<string, Snapshot>();
      const ready = this.queues[platform].then(() => {
        if (this.disposed) throw new Error("Account Manager 已关闭。");
        return platform === "agy" ? this.agy.quotaSession() : undefined;
      });
      const queries = fresh.map(async (account) => {
        try {
          const live = await ready;
          const quotas = platform === "codex" ? await this.codex.refresh(account.id) : await this.agy.refresh(account.id, live);
          updates.set(account.id, { quotas, updatedAt: new Date().toISOString() });
        } catch (error) {
          const message = errorMessage(error);
          this.errors.set(account.id, message);
          if (!this.disposed) this.output.appendLine(`⚠️ ${account.label}  ${message}`);
          return message;
        }
      });
      const saved = Promise.all(queries).then(async () => {
        if (!updates.size || this.disposed) return;
        try {
          await this.store.saveSnapshots(updates);
          for (const key of updates.keys()) this.errors.delete(key);
        } catch (error) {
          for (const key of updates.keys()) this.errors.set(key, errorMessage(error));
          throw error;
        }
      }).finally(async () => {
        for (const account of fresh) jobs.delete(account.id);
        if (!this.disposed) await this.onChange(platform);
      });
      fresh.forEach((account, i) => jobs.set(account.id, { query: queries[i], saved }));
    }

    const results = await Promise.all(accounts.map(async (account) => {
      const job = jobs.get(account.id)!;
      await job.saved;
      return job.query;
    }));
    if (target && results[0] !== undefined) throw new Error(results[0]);
    const failed = results.filter((message) => message !== undefined).length;
    return { succeeded: accounts.length - failed, failed };
  }

  dispose(): void {
    this.disposed = true;
    for (const platform of platforms) clearTimeout(this.timers[platform]);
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
