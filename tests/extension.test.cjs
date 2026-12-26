const assert = require("node:assert/strict");
const { test } = require("node:test");
const { compileFunction } = require("node:vm");
const { account, credentials, disposable, fixture } = require("./fixture.cjs");

test("双平台手动模式启动不查额度，显式刷新十个账户每个平台只写一次", async (t) => {
  const { activate, Store, CodexProvider, AgyProvider, home, vscode } = fixture(t);
  const store = new Store();
  for (let i = 0; i < 10; i++) await store.save(account(String(i), i < 5 ? "codex" : "agy"), credentials);
  let queries = 0, writes = 0, probes = 0;
  const write = Store.prototype.writeDisk;
  Store.prototype.writeDisk = function (data) { writes++; return write.call(this, data); };
  AgyProvider.prototype.active = async () => { probes++; return "5"; };
  CodexProvider.prototype.active = async () => "0";
  AgyProvider.prototype.quotaSession = async () => new Map();
  AgyProvider.prototype.refresh = CodexProvider.prototype.refresh = async () => { queries++; return []; };
  const commands = new Map();
  vscode.commands.registerCommand = (name, fn) => { commands.set(name, fn); return disposable; };
  vscode.window.withProgress = async (_, operation) => operation();
  vscode.window.showInformationMessage = () => {};
  CodexProvider.prototype.switchTo = async () => {};
  const subscriptions = [];
  t.after(() => subscriptions.forEach((item) => item.dispose()));
  await activate({ subscriptions, globalState: { get: () => [] }, globalStorageUri: { fsPath: home } });
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.deepEqual({ queries, writes, probes }, { queries: 0, writes: 0, probes: 1 });
  await commands.get("accountManager.switch")({ id: "1" });
  assert.equal(queries, 0);
  await Promise.all([commands.get("accountManager.refreshAll")(), commands.get("accountManager.refresh")({ id: "0" })]);
  assert.deepEqual({ queries, writes }, { queries: 10, writes: 2 });
});

test("切换无需等待其他账户，刷新失败保留旧值并在重试后清除提示", async (t) => {
  const { Scheduler } = fixture(t);
  let release, failed = true;
  const slow = new Promise((resolve) => { release = resolve; });
  const saved = new Map();
  const store = {
    list: () => [account("a"), account("b")],
    saveSnapshots: async (updates) => { for (const [id, quota] of updates) saved.set(id, quota); }
  };
  const provider = { refresh: async (id) => {
    if (id === "a") await slow;
    if (id === "a" && failed) throw new Error("超时");
    return [{ label: "5h", percent: 50 }];
  } };
  const scheduler = new Scheduler(store, provider, {}, { appendLine() {} }, async () => {});
  t.after(() => scheduler.dispose());
  const refresh = scheduler.refreshPlatform("codex");
  await scheduler.run("codex", async () => {}, "b");
  release();
  assert.deepEqual(await refresh, { succeeded: 1, failed: 1 });
  assert.deepEqual([...saved.keys()], ["b"]);
  assert.equal(scheduler.errors.get("a"), "超时");
  failed = false;
  await scheduler.refreshPlatform("codex");
  assert.equal(scheduler.errors.size, 0);
});

