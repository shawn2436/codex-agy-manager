import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionContext } from "vscode";
import type { Account, Credentials, Platform, Snapshot } from "./shared";

const legacyKey = "accountManger.accounts";
const configRoot = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
const storePath = join(configRoot, "account-manager", "store.json");
const legacyStorePaths = [...new Set([
  join(configRoot, "account-manger", "store.json"),
  join(homedir(), ".config", "account-manger", "store.json")
])].filter((path) => path !== storePath);

interface DiskData {
  accounts: Account[];
  tokens: Record<string, Credentials[Platform]>;
}

function empty(): DiskData {
  return { accounts: [], tokens: {} };
}

export class Store {
  private cache?: { mtimeMs: number; data: DiskData };
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly context: ExtensionContext) {}

  list(platform?: Platform): Account[] {
    const { accounts } = this.read();
    return platform ? accounts.filter((account) => account.platform === platform) : accounts;
  }

  get(id: string): Account | undefined {
    return this.list().find((account) => account.id === id);
  }

  async tokens<P extends Platform>(id: string, platform: P): Promise<Credentials[P]> {
    const data = this.read(true);
    if (data.accounts.find((account) => account.id === id)?.platform !== platform) throw new Error("账户已删除。");
    const entry = data.tokens[id];
    if (!entry) throw new Error("缺少登录凭据，请重新登录或导入。");
    return entry as Credentials[P];
  }

  save<P extends Platform>(account: Account & { platform: P }, tokens: Credentials[P]): Promise<Account> {
    return this.mutate((data) => {
      const index = data.accounts.findIndex(({ id }) => id === account.id);
      const saved: Account = { ...account, snapshot: index === -1 ? undefined : data.accounts[index].snapshot };
      if (index === -1) data.accounts.push(saved);
      else data.accounts[index] = saved;
      data.tokens[account.id] = tokens;
      return saved;
    });
  }

  updateTokens<P extends Platform>(id: string, platform: P, tokens: Credentials[P]): Promise<void> {
    return this.mutate((data) => {
      if (data.accounts.find((account) => account.id === id)?.platform !== platform) throw new Error("账户已删除。");
      data.tokens[id] = tokens;
    });
  }

  saveSnapshot(id: string, quotas: Snapshot["quotas"]): Promise<void> {
    return this.mutate((data) => {
      const index = data.accounts.findIndex((account) => account.id === id);
      if (index === -1) return;
      data.accounts[index] = { ...data.accounts[index], snapshot: { quotas, updatedAt: new Date().toISOString() } };
    });
  }

  remove(id: string): Promise<void> {
    return this.mutate((data) => {
      data.accounts = data.accounts.filter((account) => account.id !== id);
      delete data.tokens[id];
    });
  }

  async migrate(): Promise<boolean> {
    let migratedFile = false;
    const hasNew = await stat(storePath).then(() => true, () => false);
    if (!hasNew) {
      for (const legacyPath of legacyStorePaths) {
        if (!await stat(legacyPath).then(() => true, () => false)) continue;
        try {
          const parsed = JSON.parse(await readFile(legacyPath, "utf8")) as Partial<DiskData>;
          const data: DiskData = {
            accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
            tokens: parsed.tokens && typeof parsed.tokens === "object" ? parsed.tokens : {}
          };
          if (data.accounts.length) {
            await this.writeDisk(data);
            migratedFile = true;
            break;
          }
        } catch {
          continue;
        }
      }
    }
    const legacy = this.context.globalState.get<Account[]>(legacyKey, []);
    if (!legacy.length) return migratedFile;
    const entries: Array<{ account: Account; tokens: Credentials[Platform] }> = [];
    for (const account of legacy) {
      const raw = await this.context.secrets.get(account.id);
      if (!raw) continue;
      try {
        entries.push({ account, tokens: JSON.parse(raw) as Credentials[Platform] });
      } catch {
        continue;
      }
    }
    if (!entries.length) return false;
    return this.mutate((data) => {
      let changed = false;
      for (const { account, tokens } of entries) {
        const exists = data.accounts.some((item) =>
          item.id === account.id ||
          (item.platform === account.platform && (
            (account.email && item.email === account.email) ||
            item.label === account.label
          ))
        );
        if (exists) continue;
        data.accounts.push(account);
        data.tokens[account.id] = tokens;
        changed = true;
      }
      return changed;
    });
  }

  private read(force = false): DiskData {
    try {
      const mtimeMs = statSync(storePath).mtimeMs;
      if (!force && this.cache && this.cache.mtimeMs === mtimeMs) return this.cache.data;
      const parsed = JSON.parse(readFileSync(storePath, "utf8")) as Partial<DiskData>;
      const data: DiskData = {
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
        tokens: parsed.tokens && typeof parsed.tokens === "object" ? parsed.tokens : {}
      };
      this.cache = { mtimeMs, data };
      return data;
    } catch {
      this.cache = undefined;
      return empty();
    }
  }

  private mutate<T>(fn: (data: DiskData) => T): Promise<T> {
    const run = this.writing.then(async () => {
      const current = this.read(true);
      const next: DiskData = {
        accounts: current.accounts.map((account) => ({ ...account })),
        tokens: { ...current.tokens }
      };
      const result = fn(next);
      await this.writeDisk(next);
      return result;
    });
    this.writing = run.catch(() => undefined);
    return run;
  }

  private async writeDisk(data: DiskData): Promise<void> {
    const dir = dirname(storePath);
    const temporary = join(dir, `.store.json.${process.pid}.${randomUUID()}.tmp`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
      await rename(temporary, storePath);
      const mtimeMs = (await stat(storePath)).mtimeMs;
      this.cache = { mtimeMs, data };
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }
}
