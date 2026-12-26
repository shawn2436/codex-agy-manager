import { number, object, resetTime, type Json, type Quota } from "../../shared";

function windowLabel(seconds: number | undefined, fallbackWeekly: boolean): string {
  if (seconds !== undefined && seconds > 0) {
    if (seconds >= 86400) return `${Math.round(seconds / 86400)}d`;
    if (seconds >= 3600) return `${Math.round(seconds / 3600)}h`;
    return `${Math.max(1, Math.round(seconds / 60))}m`;
  }
  return fallbackWeekly ? "7d" : "5h";
}

function parseRateLimit(limit: Json, prefix?: string): Quota[] {
  const primary = object(limit.primary_window ?? limit.primaryWindow);
  const secondary = object(limit.secondary_window ?? limit.secondaryWindow);
  const duration = (value: Json) => number(value.limit_window_seconds ?? value.limitWindowSeconds);
  const windows = [primary, secondary]
    .filter((value) => Object.keys(value).length > 0)
    .sort((a, b) => (duration(a) ?? Infinity) - (duration(b) ?? Infinity));
  const now = Date.now();

  return windows.flatMap((value, index) => {
    const used = number(value.used_percent ?? value.usedPercent);
    const remaining = number(value.remaining_percent ?? value.remainingPercent);
    const left = number(value.remaining ?? value.requests_left ?? value.requestsLeft);
    const total = number(value.limit ?? value.requests_limit ?? value.requestsLimit);
    const percent = used !== undefined ? 100 - used : remaining ??
      (left !== undefined && total !== undefined && total > 0 ? left / total * 100 : undefined);
    if (percent === undefined || percent < 0 || percent > 100) return [];
    const seconds = duration(value);
    const fallbackWeekly = windows.length === 2 ? index === 1 : value === secondary;
    const base = windowLabel(seconds, fallbackWeekly);
    const label = prefix ? `${prefix} ${base}` : base;
    const after = number(value.reset_after_seconds ?? value.resetAfterSeconds ?? value.reset_after ?? value.resetAfter);
    const resetAt = resetTime(value.reset_at ?? value.resetAt ?? value.reset_time ?? value.resetTime) ??
      (after !== undefined && after >= 0 ? resetTime(now + after * 1000) : undefined);
    return [{ label, percent, resetAt }];
  });
}

export function quotaWindows(data: Json): Quota[] {
  const limit = object(data.rate_limit ?? data.rateLimit);
  const results = parseRateLimit(limit);
  if (!results.length) {
    const codeReview = object(data.code_review_rate_limit ?? data.codeReviewRateLimit ?? data.code_review);
    results.push(...parseRateLimit(codeReview, "Review"));
  }
  const credits = object(data.credits);
  if (!results.length && Object.keys(credits).length > 0) {
    if (credits.unlimited === true) {
      results.push({ label: "Credits", percent: 100, note: "无限" });
    } else if (credits.balance !== undefined && credits.balance !== null) {
      const balance = String(credits.balance);
      results.push({ label: "Credits", percent: credits.has_credits === false ? 0 : 100, note: balance });
    }
  }
  return results;
}
