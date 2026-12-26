import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { getRefreshInterval } from "../scheduler";
import { platforms, type Account, type ActiveAccounts, type Platform, type Quota } from "../shared";
import { dateTimeBracket, displayLabel, localTime, precisePercent } from "./format";
import styles from "./sidebar.css";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function exact(quota: Quota): string {
  const val = quota.note ? `${quota.note} (${precisePercent.format(quota.percent)}%)` : `${precisePercent.format(quota.percent)}%`;
  return quota.resetAt ? `${displayLabel(quota.label)}  ${val}  ·  重置 ${localTime(quota.resetAt)}` : `${displayLabel(quota.label)}  ${val}`;
}

function accountDetails(account: Account, quotas: Quota[], error?: string): string {
  const details = quotas.map(exact);
  if (!quotas.length && !error) details.push("待刷新");
  if (error) details.unshift(`刷新失败 · ${error}`);
  if (account.snapshot) details.push(`最近成功更新于 ${localTime(account.snapshot.updatedAt)}`);
  return [account.label, ...details].join("\n");
}

function arcColor(percent: number): string {
  if (percent >= 50) return "#369457";
  if (percent >= 20) return "#d19a47";
  return "#d9534f";
}

const segments = 36;
const gaugePaths = Array.from({ length: segments }, (_, i) => {
  const start = Math.PI - i * Math.PI / segments - 0.018;
  const end = Math.PI - (i + 1) * Math.PI / segments + 0.018;
  const point = (angle: number, radius: number) =>
    `${(100 + radius * Math.cos(angle)).toFixed(2)} ${(96 - radius * Math.sin(angle)).toFixed(2)}`;
  return `M${point(start, 82)} L${point(end, 82)} L${point(end, 54)} L${point(start, 54)} Z`;
});

function renderGaugeCard(quota: Quota): string {
  const pct = Math.max(0, Math.min(100, Math.round(quota.percent)));
  const valText = quota.note ?? `${pct}%`;
  const dt = dateTimeBracket(quota.resetAt);
  const filled = Math.round((pct / 100) * segments);
  const color = arcColor(pct);

  return `
    <div class="gauge-card" title="${escapeHtml(exact(quota))}">
      <svg class="gauge-svg" viewBox="0 0 200 104" aria-hidden="true">
        <path d="M 48 96 A 52 52 0 0 1 152 96 Z" fill="rgba(255,255,255,0.035)"/>
        <path d="${gaugePaths.slice(0, filled).join(" ")}" fill="${color}"/>
        <path d="${gaugePaths.slice(filled).join(" ")}" fill="#3a3f47"/>
        <text x="100" y="76" text-anchor="middle" class="gauge-val">${escapeHtml(valText)}</text>
      </svg>
      <div class="gauge-title">${escapeHtml(displayLabel(quota.label))}</div>
      ${quota.resetAt && dt ? `<div class="gauge-sub"><span data-reset="${Date.parse(quota.resetAt)}"></span> (${dt})</div>` : ""}
    </div>`;
}

function displayQuotas(account: Account): Quota[] {
  const quotas = account.snapshot?.quotas ?? [];
  if (account.platform !== "agy") return quotas;
  return quotas.map((q) => q.pool === "Claude & GPT" ? { ...q, resetAt: undefined } : q);
}

