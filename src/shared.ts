export const platforms = ["codex", "agy"] as const;
export type Platform = typeof platforms[number];
export type ActiveAccounts = Partial<Record<Platform, string>>;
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
  alias?: string;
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
