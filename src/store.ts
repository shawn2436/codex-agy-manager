import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "vscode";
import type { Account, Credentials, Platform, Snapshot } from "./shared";

const legacyKey = "accountManger.accounts";
const configRoot = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
const storeDir = join(configRoot, "account-manager");
const storePath = join(storeDir, "store.json");
const legacyStorePaths = [...new Set([
  join(configRoot, "account-manger", "store.json"),
  join(homedir(), ".config", "account-manger", "store.json")
])].filter((path) => path !== storePath);

interface DiskData {
  accounts: Account[];
  tokens: Record<string, Credentials[Platform]>;
  migratedLegacyIds?: string[];
}

function validate(data: DiskData, path: string): void {
  if (!Array.isArray(data?.accounts) || !data.tokens || typeof data.tokens !== "object" || Array.isArray(data.tokens) ||
      (data.migratedLegacyIds !== undefined && !Array.isArray(data.migratedLegacyIds)) ||
      data.accounts.some((account) => !account?.id || typeof account.id !== "string" || typeof account.label !== "string" ||
        (account.alias !== undefined && typeof account.alias !== "string") ||
        (account.platform !== "codex" && account.platform !== "agy") || typeof data.tokens[account.id]?.accessToken !== "string" ||
        (account.snapshot !== undefined && !Array.isArray(account.snapshot?.quotas)))) {
    throw new Error(`账户存储格式无效，已停止写入（${path}）。`);
  }
}

function readDisk(path: string): DiskData | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let data: DiskData;
  try {
    data = JSON.parse(raw) as DiskData;
  } catch {
    throw new Error(`账户存储不是有效 JSON，已停止写入（${path}）。`);
  }
  validate(data, path);
  return data;
}

function readLegacyStore(): DiskData | undefined {
  for (const path of legacyStorePaths) {
    const data = readDisk(path);
    if (data?.accounts.length) return data;
  }
  return undefined;
}

type Identity = Pick<Account, "platform" | "accountId" | "userId" | "email">;

export function findAccount(accounts: Account[], target: Identity): Account | undefined {
  const matches = accounts.filter((item) => {
    if (item.platform !== target.platform) return false;
    if (target.platform === "agy") return !!target.email && item.email === target.email;
    if (item.accountId && target.accountId && item.accountId !== target.accountId) return false;
    if (item.userId && target.userId) return item.userId === target.userId;
    if (item.email && target.email) return item.email === target.email;
    return !!item.accountId && item.accountId === target.accountId;
  });
  if (matches.length === 1) return matches[0];
  return matches.find((item) => item.userId === target.userId && item.accountId === target.accountId);
}

export function sameTokens(a: Credentials[Platform], b: Credentials[Platform]): boolean {
  return a.accessToken === b.accessToken && a.refreshToken === b.refreshToken && a.idToken === b.idToken;
}

export async function withFileLock<T>(name: "store" | "codex" | "agy" | `renew-${string}`, operation: () => Promise<T>, timeout = 10): Promise<T> {
  await mkdir(storeDir, { recursive: true, mode: 0o700 });
  const lock = await open(join(storeDir, `.${name}.lock`), "a", 0o600);
  try {
    const child = spawn("flock", ["-w", String(timeout), "3"], { stdio: ["ignore", "ignore", "ignore", lock.fd] });
    const [code] = await once(child, "exit").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new Error("找不到 flock，请安装 util-linux 后重试。");
      throw error;
    });
    if (code !== 0) throw new Error("获取账户写锁失败，请重试。");
    return await operation();
  } finally {
    await lock.close();
  }
}

