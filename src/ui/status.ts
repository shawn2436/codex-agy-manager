import * as vscode from "vscode";
import type { Account, ActiveAccounts, Platform } from "../shared";
import { dateTimeBracket, displayLabel, localTime, precisePercent } from "./format";

function countdownShort(resetAt: string | undefined): string | undefined {
  if (!resetAt) return undefined;
  const minutes = Math.ceil((Date.parse(resetAt) - Date.now()) / 60000);
  if (minutes <= 0) return "即将重置";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours > 0 ? `${days}d${remHours}h` : mins > 0 ? `${days}d0h${mins}m` : `${days}d0h`;
  }
  return `${hours}h${mins ? `${mins}m` : ""}`;
}

function statusQuotas(account: Account) {
  const quotas = account.snapshot?.quotas ?? [];
  return account.platform === "agy" ? quotas.filter((q) => q.pool === "Gemini") : quotas;
}

function statusBarSegment(platform: Platform, account?: Account, error?: string): string {
  const name = platform === "codex" ? "Codex" : "Gemini";
  const prefix = error ? `$(warning) ${name}` : name;
  if (!account) return `${prefix} —`;
  const picked = statusQuotas(account).slice(0, 2);
  if (!picked.length) return `${prefix} ${error ? "刷新失败" : "待刷新"}`;
  const parts = picked.map((q) => {
    const win = q.label.replace(/^Gemini\s*/i, "").trim();
    const val = q.note ?? `${Math.round(q.percent)}%`;
    return win ? `${win} ${val}` : val;
  });
  return `${prefix} ${parts.join(" · ")}${error ? " (旧)" : ""}`;
}

function tooltipSection(title: string, icon: string, account?: Account, error?: string): string {
  if (!account) return `**$(${icon}) ${title}**  \n_未匹配已保存账户_`;
  const quotas = statusQuotas(account);
  const lines = [`**$(${icon}) ${title}** · \`${account.label}\``];
  if (error) lines.push("", `$(warning) 刷新失败 · \`${error.replaceAll("`", "'")}\``);
  if (!quotas.length && !error) lines.push("", "_待刷新_");
  if (quotas.length) {
    lines.push("", "| 额度项 | 剩余 | 重置时间 |", "| :--- | :--- | :--- |");
    for (const q of quotas) {
      const label = account.platform === "agy"
        ? displayLabel(q.label.replace(/^Gemini\s*/i, "").trim() || q.label)
        : displayLabel(q.label);
      const val = q.note ? `${q.note} (${precisePercent.format(q.percent)}%)` : `**${precisePercent.format(q.percent)}%**`;
      const cd = countdownShort(q.resetAt);
      const dt = dateTimeBracket(q.resetAt);
      const reset = cd && dt ? `${cd} (${dt})` : cd ?? dt ?? "";
      lines.push(`| ${label}\u00A0\u00A0 | ${val}\u00A0\u00A0 | ${reset} |`);
    }
  }
  if (account.snapshot) {
    lines.push("", `$(history) 最近成功更新于 ${localTime(account.snapshot.updatedAt)}`);
  }
  return lines.join("\n");
}

export function updateStatus(
  status: vscode.StatusBarItem, accounts: readonly Account[], active: ActiveAccounts, errors: ReadonlyMap<string, string>
): void {
  const codexAccount = accounts.find((item) => item.id === active.codex);
  const agyAccount = accounts.find((item) => item.id === active.agy);
  const codexError = codexAccount && errors.get(codexAccount.id);
  const agyError = agyAccount && errors.get(agyAccount.id);
  status.text = `$(account) ${statusBarSegment("codex", codexAccount, codexError)}  |  ${statusBarSegment("agy", agyAccount, agyError)}`;
  const md = new vscode.MarkdownString([
    tooltipSection("Codex", "terminal", codexAccount, codexError),
    "---",
    tooltipSection("Gemini", "sparkle", agyAccount, agyError),
    "---",
    "$(refresh) 点击状态栏刷新全部额度"
  ].join("\n\n"));
  md.supportThemeIcons = true;
  status.tooltip = md;
  status.show();
}
