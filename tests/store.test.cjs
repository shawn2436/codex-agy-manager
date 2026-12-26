const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const { account, credentials, fixture } = require("./fixture.cjs");

test("不同窗口并发保存、更新、删除时保留各自修改", async (t) => {
  const { Store, file } = fixture(t);
  const a = new Store(), b = new Store();
  await Promise.all([a.save(account("a"), credentials), b.save(account("b"), credentials)]);
  assert.deepEqual(a.list().map((entry) => entry.id).sort(), ["a", "b"]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const snapshot = { updatedAt: new Date().toISOString(), quotas: [] };
  await Promise.all([
    a.saveSnapshots(new Map([["a", snapshot], ["b", snapshot]])),
    b.updateTokens("b", "codex", { accessToken: "new" }),
    b.remove("a")
  ]);
  assert.equal(a.get("a"), undefined);
  assert.ok(b.get("b").snapshot);
  assert.equal((await a.tokens("b", "codex")).accessToken, "new");
});

test("拒绝覆盖截断或结构异常的存储", async (t) => {
  const { Store, file } = fixture(t);
  const store = new Store();
  await store.save(account("a"), credentials);
  for (const raw of ['{"accounts":[', '{}', '{"accounts":[],"tokens":[]}']) {
    fs.writeFileSync(file, raw);
    await assert.rejects(store.save(account("b"), credentials));
    assert.equal(fs.readFileSync(file, "utf8"), raw);
  }
});

test("已迁移的旧账户删除后不会重新导入", async (t) => {
  const { Store } = fixture(t);
  const context = { globalState: { get: () => [account("a")] }, secrets: { get: async () => JSON.stringify(credentials) } };
  const store = new Store(context);
  await store.migrate();
  assert.ok(store.get("a"));
  await store.remove("a");
  await new Store(context).migrate();
  assert.deepEqual(store.list(), []);
});

test("账户备注和平台内顺序可保存，重新导入仍保留备注", async (t) => {
  const { Store } = fixture(t);
  const store = new Store();
  for (const entry of [account("a"), account("x", "agy"), account("b")]) await store.save(entry, credentials);
  await store.setAlias("b", " 常用 ");
  await store.move("b", -1);
  await store.save(account("b"), credentials);
  assert.deepEqual(new Store().list().map((item) => item.id), ["b", "x", "a"]);
  assert.equal(store.get("b").alias, "常用");
  await store.setAlias("b", "");
  assert.equal(store.get("b").alias, undefined);
});

test("两个窗口首次导入同一账户时共享记录，同邮箱不同工作区独立保留", async (t) => {
  const { Store } = fixture(t);
  const a = new Store(), b = new Store();
  const email = "test@example.org";
  for (const platform of ["codex", "agy"]) {
    const [first, second] = await Promise.all([a, b].map((store, i) =>
      store.save({ ...account(platform + i, platform), email }, credentials)));
    assert.equal(first.id, second.id);
    assert.equal(a.list(platform).length, 1);
  }
  const teams = ["team-a", "team-b"].map((accountId) => ({ ...account(accountId), accountId, email: "other@example.org", userId: "same" }));
  const migrated = new Store({ globalState: { get: () => teams }, secrets: { get: async () => JSON.stringify(credentials) } });
  await migrated.migrate();
  assert.deepEqual(migrated.list("codex").slice(1).map((item) => item.accountId), ["team-a", "team-b"]);
});

test("慢批次晚写入时不覆盖另一个窗口较新的额度", async (t) => {
  const { Store } = fixture(t);
  const store = new Store();
  await store.save(account("a"), credentials);
  const snapshot = (second) => ({ updatedAt: new Date(second * 1000).toISOString(), quotas: [{ label: "5h", percent: second }] });
  await store.saveSnapshots(new Map([["a", snapshot(2)]]));
  await new Store().saveSnapshots(new Map([["a", snapshot(1)]]));
  assert.deepEqual(store.get("a").snapshot, snapshot(2));
});
