const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { compileFunction } = require("node:vm");
const { buildSync } = require("esbuild");

const bundle = buildSync({
  stdin: {
    contents: [
      "extension", "scheduler", "store", "ui/sidebar", "ui/status",
      "providers/agy/provider", "providers/agy/hub", "providers/agy/credentials", "providers/codex/provider"
    ].map((name) => `export * from "./src/${name}";`).join("\n"),
    resolveDir: join(__dirname, "..")
  },
  bundle: true, platform: "node", loader: { ".css": "text" }, external: ["vscode"], write: false
});
const load = compileFunction(bundle.outputFiles[0].text, ["module", "require", "process", "fetch"]);
const account = (id, platform = "codex") => ({ id, label: id, platform });
const credentials = { accessToken: "mock" };
const disposable = { dispose() {} };

function fixture(t, overrides = {}, fetch) {
  const home = fs.mkdtempSync(join(tmpdir(), "account-manager-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const vscode = {
    env: { appName: "Code", uiKind: 1 }, UIKind: { Desktop: 1 }, ProgressLocation: {}, StatusBarAlignment: { Right: 1 }, MarkdownString: class {},
    workspace: { getConfiguration: () => ({ get: () => 0 }), onDidChangeConfiguration: () => disposable },
    extensions: { getExtension: () => undefined },
    commands: { registerCommand: () => disposable },
    window: {
      registerWebviewViewProvider: () => disposable,
      createOutputChannel: () => ({ ...disposable, appendLine() {} }),
      createStatusBarItem: () => ({ ...disposable, show() {} }),
      showErrorMessage: assert.fail
    }
  };
  const modules = { vscode, "node:os": { homedir: () => home }, "node:http": {}, "node:https": {}, ...overrides };
  const host = { env: { XDG_CONFIG_HOME: home }, platform: "linux", pid: 42, getuid: () => 1000, execPath: "/mock/code" };
  const mod = {};
  load(mod, (name) => modules[name] ?? require(name), host, fetch);
  return { ...mod.exports, home, vscode, file: join(home, "account-manager", "store.json") };
}

module.exports = { account, credentials, disposable, fixture };
