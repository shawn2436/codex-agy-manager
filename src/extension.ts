import * as vscode from "vscode";
import { AgyProvider } from "./providers/agy";
import { CodexProvider } from "./providers/codex";
import { errorMessage, getRefreshInterval, intervalKey, Scheduler } from "./scheduler";
import { Store } from "./store";
import { AccountsView, updateStatus } from "./views";
import type { Account, Platform } from "./shared";

export function activate(context: vscode.ExtensionContext): void {
  if (process.platform !== "linux" || vscode.env.uiKind !== vscode.UIKind.Desktop) {
    void vscode.window.showInformationMessage("Account Manager 目前仅支持 Linux 桌面编辑器（含 Remote SSH）。");
    return;
  }

  const store = new Store(context);
  const codex = new CodexProvider(store);
  const agy = new AgyProvider(store, context.globalStorageUri.fsPath);
  const output = vscode.window.createOutputChannel("Account Manager");
  let lastAgyActive: string | undefined;
  let repaint = async (): Promise<{ codex?: string; agy?: string }> => ({});
  const mainView = new AccountsView(store, () => {
    void repaint().then((active) => {
      if (active.agy && active.agy !== lastAgyActive) {
        lastAgyActive = active.agy;
        return scheduler.refreshPlatform("agy");
      }
      lastAgyActive = active.agy;
      return undefined;
    }).catch(report);
  });
  const status = vscode.window.createStatusBarItem("accountManager.status", vscode.StatusBarAlignment.Right, 30);
  status.name = "Codex / AGY 账户额度";
  status.command = "accountManager.refreshAll";
  repaint = async () => {
    const [codexId, agyId] = await Promise.all([
      store.list("codex").length ? codex.active().catch(() => undefined) : undefined,
      store.list("agy").length ? agy.active().catch(() => undefined) : undefined
    ]);
    const active = { codex: codexId, agy: agyId };
    mainView.update(active);
    updateStatus(status, store, active);
    return active;
  };

  const scheduler = new Scheduler(store, codex, agy, output, async () => { await repaint(); });
  context.subscriptions.push(
    output, mainView, status, scheduler,
    vscode.window.registerWebviewViewProvider("accountManager.main", mainView, { webviewOptions: { retainContextWhenHidden: true } })
  );

  function report(error: unknown): void {
    const message = errorMessage(error);
    if (message === "已取消登录。") return;
    output.appendLine(`⚠️ ${message}`);
    void vscode.window.showErrorMessage(`⚠️ ${message}`);
  }

  function command(name: string, run: (node?: { id?: string; platform?: Platform; minutes?: number }) => Promise<void>): void {
    context.subscriptions.push(vscode.commands.registerCommand(`accountManager.${name}`, (node?: { id?: string; platform?: Platform; minutes?: number }) => run(node).catch(report)));
  }

  let signingIn = false;
  for (const platform of ["codex", "agy"] as const) {
    const provider = platform === "codex" ? codex : agy;
    command(`${platform}.add`, async () => {
      if (signingIn) return;
      signingIn = true;
      let account: Account;
      try {
        account = await vscode.window.withProgress({
          location: vscode.ProgressLocation.Notification,
          title: `正在登录 ${platform === "codex" ? "Codex" : "AGY"}…`,
          cancellable: true
        }, (_, cancellation) => scheduler.run(platform, () => provider.login(cancellation)));
      } finally {
        signingIn = false;
      }
      await added(account);
    });
    command(`${platform}.import`, async () => {
      await added(await scheduler.run(platform, () => provider.importCurrent()));
    });
  }

  async function added(account: Account): Promise<void> {
    await repaint();
    void vscode.window.showInformationMessage(`✅ 已保存 ${account.label}`);
    await scheduler.refresh(account.id);
  }

  function accountFor(node?: { id?: string }): Account | undefined {
    return node?.id ? store.get(node.id) : undefined;
  }

  command("switch", async (node) => {
    const account = accountFor(node);
    if (!account) return;
    const switched = await vscode.window.withProgress({
      title: `正在切换到 ${account.label}…`, location: vscode.ProgressLocation.Notification
    }, () => scheduler.run(account.platform, async () => {
      if (account.platform === "agy") return agy.switchTo(account.id);
      await codex.switchTo(account.id);
      return true;
    }));
    await repaint();
    if (!switched) {
      const choice = await vscode.window.showWarningMessage(
        `⚠️ 已写入 ${account.label}，但 AGY 后端尚未确认切换。`, "Reload Window"
      );
      if (choice === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow");
      return;
    }
    void vscode.window.showInformationMessage(`✅ 已切换到 ${account.label}`);
    void scheduler.refreshPlatform(account.platform).catch(report);
  });

  command("refresh", async (node) => {
    const account = accountFor(node);
    if (!account) return;
    await vscode.window.withProgress({
      title: `正在刷新 ${account.label}…`, location: vscode.ProgressLocation.Window
    }, () => scheduler.refresh(account.id));
  });

  command("refreshAll", async (arg) => {
    const platform = arg?.platform;
    const title = platform === "codex" ? "正在刷新 Codex 账户额度…" : platform === "agy" ? "正在刷新 AGY 账户额度…" : "正在刷新账户额度…";
    const result = await vscode.window.withProgress({
      title, location: vscode.ProgressLocation.Window
    }, () => platform ? scheduler.refreshPlatform(platform) : scheduler.refresh());
    if (result.failed) {
      const choice = await vscode.window.showWarningMessage(
        `⚠️ 已刷新 ${result.succeeded} 个账户，${result.failed} 个失败。`, "查看日志"
      );
      if (choice === "查看日志") output.show(true);
    }
  });

  command("setRefreshInterval", async (arg) => {
    let targetPlatform = arg?.platform;
    if (!targetPlatform) {
      const pickedPlatform = await vscode.window.showQuickPick([
        { label: "Codex 账户", platform: "codex" as Platform },
        { label: "AGY 账户", platform: "agy" as Platform }
      ], { placeHolder: "选择要设置刷新频率的平台" });
      if (!pickedPlatform) return;
      targetPlatform = pickedPlatform.platform;
    }
    const label = targetPlatform === "codex" ? "Codex" : "AGY";
    const current = getRefreshInterval(targetPlatform);
    const options = [
      { label: "手动刷新", description: current === 0 ? "当前" : "不自动定时刷新", minutes: 0 },
      { label: "每 5 分钟", description: current === 5 ? "当前" : "", minutes: 5 },
      { label: "每 10 分钟", description: current === 10 ? "当前" : "", minutes: 10 },
      { label: "每 30 分钟", description: current === 30 ? "当前" : "", minutes: 30 },
      { label: "每 60 分钟", description: current === 60 ? "当前" : "", minutes: 60 }
    ];
    const picked = await vscode.window.showQuickPick(options, { placeHolder: `选择 ${label} 自动刷新频率` });
    if (!picked) return;
    await vscode.workspace.getConfiguration("accountManager").update(intervalKey(targetPlatform), picked.minutes, vscode.ConfigurationTarget.Global);
    await repaint();
    void vscode.window.showInformationMessage(picked.minutes === 0 ? `✅ ${label} 已切换为手动刷新` : `✅ ${label} 已设为每 ${picked.minutes} 分钟自动刷新`);
  });

  command("delete", async (node) => {
    const account = accountFor(node);
    if (!account) return;
    const choice = await vscode.window.showWarningMessage(`删除已保存的 ${account.label}？`, { modal: true }, "删除");
    if (choice !== "删除") return;
    await scheduler.run(account.platform, () => store.remove(account.id));
    await repaint();
  });

  const migrated = store.migrate().catch(() => false);
  const startupTimer = setTimeout(() => {
    void (async () => {
      await migrated;
      if (!store.list().length) return;
      for (let i = 0; i < 6 && store.list("agy").length; i++) {
        const id = await agy.active().catch(() => undefined);
        if (id) {
          lastAgyActive = id;
          break;
        }
        await new Promise((r) => setTimeout(r, 800));
      }
      await scheduler.refresh();
    })().catch(report);
  }, 600);
  context.subscriptions.push({ dispose: () => clearTimeout(startupTimer) });

  void migrated.then(() => repaint()).then((active) => {
    lastAgyActive = active.agy;
  }).catch(report);
}
