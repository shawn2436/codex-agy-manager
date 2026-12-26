const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { test } = require("node:test");
const { account, credentials, fixture } = require("./fixture.cjs");

test("AGY 状态库默认命中即停止，指定邮箱时继续匹配", async (t) => {
  const { AgyProvider } = fixture(t);
  const { db } = new AgyProvider({});
  const reads = [];
  db.databasePaths = async () => ["a", "b", "c"];
  db.readFrom = async (name) => {
    reads.push(name);
    return { email: name + "@example.org", tokens: credentials };
  };
  assert.equal((await db.read()).email, "a@example.org");
  assert.deepEqual(reads, ["a"]);
  reads.length = 0;
  assert.equal((await db.read("b@example.org")).email, "b@example.org");
  assert.deepEqual(reads, ["a", "b"]);
});

test("AGY 只对本窗口唯一的直属后端做切换确认，额度查询仍可查看多窗口", async (t) => {
  let children = "101 102";
  let parent = 77;
  const files = {
    readdir: async (path) => path === "/proc" ? ["101", "102"] : ["42"],
    stat: async () => ({ uid: 1000 }),
    readlink: async () => "/mock/agy",
    readFile: async (path) => {
      if (path.endsWith("/children")) return children;
      if (path.endsWith("/comm")) return "agy";
      if (path.endsWith("/stat")) return `1 (agy) S ${parent}`;
      return "agy\0--hub-port=3000";
    }
  };
  const { AgyHub } = fixture(t, { "node:fs/promises": files });
  const hub = new AgyHub();
  const probed = [];
  hub.probeBackend = async ({ pid }) => {
    probed.push(pid);
    return { session: { pid }, status: { email: pid + "@example.org" } };
  };
  assert.equal(await hub.synchronize("101@example.org"), false);
  parent = 42;
  assert.equal(await hub.synchronize("101@example.org"), false);
  assert.deepEqual(probed, []);
  children = "101";
  assert.equal(await hub.synchronize("101@example.org"), true);
  assert.deepEqual(probed, [101]);
  assert.equal((await hub.sessions()).size, 2);
});

test("AGY 本地四项齐全时不联网，查询期间切换账户则丢弃其他账户的额度", async (t) => {
  const calls = [];
  const buckets = (value) => ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]
    .map((bucketId) => ({ bucketId, remainingFraction: value }));
  const { AgyProvider } = fixture(t, {}, async (url) => {
    calls.push(url.split(":").at(-1));
    return Response.json({ buckets: buckets(0.42) });
  });
  const email = "a@example.org";
  const provider = new AgyProvider({ get: () => ({ email }) });
  const sessions = new Map([[email, { session: {}, status: { email } }]]);
  provider.ready = async () => credentials;
  provider.hub.quota = async () => ({ response: { buckets: buckets(0.12) } });
  provider.hub.verify = async () => true;
  assert.deepEqual((await provider.refresh("a", sessions)).map((q) => q.percent), [12, 12, 12, 12]);
  assert.deepEqual(calls, []);
  provider.hub.verify = async () => false;
  assert.deepEqual((await provider.refresh("a", sessions)).map((q) => q.percent), [42, 42, 42, 42]);
  assert.deepEqual(calls, ["loadCodeAssist", "retrieveUserQuotaSummary"]);
});

test("密钥环工具可选，已安装但写入失败时必须告警", async (t) => {
  const tool = { spawn: () => spawn("/mock/no-secret-tool") };
  const { writeSystemTokens } = fixture(t, { "node:child_process": tool });
  await writeSystemTokens(credentials);
  tool.spawn = () => spawn("/bin/false");
  await assert.rejects(writeSystemTokens(credentials), /密钥环同步失败/);
});

test("AGY 分组已包含四项额度时无需补查，同一模型族的不同窗口独立显示", async (t) => {
  let calls = 0;
  const { AgyProvider } = fixture(t, {}, async () => { calls++; throw new Error("离线"); });
  const email = "a@example.org";
  const provider = new AgyProvider({ get: () => ({ email }) });
  const status = { email, cascadeModelConfigData: { clientModelConfigs: [
    { label: "Gemini", quotaInfo: { remainingFraction: 0.75, resetTime: new Date(Date.now() + 36 * 3600000).toISOString() } }
  ] } };
  const sessions = new Map([[email, { session: {}, status }]]);
  const buckets = [{ window: "5h", remainingFraction: 0.42 }, { window: "weekly", remainingFraction: 0.88 }];
  const groups = ["Gemini", "Claude"].map((displayName) => ({ displayName, buckets }));
  provider.ready = async () => credentials;
  provider.hub.verify = async () => true;
  provider.hub.quota = async () => ({ response: { groups } });
  assert.deepEqual((await provider.refresh("a", sessions)).map((q) => q.percent), [42, 88, 42, 88]);
  assert.equal(calls, 0);
  groups[0].buckets = [buckets[0]];
  const result = await provider.refresh("a", sessions);
  assert.equal(result.find((q) => q.label === "Gemini 7d")?.percent, 75);
});

test("两个窗口同时刷新已过期的 AGY 账户，只续期一次并复用同一结果", async (t) => {
  let renewals = 0;
  const { Store, AgyProvider, vscode } = fixture(t, {}, async (url, { headers }) => {
    if (url.endsWith("/token")) {
      renewals++;
      return Response.json({ access_token: "mock-new", expires_in: 3600 });
    }
    assert.equal(headers.Authorization, "Bearer mock-new");
    return Response.json({ buckets: ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]
      .map((bucketId) => ({ bucketId, remainingFraction: 0.75 })) });
  });
  vscode.workspace.getConfiguration = () => ({ get: () => "mock" });
  const store = new Store();
  await store.save({ ...account("a", "agy"), email: "a@example.org" }, { accessToken: "old", refreshToken: "mock", expiresAt: 1 });
  const results = await Promise.all([store, new Store()].map((s) => new AgyProvider(s).refresh("a", new Map())));
  assert.equal(renewals, 1);
  assert.deepEqual(results.map((quotas) => quotas[0].percent), [75, 75]);
});
