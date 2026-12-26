const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { account, credentials, fixture } = require("./fixture.cjs");

test("Codex 百分比独立计算，不把未触限解读为无限", async (t) => {
  let limit;
  const { CodexProvider } = fixture(t, {}, async () => Response.json({ rate_limit: limit }));
  const provider = new CodexProvider({});
  provider.ready = async () => credentials;
  for (const other of [0, 2]) {
    limit = { primary_window: { used_percent: 0.5 }, secondary_window: { used_percent: other } };
    assert.equal((await provider.refresh("a"))[0].percent, 99.5);
  }
  limit = { allowed: true, limit_reached: false };
  await assert.rejects(provider.refresh("a"), /未返回可用额度/);
});

test("Codex 旧账户续期完成时，保留已经切换的新账户", async (t) => {
  let resume, started;
  const paused = new Promise((resolve) => { resume = resolve; });
  const renewing = new Promise((resolve) => { started = resolve; });
  const { Store, CodexProvider, home } = fixture(t, {}, async (url) => {
    if (url.endsWith("/token")) {
      started();
      await paused;
      return Response.json({ access_token: "renewed" });
    }
    return Response.json({ rate_limit: { primary_window: { used_percent: 30 } } });
  });
  const store = new Store();
  const provider = new CodexProvider(store);
  const tokens = (id) => ({ accountId: id, accessToken: id, idToken: "test", updatedAt: Date.now() });
  for (const id of ["a", "b"]) await store.save({ ...account(id), accountId: id }, tokens(id));
  await provider.switchTo("a");
  await store.updateTokens("a", "codex", { ...tokens("a"), refreshToken: "mock", updatedAt: Date.now() + 1000 });
  const refresh = provider.refresh("a");
  await renewing;
  await provider.switchTo("b");
  resume();
  await refresh;
  assert.equal(JSON.parse(fs.readFileSync(join(home, ".codex", "auth.json"))).tokens.account_id, "b");
  assert.equal((await store.tokens("a", "codex")).accessToken, "renewed");
});

test("多窗口同时续期同一 Codex 账户只请求一次，迟到的 401 复用新凭据", async (t) => {
  let renewals = 0, queries = 0;
  const { Store, CodexProvider } = fixture(t, {}, async (url, { headers }) => {
    if (url.endsWith("/token")) {
      renewals++;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return Response.json({ access_token: "new", refresh_token: "new-refresh" });
    }
    queries++;
    if (headers.Authorization === "Bearer old") return new Response(null, { status: 401 });
    return Response.json({ rate_limit: { primary_window: { used_percent: 20 } } });
  });
  const first = new Store();
  const idToken = "mock." + Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString("base64url") + ".mock";
  await first.save(account("a"), { accessToken: "old", refreshToken: "old-refresh", idToken, updatedAt: 1 });
  const providers = [new CodexProvider(first), new CodexProvider(new Store())];
  await Promise.all(providers.map((provider) => provider.refresh("a")));
  assert.equal(renewals, 1);
  assert.equal(queries, 4);
  assert.equal((await first.tokens("a", "codex")).refreshToken, "new-refresh");
});

test("续期请求返回前重新登录，晚到的结果不能写回旧凭据", async (t) => {
  let resume, started;
  const paused = new Promise((resolve) => { resume = resolve; });
  const renewing = new Promise((resolve) => { started = resolve; });
  const { Store, CodexProvider } = fixture(t, {}, async (url) => {
    if (url.endsWith("/token")) {
      started();
      await paused;
      return Response.json({ access_token: "obsolete" });
    }
    return Response.json({ rate_limit: { primary_window: { used_percent: 0 } } });
  });
  const store = new Store();
  await store.save(account("a"), { accessToken: "old", refreshToken: "old-refresh", idToken: "test", updatedAt: 1 });
  const refresh = new CodexProvider(store).refresh("a");
  await renewing;
  await new Store().save(account("a"), { accessToken: "login", refreshToken: "new-refresh", idToken: "test", updatedAt: 2 });
  resume();
  await refresh;
  assert.equal((await store.tokens("a", "codex")).accessToken, "login");
});

test("同批 Codex 账户共用一次本地身份读取，下一批重新读取", async (t) => {
  let reads = 0;
  const files = { ...fs.promises, readFile: async (path, ...args) => {
    if (path.endsWith("/auth.json")) reads++;
    return fs.promises.readFile(path, ...args);
  } };
  const { Store, CodexProvider } = fixture(t, { "node:fs/promises": files },
    async () => Response.json({ rate_limit: { primary_window: { used_percent: 50 } } }));
  const store = new Store();
  const provider = new CodexProvider(store);
  const ids = ["a", "b", "c", "d", "e"];
  for (const id of ids) await store.save(account(id), { accessToken: id, idToken: "mock", updatedAt: 1 });
  await Promise.all(ids.map((id) => provider.refresh(id)));
  assert.equal(reads, 1);
  await provider.refresh("a");
  assert.equal(reads, 2);
});