export class Store {
  private cache?: { ino: number; mtimeMs: number; data: DiskData };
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
    const data = this.read();
    if (data.accounts.find((account) => account.id === id)?.platform !== platform) throw new Error("账户已删除。");
    const entry = data.tokens[id];
    if (!entry) throw new Error("缺少登录凭据，请重新登录或导入。");
    return entry as Credentials[P];
  }

  save<P extends Platform>(account: Account & { platform: P }, tokens: Credentials[P]): Promise<Account> {
    return this.mutate((data) => {
      const previous = data.accounts.find((item) => item.id === account.id) ?? findAccount(data.accounts, account);
      const saved: Account = { ...account, id: previous?.id ?? account.id, snapshot: previous?.snapshot, alias: previous?.alias };
      if (previous) data.accounts[data.accounts.indexOf(previous)] = saved;
      else data.accounts.push(saved);
      data.tokens[saved.id] = tokens;
      return saved;
    });
  }

  updateTokens<P extends Platform>(id: string, platform: P, tokens: Credentials[P], expected?: Credentials[P]): Promise<Credentials[P]> {
    return this.mutate((data) => {
      if (data.accounts.find((account) => account.id === id)?.platform !== platform) throw new Error("账户已删除。");
      const current = data.tokens[id] as Credentials[P];
      if (expected && !sameTokens(current, expected)) return current;
      data.tokens[id] = tokens;
      return tokens;
    });
  }

  renew<P extends Platform>(id: string, platform: P, expected: Credentials[P], request: () => Promise<Credentials[P]>): Promise<Credentials[P]> {
    return withFileLock(`renew-${Buffer.from(id).toString("base64url")}`, async () => {
      const current = await this.tokens(id, platform);
      if (!sameTokens(current, expected)) return current;
      return this.updateTokens(id, platform, await request(), expected);
    }, 35);
  }

  saveSnapshots(updates: Map<string, Snapshot>): Promise<void> {
    if (!updates.size) return Promise.resolve();
    return this.mutate((data) => {
      for (const account of data.accounts) {
        const next = updates.get(account.id);
        if (next && (!account.snapshot?.updatedAt || next.updatedAt >= account.snapshot.updatedAt)) account.snapshot = next;
      }
    });
  }

  setAlias(id: string, alias: string): Promise<void> {
    return this.mutate((data) => {
      const account = data.accounts.find((item) => item.id === id);
      if (!account) throw new Error("账户已删除。");
      account.alias = alias.trim() || undefined;
    });
  }

  move(id: string, direction: -1 | 1): Promise<void> {
    return this.mutate(({ accounts }) => {
      const index = accounts.findIndex((item) => item.id === id);
      if (index < 0) throw new Error("账户已删除。");
      for (let i = index + direction; accounts[i]; i += direction) {
        if (accounts[i].platform !== accounts[index].platform) continue;
        [accounts[index], accounts[i]] = [accounts[i], accounts[index]];
        break;
      }
    });
  }

  remove(id: string): Promise<void> {
    return this.mutate((data) => {
      data.accounts = data.accounts.filter((account) => account.id !== id);
      delete data.tokens[id];
    });
  }

  async migrate(): Promise<boolean> {
    const current = readDisk(storePath);
    const legacy = this.context.globalState.get<Account[]>(legacyKey, []);
    const entries: Array<{ account: Account; tokens: Credentials[Platform] }> = [];
    for (const account of legacy) {
      if (current?.migratedLegacyIds?.includes(account.id)) continue;
      const raw = await this.context.secrets.get(account.id);
      if (!raw) continue;
      entries.push({ account, tokens: JSON.parse(raw) as Credentials[Platform] });
    }
    if (!entries.length && (current || !readLegacyStore())) return false;
    return this.mutate((data, migratedFile) => {
      let changed = migratedFile;
      for (const { account, tokens } of entries) {
        const migrated = data.migratedLegacyIds ??= [];
        if (migrated.includes(account.id)) continue;
        migrated.push(account.id);
        if (data.accounts.some((item) => item.id === account.id) || findAccount(data.accounts, account)) continue;
        data.accounts.push(account);
        data.tokens[account.id] = tokens;
        changed = true;
      }
      validate(data, legacyKey);
      return changed;
    });
  }

  private read(): DiskData {
    const file = statSync(storePath, { throwIfNoEntry: false });
    if (!file) return { accounts: [], tokens: {} };
    const { ino, mtimeMs } = file;
    if (this.cache?.ino === ino && this.cache.mtimeMs === mtimeMs) return this.cache.data;
    const data = readDisk(storePath) ?? { accounts: [], tokens: {} };
    this.cache = { ino, mtimeMs, data };
    return data;
  }

  private mutate<T>(fn: (data: DiskData, migratedFile: boolean) => T): Promise<T> {
    const run = this.writing.then(() => withFileLock("store", async () => {
      const current = readDisk(storePath);
      const legacy = current ? undefined : readLegacyStore();
      const data = current ?? legacy ?? { accounts: [], tokens: {} };
      const result = fn(data, Boolean(legacy));
      await this.writeDisk(data);
      return result;
    }));
    this.writing = run.catch(() => undefined);
    return run;
  }

  private async writeDisk(data: DiskData): Promise<void> {
    const temporary = join(storeDir, `.store.json.${process.pid}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
      await rename(temporary, storePath);
      this.cache = undefined;
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }
}
