import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { getRefreshInterval } from "./scheduler";
import type { Store } from "./store";
import type { Account, Platform, Quota } from "./shared";

export type ActiveAccounts = Partial<Record<Platform, string>>;

const precisePercent = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function quotasOf(account: Account): Quota[] {
  return account.snapshot?.quotas ?? [];
}

function displayLabel(label: string): string {
  return label
    .replace(/\b5h\b/i, "5小时")
    .replace(/\b7d\b/i, "每周")
    .replace(/^(\d+)h$/i, "$1小时")
    .replace(/^(\d+)d$/i, "$1天");
}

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

function countdownFull(resetAt: string | undefined): string | undefined {
  if (!resetAt) return undefined;
  const totalMinutes = Math.ceil((Date.parse(resetAt) - Date.now()) / 60000);
  if (totalMinutes <= 0) return "即将重置";
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const mins = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}天`);
  if (hours > 0) parts.push(`${hours}小时`);
  if (mins > 0 || !parts.length) parts.push(`${mins}分钟`);
  return parts.join(" ");
}

function localTime(value?: string): string {
  return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "未提供";
}

function dateTimeBracket(value?: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function exact(quota: Quota): string {
  const val = quota.note ? `${quota.note} (${precisePercent.format(quota.percent)}%)` : `${precisePercent.format(quota.percent)}%`;
  return quota.resetAt ? `${displayLabel(quota.label)}  ${val}  ·  重置 ${localTime(quota.resetAt)}` : `${displayLabel(quota.label)}  ${val}`;
}

function accountDetails(account: Account, isActive: boolean): string {
  const quotas = displayQuotas(account, isActive);
  const details = quotas.length ? quotas.map(exact) : ["待刷新"];
  if (account.snapshot) details.push(`更新于 ${localTime(account.snapshot.updatedAt)}`);
  return [account.label, ...details].join("\n");
}

function arcColor(percent: number): string {
  if (percent >= 50) return "#369457";
  if (percent >= 20) return "#d19a47";
  return "#d9534f";
}

function renderGaugeCard(quota: Quota): string {
  const pct = Math.max(0, Math.min(100, Math.round(quota.percent)));
  const valText = quota.note ?? `${pct}%`;
  const cd = countdownFull(quota.resetAt);
  const dt = dateTimeBracket(quota.resetAt);
  const subText = cd && dt ? `${cd} (${dt})` : cd ?? (dt ? `(${dt})` : "");

  const segments = 36;
  const filled = Math.round((pct / 100) * segments);
  const color = arcColor(pct);
  const cx = 100;
  const cy = 96;
  const rInner = 54;
  const rOuter = 82;
  const step = Math.PI / segments;
  const gap = 0.018;

  const ticks: string[] = [];
  for (let i = 0; i < segments; i++) {
    const a1 = Math.PI - i * step - gap;
    const a2 = Math.PI - (i + 1) * step + gap;
    const x1o = (cx + rOuter * Math.cos(a1)).toFixed(2);
    const y1o = (cy - rOuter * Math.sin(a1)).toFixed(2);
    const x2o = (cx + rOuter * Math.cos(a2)).toFixed(2);
    const y2o = (cy - rOuter * Math.sin(a2)).toFixed(2);
    const x2i = (cx + rInner * Math.cos(a2)).toFixed(2);
    const y2i = (cy - rInner * Math.sin(a2)).toFixed(2);
    const x1i = (cx + rInner * Math.cos(a1)).toFixed(2);
    const y1i = (cy - rInner * Math.sin(a1)).toFixed(2);
    const fill = i < filled ? color : "#3a3f47";
    ticks.push(`<path d="M${x1o} ${y1o} L${x2o} ${y2o} L${x2i} ${y2i} L${x1i} ${y1i} Z" fill="${fill}"/>`);
  }

  return `
    <div class="gauge-card" title="${escapeHtml(exact(quota))}">
      <svg class="gauge-svg" viewBox="0 0 200 104" aria-hidden="true">
        <path d="M ${cx - rInner + 2} ${cy} A ${rInner - 2} ${rInner - 2} 0 0 1 ${cx + rInner - 2} ${cy} Z" fill="rgba(255,255,255,0.035)"/>
        ${ticks.join("")}
        <text x="${cx}" y="76" text-anchor="middle" class="gauge-val">${escapeHtml(valText)}</text>
      </svg>
      <div class="gauge-title">${escapeHtml(displayLabel(quota.label))}</div>
      ${subText ? `<div class="gauge-sub">${escapeHtml(subText)}</div>` : ""}
    </div>`;
}

function displayQuotas(account: Account, isActive: boolean): Quota[] {
  const quotas = quotasOf(account);
  if (account.platform !== "agy") return quotas;
  if (isActive) {
    return quotas.map((q) => q.pool === "Claude & GPT" ? { ...q, resetAt: undefined } : q);
  }
  const gemini = quotas.find((q) => q.pool === "Gemini" && /\b5h\b/i.test(q.label)) ??
    quotas.find((q) => q.pool === "Gemini");
  const claude = quotas.find((q) => q.pool === "Claude & GPT" && /\b7d\b/i.test(q.label)) ??
    quotas.find((q) => q.pool === "Claude & GPT");
  return [
    ...(gemini ? [gemini] : []),
    ...(claude ? [{ ...claude, resetAt: undefined }] : [])
  ];
}

export class AccountsView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private active: ActiveAccounts = {};
  private readonly collapsedAccounts = new Set<string>();
  private readonly collapsedSections = new Set<Platform>();
  private readonly tick: NodeJS.Timeout;

  constructor(private readonly store: Store, private readonly onVisible?: () => void) {
    this.tick = setInterval(() => this.render(), 60000);
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) this.onVisible?.();
    });
    webviewView.webview.onDidReceiveMessage((msg: { type?: string; id?: string; platform?: Platform }) => {
      if (msg.type === "toggleAccount" && msg.id) {
        if (this.collapsedAccounts.has(msg.id)) this.collapsedAccounts.delete(msg.id);
        else this.collapsedAccounts.add(msg.id);
        this.render();
        return;
      }
      if (msg.type === "toggleSection" && msg.platform) {
        if (this.collapsedSections.has(msg.platform)) this.collapsedSections.delete(msg.platform);
        else this.collapsedSections.add(msg.platform);
        this.render();
        return;
      }
      if (msg.type === "refreshPlatform" && msg.platform) {
        void vscode.commands.executeCommand("accountManager.refreshAll", { platform: msg.platform });
      } else if (msg.type === "setInterval" && msg.platform) {
        void vscode.commands.executeCommand("accountManager.setRefreshInterval", { platform: msg.platform });
      } else if (msg.type === "add" && msg.platform) {
        void vscode.commands.executeCommand(`accountManager.${msg.platform}.add`);
      } else if (msg.type === "import" && msg.platform) {
        void vscode.commands.executeCommand(`accountManager.${msg.platform}.import`);
      } else if (msg.type === "switch" && msg.id) {
        void vscode.commands.executeCommand("accountManager.switch", { id: msg.id });
      } else if (msg.type === "refresh" && msg.id) {
        void vscode.commands.executeCommand("accountManager.refresh", { id: msg.id });
      } else if (msg.type === "delete" && msg.id) {
        void vscode.commands.executeCommand("accountManager.delete", { id: msg.id });
      }
    });
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) this.view = undefined;
    });
    this.render();
    this.onVisible?.();
  }

  update(active: ActiveAccounts): void {
    this.active = active;
    this.render();
  }

  private renderSection(platform: Platform): string {
    const title = platform === "codex" ? "Codex 账户" : "AGY 账户";
    const importLabel = platform === "codex" ? "导入当前账户" : "保存当前账户";
    const sectionCollapsed = this.collapsedSections.has(platform);
    const accounts = this.store.list(platform);
    const activeId = this.active[platform];
    const minutes = getRefreshInterval(platform);
    const intervalLabel = minutes === 0 ? "手动" : `${minutes}m`;

    const content = sectionCollapsed ? "" : accounts.length === 0
      ? `<div class="account-list">
          <div class="empty">
            <div class="empty-actions">
              <button class="btn primary" data-action="add" data-platform="${platform}">＋ 添加账户</button>
              <button class="btn" data-action="import" data-platform="${platform}">↓ ${importLabel}</button>
            </div>
          </div>
        </div>`
      : `<div class="account-list">${accounts.map((account) => {
          const isActive = account.id === activeId;
          const isCollapsed = this.collapsedAccounts.has(account.id);
          const quotas = displayQuotas(account, isActive);
          const grid = quotas.length
            ? `<div class="gauge-grid">${quotas.map(renderGaugeCard).join("")}</div>`
            : `<div class="muted">待刷新…</div>`;
          return `
            <div class="account-card ${isActive ? "is-active" : "is-idle"}">
              <div class="account-head">
                <button class="head-toggle" data-action="toggleAccount" data-id="${escapeHtml(account.id)}" title="${escapeHtml(accountDetails(account, isActive))}">
                  <span class="chev">${isCollapsed ? "▸" : "▾"}</span>
                  <span class="email">${escapeHtml(account.label)}</span>
                  ${isActive ? `<span class="active-pill">✓ 使用中</span>` : ""}
                </button>
                <div class="actions">
                  ${isActive ? "" : `<button class="switch-pill" data-action="switch" data-id="${escapeHtml(account.id)}" title="切换至此账户">⇄ 切换</button>`}
                  <button class="icon-btn" data-action="refresh" data-id="${escapeHtml(account.id)}" title="刷新此账户额度">↻</button>
                  <button class="icon-btn danger" data-action="delete" data-id="${escapeHtml(account.id)}" title="删除已保存账户">✕</button>
                </div>
              </div>
              ${isCollapsed ? "" : grid}
            </div>`;
        }).join("")}</div>`;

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
            <button class="interval-pill" data-action="setInterval" data-platform="${platform}" title="设置${title}刷新间隔（当前：${minutes === 0 ? "手动刷新" : `每 ${minutes} 分钟`}）">⏱ ${intervalLabel}</button>
          </div>
        </div>
        ${content}
      </section>`;
  }

  private render(): void {
    if (!this.view) return;
    const nonce = randomBytes(16).toString("base64");
    const body = `${this.renderSection("codex")}${this.renderSection("agy")}`;

    this.view.webview.html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 6px 8px 14px;
    color: var(--vscode-foreground);
    font-family: var(--vscode-font-family);
    font-size: 12px;
    user-select: none;
  }
  .section {
    margin-bottom: 14px;
  }
  .section + .section {
    padding-top: 10px;
    border-top: 1px solid var(--vscode-sideBarSectionHeader-border, rgba(255,255,255,0.08));
  }
  .section:last-child {
    margin-bottom: 0;
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 2px 2px 7px;
  }
  .section-toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    padding: 0;
    cursor: pointer;
    min-width: 0;
  }
  .section-bar {
    width: 3px;
    height: 14px;
    border-radius: 2px;
    flex-shrink: 0;
  }
  .section.codex .section-bar { background: #38bdf8; }
  .section.agy .section-bar { background: #a78bfa; }
  .section-title {
    font-size: 13px;
    font-weight: 800;
    letter-spacing: 0.02em;
    white-space: nowrap;
  }
  .section.codex .section-title { color: #7dd3fc; }
  .section.agy .section-title { color: #c4b5fd; }
  .section-count {
    font-size: 10.5px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 10px;
    background: rgba(255,255,255,0.08);
    color: var(--vscode-descriptionForeground, rgba(255,255,255,0.72));
  }
  .interval-pill {
    height: 22px;
    padding: 0 7px;
    border-radius: 5px;
    font-family: inherit;
    font-size: 10.5px;
    font-weight: 600;
    color: var(--vscode-descriptionForeground, rgba(255,255,255,0.82));
    background: var(--vscode-editorWidget-background, rgba(255,255,255,0.06));
    border: 1px solid var(--vscode-widget-border, rgba(255,255,255,0.14));
    cursor: pointer;
    white-space: nowrap;
  }
  .interval-pill:hover {
    color: var(--vscode-foreground);
    background: var(--vscode-toolbar-hoverBackground, rgba(255,255,255,0.14));
  }
  .account-list {
    margin-left: 8px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .account-card {
    border-radius: 10px;
    padding: 8px;
    transition: opacity 0.15s ease, border-color 0.15s ease;
  }
  .account-card.is-active {
    background: linear-gradient(180deg, rgba(54, 148, 87, 0.11) 0%, rgba(54, 148, 87, 0.03) 100%);
    border: 1px solid rgba(78, 201, 176, 0.42);
    border-left: 3px solid #4ec9b0;
  }
  .account-card.is-idle {
    background: rgba(255, 255, 255, 0.015);
    border: 1px solid rgba(255, 255, 255, 0.07);
    opacity: 0.72;
  }
  .account-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 7px;
  }
  .head-toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1;
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    padding: 0;
    cursor: pointer;
    text-align: left;
  }
  .chev {
    opacity: 0.65;
    font-size: 11px;
    width: 10px;
    flex-shrink: 0;
  }
  .email {
    font-size: 12.5px;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .account-card.is-idle .email {
    font-weight: 500;
    color: var(--vscode-descriptionForeground, rgba(255,255,255,0.82));
  }
  .active-pill {
    font-size: 10px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(78, 201, 176, 0.18);
    color: #4ec9b0;
    border: 1px solid rgba(78, 201, 176, 0.35);
    flex-shrink: 0;
  }
  .switch-pill {
    height: 21px;
    padding: 0 7px;
    border-radius: 5px;
    border: 1px solid rgba(125, 211, 252, 0.35);
    background: rgba(56, 189, 248, 0.12);
    color: #7dd3fc;
    font-family: inherit;
    font-size: 10.5px;
    font-weight: 600;
    cursor: pointer;
    flex-shrink: 0;
  }
  .switch-pill:hover {
    background: rgba(56, 189, 248, 0.24);
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 3px;
    flex-shrink: 0;
  }
  .icon-btn {
    background: transparent;
    border: none;
    color: var(--vscode-icon-foreground, inherit);
    cursor: pointer;
    border-radius: 4px;
    width: 22px;
    height: 22px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 12.5px;
    opacity: 0.78;
    padding: 0;
  }
  .icon-btn:hover {
    opacity: 1;
    background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.2));
  }
  .icon-btn.danger:hover {
    color: var(--vscode-errorForeground, #f48771);
  }
  .gauge-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .gauge-card {
    background: var(--vscode-editorWidget-background, rgba(0,0,0,0.18));
    border: 1px solid var(--vscode-widget-border, rgba(255,255,255,0.08));
    border-radius: 8px;
    padding: 7px 6px 8px;
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
  }
  .gauge-svg {
    width: 100%;
    max-width: 145px;
    height: auto;
    display: block;
  }
  .gauge-val {
    fill: var(--vscode-foreground);
    font-size: 27px;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
  }
  .gauge-title {
    margin-top: 2px;
    font-size: 12px;
    font-weight: 700;
    color: var(--vscode-foreground);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
  .gauge-sub {
    margin-top: 3px;
    font-size: 10.5px;
    color: var(--vscode-descriptionForeground, rgba(255,255,255,0.62));
    font-variant-numeric: tabular-nums;
    line-height: 1.25;
  }
  .muted {
    opacity: 0.65;
    font-size: 11px;
    padding: 4px 6px;
  }
  .empty {
    padding: 8px 4px;
    text-align: center;
  }
  .empty-actions {
    display: flex;
    gap: 6px;
    justify-content: center;
    flex-wrap: wrap;
  }
  .btn {
    border: none;
    border-radius: 4px;
    padding: 4px 10px;
    font-size: 11.5px;
    cursor: pointer;
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.22));
  }
  .btn.primary {
    color: var(--vscode-button-foreground);
    background: var(--vscode-button-background);
  }
  .btn:hover { opacity: 0.9; }
</style>
</head>
<body>
${body}
<script nonce="${nonce}">
  const api = acquireVsCodeApi();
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
    clearInterval(this.tick);
  }
}

