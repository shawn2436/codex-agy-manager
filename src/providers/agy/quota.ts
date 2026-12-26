import { HttpError, requestJson } from "../../http";
import { array, number, object, resetTime, string, type Json, type Quota } from "../../shared";
import { agyVersion } from "./environment";

const dailyHost = "https://daily-cloudcode-pa.googleapis.com";
const productionHost = "https://cloudcode-pa.googleapis.com";
const standardPools = ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];

function family(text: string): "Gemini" | "Claude & GPT" | undefined {
  if (/orchestrator|image|banana|argon/i.test(text)) return undefined;
  if (/gemini/i.test(text)) return "Gemini";
  if (/claude|\b3p\b|\bgpt\b/i.test(text)) return "Claude & GPT";
  return undefined;
}

function sortOrder(quota: Quota): number {
  const poolBase = quota.pool === "Gemini" ? 0 : 10;
  const winOffset = /\b5h\b/i.test(quota.label) ? 0 : /\b7d\b/i.test(quota.label) ? 1 : 2;
  return poolBase + winOffset;
}

function finalize(quotas: Quota[]): Quota[] {
  const named = new Set(quotas.filter((q) => q.label !== q.pool).map((q) => q.pool));
  return quotas.filter((q) => q.label !== q.pool || !named.has(q.pool)).sort((a, b) => sortOrder(a) - sortOrder(b));
}

function completePools(entries: Map<string, Quota>): boolean {
  return ["Gemini 5h", "Gemini 7d", "Claude & GPT 5h", "Claude & GPT 7d"].every((label) => entries.has(label));
}

function quotaWindow(window?: string, id = ""): string | undefined {
  if (/^(weekly|7d)$/i.test(window ?? "") || /(?:^|[-_])(weekly|7d)(?:[-_]|$)/i.test(id)) return "7d";
  if (window?.toLowerCase() === "5h" || /(?:^|[-_])5h(?:[-_]|$)/i.test(id)) return "5h";
  return window;
}

function quotaEntry(label: string, pool: "Gemini" | "Claude & GPT", raw: Json): Quota | undefined {
  if (raw.disabled === true) return undefined;
  const resetAt = resetTime(raw.resetTime ?? raw.reset_time);
  let fraction = number(raw.remainingFraction ?? raw.remaining_fraction);
  if (fraction === undefined && resetAt) fraction = 0;
  if (fraction === undefined || fraction < 0 || fraction > 1) return undefined;
  return { label, pool, percent: fraction * 100, resetAt };
}

function inferWindow(resetAt?: string): string | undefined {
  if (!resetAt) return undefined;
  const remainingMs = Date.parse(resetAt) - Date.now();
  return remainingMs > 5.5 * 3600 * 1000 && remainingMs <= 7 * 86400000 ? "7d" : undefined;
}

function modelQuota(label: string, raw: Json): Quota | undefined {
  const pool = family(label);
  if (!pool) return undefined;
  const info = object(raw.quotaInfo ?? raw.quota_info);
  const resetAt = resetTime(info.resetTime ?? info.reset_time);
  const suffix = quotaWindow(string(info.window), string(info.bucketId)) ?? inferWindow(resetAt);
  return quotaEntry(suffix ? `${pool} ${suffix}` : pool, pool, info);
}

function localModels(status: Json): Quota[] {
  const config = object(status.cascadeModelConfigData);
  return array(config.clientModelConfigs).flatMap((entry) => {
    const value = object(entry);
    const label = string(value.label) ?? string(value.modelId) ?? string(object(value.modelOrAlias).model);
    const result = label && modelQuota(label, value);
    return result ? [result] : [];
  });
}

function pools(response: Json): Map<string, Quota> {
  const result = new Map<string, Quota>();
  const read = (values: unknown, group?: string) => {
    for (const entry of array(values)) {
      const value = object(entry);
      const id = string(value.bucketId);
      const window = string(value.window);
      const name = group ?? string(value.displayName) ?? id;
      if (!name) continue;
      const pool = id && standardPools.includes(id) ? family(id) : family(name);
      if (!pool) continue;
      const duration = quotaWindow(window, id);
      const item = quotaEntry(duration ? `${pool} ${duration}` : pool, pool, value);
      if (item) result.set(item.label, item);
    }
  };
  read(response.buckets);
  for (const entry of array(response.groups)) {
    const group = object(entry);
    read(group.buckets, string(group.displayName));
  }
  return result;
}

function supplementPools(measured: Quota[], models: Quota[]): Quota[] {
  const covered = new Set(measured.map(({ label }) => label));
  const extra = new Map<string, Quota>();
  for (const item of models) {
    if (covered.has(item.label) || (item.pool && covered.has(item.pool))) continue;
    const prev = extra.get(item.label);
    if (!prev || item.percent < prev.percent) extra.set(item.label, item);
  }
  return finalize([...measured, ...extra.values()]);
}

export async function upstreamQuota(accessToken: string): Promise<Quota[]> {
  const version = agyVersion();
  const issues: unknown[] = [];
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": `antigravity/${version} (aidev_client; os_type=linux; arch=${process.arch === "arm64" ? "arm64" : "amd64"})`
  };

  async function call(host: string, method: string, body: Json, timeout = 4000): Promise<Json> {
    try {
      return await requestJson(`${host}/v1internal:${method}`, "AGY 额度查询", {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      }, timeout);
    } catch (error) {
      issues.push(error);
      return {};
    }
  }

  const onboarding = await call(productionHost, "loadCodeAssist", {});
  const project = string(onboarding.cloudaicompanionProject);
  const body = project ? { project } : {};

  const summary = (host: string, params: Json, timeout?: number) => call(host, "retrieveUserQuotaSummary", params, timeout);
  const merged = pools(await summary(dailyHost, body, 6000));
  const addSummary = (response: Json) => {
    for (const [key, value] of pools(response)) {
      if (!merged.has(key)) merged.set(key, value);
    }
  };
  if (!completePools(merged)) addSummary(await summary(productionHost, body));
  if (completePools(merged)) return finalize([...merged.values()]);

  const [plain, prodModels] = await Promise.all([
    project ? Promise.all([summary(dailyHost, {}), summary(productionHost, {})]) : [],
    call(productionHost, "fetchAvailableModels", body)
  ]);
  plain.forEach(addSummary);
  const measured = [...merged.values()];
  const extractModels = (resp: Json) => Object.entries(object(resp.models)).flatMap(([id, raw]) => {
    const item = object(raw);
    const result = modelQuota(string(item.displayName) ?? id, item);
    return result ? [result] : [];
  });
  let models = extractModels(prodModels);
  if (!models.length && !measured.some((entry) => entry.pool === "Gemini")) {
    models = extractModels(await call(dailyHost, "fetchAvailableModels", body));
  }
  if (models.length || measured.length) return supplementPools(measured, models);
  const authError = issues.find((issue) => issue instanceof HttpError && issue.status === 401);
  if (authError) throw authError;
  throw new Error("AGY 上游未返回可用额度。");
}

export async function combineQuotas(response: Json, status: Json, queryUpstream: () => Promise<Quota[]>): Promise<Quota[]> {
  const local = pools(object(response.response));
  const models = localModels(status);
  if (!local.size && !models.length) return queryUpstream();
  if (!completePools(local)) {
    const remote = await queryUpstream().catch(() => []);
    for (const quota of remote) if (!local.has(quota.label)) local.set(quota.label, quota);
  }
  return supplementPools([...local.values()], models);
}