test("面板展开非当前 AGY 全部额度，倒计时和失败状态可独立更新", (t) => {
  const { AccountsView, updateStatus } = fixture(t);
  const quotas = ["Gemini 5h", "Gemini 7d", "Claude & GPT 5h", "Claude & GPT 7d"].map((label) => ({
    label, pool: label.startsWith("Gemini") ? "Gemini" : "Claude & GPT", percent: 42, resetAt: new Date().toISOString()
  }));
  const entry = { ...account("x", "agy"), alias: "<A>", snapshot: { quotas, updatedAt: new Date().toISOString() } };
  const panel = new AccountsView(() => {});
  const webview = { onDidReceiveMessage() {} };
  panel.resolveWebviewView({ webview, visible: true, onDidChangeVisibility() {}, onDidDispose() {} });
  const errors = new Map([["x", "超时"]]);
  panel.update([entry], {}, errors);
  assert.match(webview.html, /&lt;A&gt;/);
  assert.match(webview.html, /超时/);
  assert.equal(webview.html.match(/class="gauge-card"/g).length, 4);
  assert.equal(webview.html.match(/data-reset="/g).length, 2);
  const script = webview.html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)[1];
  const clock = { dataset: { reset: "120000" } };
  let now = 0, tick;
  const document = { querySelectorAll: () => [clock], addEventListener() {} };
  const render = compileFunction(script, ["document", "acquireVsCodeApi", "setInterval", "Date"]);
  render(document, () => ({}), (callback) => { tick = callback; }, { now: () => now });
  assert.equal(clock.textContent, "2分钟");
  now = 60000;
  tick();
  assert.equal(clock.textContent, "1分钟");
  const status = { show() {} };
  updateStatus(status, [entry], { agy: "x" }, errors);
  assert.match(status.text, /旧/);
  updateStatus(status, [entry], { agy: "x" }, new Map());
  assert.doesNotMatch(status.text, /旧/);
});

test("侧栏内嵌样式，折叠状态独立，按钮只触发对应的账户和平台命令", (t) => {
  const { AccountsView, vscode } = fixture(t);
  const commands = [];
  vscode.commands.executeCommand = (...args) => commands.push(args);
  let send;
  const webview = { onDidReceiveMessage(fn) { send = fn; } };
  const view = { webview, visible: true, onDidChangeVisibility() {}, onDidDispose() {} };
  const panel = new AccountsView(() => {});
  panel.resolveWebviewView(view);
  panel.update([account("abc"), account("xyz", "agy")], {}, new Map());
  assert.match(webview.html, /<style nonce="[^"]+">[\s\S]*\.account-card \{/);
  send({ type: "toggleAccount", id: "abc" });
  send({ type: "toggleSection", platform: "agy" });
  assert.match(webview.html, /data-id="abc"/);
  assert.doesNotMatch(webview.html, /data-id="xyz"|待刷新…/);
  send({ type: "toggleSection", platform: "agy" });
  assert.equal(webview.html.match(/待刷新…/g).length, 1);
  send({ type: "toggleAccount", id: "abc" });
  assert.equal(webview.html.match(/待刷新…/g).length, 2);
  send({ type: "organize", id: "abc" });
  send({ type: "import", platform: "agy" });
  send({ type: "refreshPlatform", platform: "codex" });
  send({ type: "unknown", id: "abc" });
  send({ type: "add", platform: "unknown" });
  assert.deepEqual(commands, [
    ["accountManager.organize", { id: "abc" }],
    ["accountManager.agy.import"],
    ["accountManager.refreshAll", { platform: "codex" }]
  ]);
  view.visible = false;
  const html = webview.html;
  panel.update([], {}, new Map());
  assert.equal(webview.html, html);
});

test("手动模式同步其他窗口的账户和快照，未变化时不重绘或探测 AGY", async (t) => {
  const { activate, Store, CodexProvider, AgyProvider, AccountsView, home, vscode } = fixture(t);
  const snapshot = (percent) => ({ updatedAt: new Date().toISOString(), quotas: [{ label: "5h", percent }] });
  let accounts = [{ ...account("a"), snapshot: snapshot(20) }, { ...account("b"), snapshot: snapshot(70) }, account("x", "agy")];
  Store.prototype.migrate = async () => false;
  let reads = 0;
  Store.prototype.list = (platform) => {
    reads++;
    return platform ? accounts.filter((a) => a.platform === platform) : accounts;
  };
  Store.prototype.saveSnapshots = async () => {};
  let tick, current = "a", probes = 0, renders = 0, shown;
  t.mock.method(globalThis, "setInterval", (fn) => { tick = fn; });
  const status = { ...disposable, show() {} };
  vscode.window.createStatusBarItem = () => status;
  const commands = new Map();
  vscode.commands.registerCommand = (name, fn) => { commands.set(name, fn); return disposable; };
  vscode.window.withProgress = (_, operation) => operation();
  AccountsView.prototype.update = (_, active) => { renders++; shown = active.codex; };
  CodexProvider.prototype.active = async () => current;
  CodexProvider.prototype.refresh = async () => [];
  AgyProvider.prototype.active = async () => { probes++; return "x"; };
  const subscriptions = [];
  t.after(() => subscriptions.forEach((item) => item.dispose()));
  await activate({ subscriptions, globalState: { get: () => [] }, globalStorageUri: { fsPath: home } });
  reads = 0;
  tick();
  await new Promise(setImmediate);
  assert.equal(reads, 1);
  assert.deepEqual([shown, probes, renders], ["a", 1, 1]);
  current = "b";
  tick();
  await new Promise(setImmediate);
  assert.deepEqual([shown, probes, renders], ["b", 1, 2]);
  assert.match(status.text, /70%/);
  accounts = accounts.map((a) => a.id === "b" ? { ...a, snapshot: snapshot(45) } : a);
  tick();
  await new Promise(setImmediate);
  assert.equal(renders, 3);
  assert.match(status.text, /45%/);
  const before = probes;
  await commands.get("accountManager.refresh")({ id: "b" });
  assert.equal(probes, before);
});

test("重绘期间再次刷新成功，不改变前一轮的失败统计", async (t) => {
  const { Scheduler } = fixture(t);
  let release, started, calls = 0;
  const blocked = new Promise((resolve) => { release = resolve; });
  const painting = new Promise((resolve) => { started = resolve; });
  const store = { list: () => [account("a")], saveSnapshots: async () => {} };
  const provider = { refresh: async () => {
    if (++calls === 1) throw new Error("首次失败");
    return [];
  } };
  const scheduler = new Scheduler(store, provider, {}, { appendLine() {} }, async () => {
    if (calls === 1) { started(); await blocked; }
  });
  t.after(() => scheduler.dispose());
  const first = scheduler.refreshPlatform("codex");
  await painting;
  assert.deepEqual(await scheduler.refreshPlatform("codex"), { succeeded: 1, failed: 0 });
  release();
  assert.deepEqual(await first, { succeeded: 0, failed: 1 });
  assert.equal(scheduler.errors.size, 0);
});