export class AccountsView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private accounts: readonly Account[] = [];
  private active: ActiveAccounts = {};
  private readonly collapsedAccounts = new Set<string>();
  private readonly collapsedSections = new Set<Platform>();
  private errors: ReadonlyMap<string, string> = new Map();

  constructor(private readonly onVisible: () => void) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) this.onVisible();
    });
    webviewView.webview.onDidReceiveMessage(({ type, id, platform }: { type: string; id?: string; platform?: Platform }) => {
      if (type === "toggleAccount" && id) {
        this.toggle(this.collapsedAccounts, id);
      } else if (id && ["switch", "refresh", "organize", "delete"].includes(type)) {
        void vscode.commands.executeCommand(`accountManager.${type}`, { id });
      } else if (platform && platforms.includes(platform)) {
        if (type === "toggleSection") this.toggle(this.collapsedSections, platform);
        if (type === "refreshPlatform") void vscode.commands.executeCommand("accountManager.refreshAll", { platform });
        if (type === "setInterval") void vscode.commands.executeCommand("accountManager.setRefreshInterval", { platform });
        if (type === "add" || type === "import") void vscode.commands.executeCommand(`accountManager.${platform}.${type}`);
      }
    });
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) this.view = undefined;
    });
    this.render();
    this.onVisible();
  }

  update(accounts: readonly Account[], active: ActiveAccounts, errors: ReadonlyMap<string, string>): void {
    this.accounts = accounts;
    this.active = active;
    this.errors = errors;
    this.render();
  }

  private toggle<T>(collapsed: Set<T>, key: T): void {
    if (!collapsed.delete(key)) collapsed.add(key);
    this.render();
  }

  private renderAccount(account: Account): string {
    const id = escapeHtml(account.id);
    const isActive = account.id === this.active[account.platform];
    const isCollapsed = this.collapsedAccounts.has(account.id);
    const quotas = displayQuotas(account);
    const error = this.errors.get(account.id);
    const grid = isCollapsed ? "" : quotas.length
      ? `<div class="gauge-grid">${quotas.map(renderGaugeCard).join("")}</div>`
      : error ? "" : `<div class="muted">待刷新…</div>`;
    const stale = error && account.snapshot ? `<br>显示上次结果 · ${localTime(account.snapshot.updatedAt)}` : "";
    return `
      <div class="account-card ${isActive ? "is-active" : "is-idle"}">
        <div class="account-head">
          <button class="head-toggle" data-action="toggleAccount" data-id="${id}"
            title="${escapeHtml(accountDetails(account, quotas, error))}">
            <span class="chev">${isCollapsed ? "▸" : "▾"}</span>
            <span class="email">${escapeHtml(account.alias ?? account.label)}</span>
            ${isActive ? `<span class="active-pill">✓ 使用中</span>` : ""}
          </button>
          <div class="actions">
            ${isActive ? "" : `<button class="switch-pill" data-action="switch" data-id="${id}" title="切换至此账户">⇄ 切换</button>`}
            <button class="icon-btn" data-action="refresh" data-id="${id}" title="刷新此账户额度">↻</button>
            <button class="icon-btn" data-action="organize" data-id="${id}" title="备注与排序">⋯</button>
            <button class="icon-btn danger" data-action="delete" data-id="${id}" title="删除已保存账户">✕</button>
          </div>
        </div>
        ${error ? `<div class="refresh-error">⚠ 刷新失败${isCollapsed ? "" : ` · ${escapeHtml(error)}${stale}`}</div>` : ""}
        ${grid}
      </div>`;
  }

  private renderSection(platform: Platform): string {
    const title = platform === "codex" ? "Codex 账户" : "AGY 账户";
    const importLabel = platform === "codex" ? "导入当前账户" : "保存当前账户";
    const sectionCollapsed = this.collapsedSections.has(platform);
    const accounts = this.accounts.filter((account) => account.platform === platform);
    const minutes = getRefreshInterval(platform);
    const intervalLabel = minutes === 0 ? "手动" : `${minutes}m`;
    const intervalTitle = minutes === 0 ? "手动刷新" : `每 ${minutes} 分钟`;

    const content = sectionCollapsed ? "" : accounts.length
      ? accounts.map((account) => this.renderAccount(account)).join("")
      : `<div class="empty">
          <div class="empty-actions">
            <button class="btn primary" data-action="add" data-platform="${platform}">＋ 添加账户</button>
            <button class="btn" data-action="import" data-platform="${platform}">↓ ${importLabel}</button>
          </div>
        </div>`;

    return `
      <section class="section ${platform}">
        <div class="section-head">
          <button class="section-toggle" data-action="toggleSection" data-platform="${platform}">
            <span class="section-bar"></span>
            <span class="chev">${sectionCollapsed ? "▸" : "▾"}</span>
            <span class="section-title">${title}</span>
            <span class="section-count">${accounts.length}</span>
          </button>
          <div class="actions">
            <button class="icon-btn" data-action="add" data-platform="${platform}" title="添加${title}">＋</button>
            <button class="icon-btn" data-action="import" data-platform="${platform}" title="${importLabel}">↓</button>
            <button class="icon-btn" data-action="refreshPlatform" data-platform="${platform}" title="刷新全部${title}">↻</button>
            <button class="interval-pill" data-action="setInterval" data-platform="${platform}"
              title="设置${title}刷新间隔（当前：${intervalTitle}）">⏱ ${intervalLabel}</button>
          </div>
        </div>
        ${content && `<div class="account-list">${content}</div>`}
      </section>`;
  }

  private render(): void {
    if (!this.view?.visible) return;
    const nonce = randomBytes(16).toString("base64");
    const body = platforms.map((platform) => this.renderSection(platform)).join("");

    this.view.webview.html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
${styles}
</style>
</head>
<body>
${body}
<script nonce="${nonce}">
  const api = acquireVsCodeApi();
  const countdowns = document.querySelectorAll("[data-reset]");
  function updateCountdowns() {
    if (document.hidden) return;
    const now = Date.now();
    for (const el of countdowns) {
      const minutes = Math.ceil((Number(el.dataset.reset) - now) / 60000);
      const days = Math.floor(minutes / 1440);
      const hours = Math.floor(minutes % 1440 / 60);
      const mins = minutes % 60;
      const parts = [days && days + "天", hours && hours + "小时", mins && mins + "分钟"];
      el.textContent = minutes > 0 ? parts.filter(Boolean).join(" ") : "即将重置";
    }
  }
  if (countdowns.length) {
    updateCountdowns();
    setInterval(updateCountdowns, 60000);
    document.addEventListener("visibilitychange", updateCountdowns);
  }
  document.addEventListener("click", (event) => {
    const el = event.target.closest("[data-action]");
    if (!el) return;
    api.postMessage({ type: el.dataset.action, id: el.dataset.id, platform: el.dataset.platform });
  });
</script>
</body>
</html>`;
  }

  dispose(): void {
    this.view = undefined;
  }
}
