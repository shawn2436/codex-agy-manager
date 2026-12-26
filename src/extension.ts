import * as vscode from "vscode";
import { AgyProvider } from "./providers/agy/provider";
import { CodexProvider } from "./providers/codex/provider";
import { errorMessage, getRefreshInterval, intervalKey, Scheduler } from "./scheduler";
import { Store } from "./store";
import { platforms, type Account, type ActiveAccounts, type Platform } from "./shared";
import { AccountsView } from "./ui/sidebar";
import { updateStatus } from "./ui/status";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  if (process.platform !== "linux" || vscode.env.uiKind !== vscode.UIKind.Desktop) {
    void vscode.window.showInformationMessage("Account Manager 目前仅支持 Linux 桌面编辑器（含 Remote SSH）。");
    return;
  }

  const store = new Store(context);
  const codex = new CodexProvider(store);
  const agy = new AgyProvider(store, context.globalStorageUri.fsPath);
  const providers = { codex, agy };
  const output = vscode.window.createOutputChannel("Account Manager");
  context.subscriptions.push(output);
  try {
    await store.migrate();
  } catch (error) {
    report(error);
    return;
  }

  const active: ActiveAccounts = {};
  const revisions = { codex: 0, agy: 0 };
  let displayed: Account[] = [];
  let disposed = false;
  const mainView = new AccountsView(() => {
    const previous = active.agy;
    void repaint().then(() => {
      if (active.agy && active.agy !== previous && getRefreshInterval("agy")) return scheduler.refresh(active.agy);
    }).catch(report);
  });
  const status = vscode.window.createStatusBarItem("accountManager.status", vscode.StatusBarAlignment.Right, 30);
  status.name = "Codex / AGY 账户额度";
  status.command = "accountManager.refreshAll";
  const scheduler = new Scheduler(store, codex, agy, output, repaint);

  async function repaint(target?: Platform, tick = false): Promise<void> {
    const accounts = store.list();
    const changed = accounts !== displayed && (accounts.length > 0 || displayed.length > 0);
    let redraw = !tick || changed;
    await Promise.all(platforms.map(async (platform) => {
      if ((target && target !== platform) || (tick && platform === "agy" && !changed)) return;
      const request = ++revisions[platform];
      const provider = providers[platform];
      const id = accounts.some((account) => account.platform === platform) ? await provider.active().catch(() => undefined) : undefined;
      if (request !== revisions[platform] || active[platform] === id) return;
      active[platform] = id;
      redraw = true;
    }));
    if (disposed) return;
    if (redraw) {
      displayed = store.list();
      mainView.update(displayed, active, scheduler.errors);
    }
    updateStatus(status, displayed, active, scheduler.errors);
  }

  const statusTimer = setInterval(() => {
    void repaint(undefined, true).catch((error) => output.appendLine(`⚠️ ${errorMessage(error)}`));
  }, 60000);
  context.subscriptions.push(
    mainView, status, scheduler,
    { dispose: () => { disposed = true; clearInterval(statusTimer); } },
    vscode.window.registerWebviewViewProvider("accountManager.main", mainView, { webviewOptions: { retainContextWhenHidden: true } })
  );

  function report(error: unknown): void {
    const message = errorMessage(error);
    if (message === "已取消登录。") return;
    output.appendLine(`⚠️ ${message}`);
    void vscode.window.showErrorMessage(`⚠️ ${message}`);
  }

  function command(name: string, run: (node?: { id?: string; platform?: Platform }) => Promise<void>): void {
    context.subscriptions.push(vscode.commands.registerCommand(`accountManager.${name}`, (node) => run(node).catch(report)));
  }

  let signingIn = false;
  for (const platform of platforms) {
    const provider = providers[platform];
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
    await repaint(account.platform);
    void vscode.window.showInformationMessage(`✅ 已保存 ${account.label}`);
    if (getRefreshInterval(account.platform)) await scheduler.refresh(account.id);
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
    }, account.id));
    await repaint(account.platform);
    if (!switched) {
      const choice = await vscode.window.showWarningMessage(
        `⚠️ 已写入 ${account.label}，但 AGY 后端尚未确认切换。`, "Reload Window"
      );
      if (choice === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow");
      return;
    }
    void vscode.window.showInformationMessage(`✅ 已切换到 ${account.label}`);
    void scheduler.refreshAfterSwitch(account.platform, account.id).catch(report);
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
    const options = [0, 5, 10, 30, 60].map((minutes) => ({
      label: minutes === 0 ? "手动刷新" : `每 ${minutes} 分钟`,
      description: current === minutes ? "当前" : minutes === 0 ? "不自动定时刷新" : "",
      minutes
    }));
    const picked = await vscode.window.showQuickPick(options, { placeHolder: `选择 ${label} 自动刷新频率` });
    if (!picked) return;
    await vscode.workspace.getConfiguration("accountManager").update(intervalKey(targetPlatform), picked.minutes, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(picked.minutes === 0 ? `✅ ${label} 已切换为手动刷新` : `✅ ${label} 已设为每 ${picked.minutes} 分钟自动刷新`);
  });

  command("organize", async (node) => {
    const account = accountFor(node);
    if (!account) return;
    const accounts = store.list(account.platform);
    const index = accounts.findIndex((item) => item.id === account.id);
    const actions: { label: string; direction: -1 | 0 | 1 }[] = [{ label: "$(edit) 设置备注", direction: 0 }];
    if (index > 0) actions.push({ label: "$(arrow-up) 上移", direction: -1 });
    if (index < accounts.length - 1) actions.push({ label: "$(arrow-down) 下移", direction: 1 });
    const choice = await vscode.window.showQuickPick(actions, { title: account.label });
    if (!choice) return;
    if (choice.direction === 0) {
      const value = await vscode.window.showInputBox({ title: account.label, prompt: "设置账户备注，留空恢复原名称", value: account.alias });
      if (value === undefined) return;
      await store.setAlias(account.id, value);
    } else {
      await store.move(account.id, choice.direction);
    }
    displayed = store.list();
    mainView.update(displayed, active, scheduler.errors);
  });

  command("delete", async (node) => {
    const account = accountFor(node);
    if (!account) return;
    const choice = await vscode.window.showWarningMessage(`删除已保存的 ${account.label}？`, { modal: true }, "删除");
    if (choice !== "删除") return;
    await scheduler.run(account.platform, () => store.remove(account.id));
    scheduler.errors.delete(account.id);
    await repaint(account.platform);
  });

  const startupTimer = setTimeout(() => {
    for (const platform of platforms) {
      if (getRefreshInterval(platform)) void scheduler.refreshPlatform(platform).catch(report);
    }
  }, 600);
  context.subscriptions.push({ dispose: () => clearTimeout(startupTimer) });
  await repaint().catch(report);
}