function statusBarSegment(platform: Platform, account?: Account): string {
  const prefix = platform === "codex" ? "Codex" : "Gemini";
  if (!account) return `${prefix} —`;
  const quotas = quotasOf(account);
  const picked = platform === "codex"
    ? quotas.slice(0, 2)
    : quotas.filter((q) => q.pool === "Gemini").slice(0, 2);
  if (!picked.length) return `${prefix} 待刷新`;
  const parts = picked.map((q) => {
    const win = q.label.replace(/^Gemini\s*/i, "").trim();
    const val = q.note ?? `${Math.round(q.percent)}%`;
    return win ? `${win} ${val}` : val;
  });
  return `${prefix} ${parts.join(" · ")}`;
}

function tooltipSection(title: string, icon: string, account?: Account): string {
  if (!account) return `**$(${icon}) ${title}**  \n_未匹配已保存账户_`;
  const all = quotasOf(account);
  const quotas = account.platform === "agy" ? all.filter((q) => q.pool === "Gemini") : all;
  const lines = [`**$(${icon}) ${title}** · \`${account.label}\``];
  if (!quotas.length) {
    lines.push("", "_待刷新_");
  } else {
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
    lines.push("", `$(history) 更新于 ${localTime(account.snapshot.updatedAt)}`);
  }
  return lines.join("\n");
}

export function updateStatus(status: vscode.StatusBarItem, store: Store, active: ActiveAccounts): void {
  const codexAccount = active.codex ? store.get(active.codex) : undefined;
  const agyAccount = active.agy ? store.get(active.agy) : undefined;
  status.text = `$(account) ${statusBarSegment("codex", codexAccount)}  |  ${statusBarSegment("agy", agyAccount)}`;
  const md = new vscode.MarkdownString([
    tooltipSection("Codex", "terminal", codexAccount),
    "---",
    tooltipSection("Gemini", "sparkle", agyAccount),
    "---",
    "$(refresh) 点击状态栏刷新全部额度"
  ].join("\n\n"));
  md.supportThemeIcons = true;
  status.tooltip = md;
  status.show();
}
