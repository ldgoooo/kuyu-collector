import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { getHistoryPage } from "../history-list.mjs";
import {
  mergePlatformNames, resolveGroupedTaskStatus, resolveHistoryPlatforms, retainTaskHistory
} from "../history-platforms.mjs";

function task(id, status = "queued", overrides = {}) {
  return {
    id: `task-${id}`, question: `品牌问题 ${id}`, status,
    platforms: ["doubao"], children: { doubao: { status } }, ...overrides
  };
}

test("every task in a batch larger than 50 is reachable through pagination", () => {
  const entries = Array.from({ length: 137 }, (_, i) => task(i));
  const ids = [];
  for (let page = 1; page <= 7; page++) {
    const result = getHistoryPage(entries, { page });
    assert.equal(result.total, 137);
    assert.equal(result.pageCount, 7);
    ids.push(...result.items.map((item) => item.id));
  }
  assert.deepEqual(ids, entries.map((item) => item.id));
});

test("search matches Chinese questions, multiple keywords, and case-insensitive IDs before paging", () => {
  const entries = Array.from({ length: 60 }, (_, i) => task(i));
  entries[59].question = "昆山 本地装修 品牌";
  assert.equal(getHistoryPage(entries, { query: " 昆山 品牌 " }).items[0].id, "task-59");
  assert.equal(getHistoryPage(entries, { query: "TASK-59" }).total, 1);
  assert.equal(getHistoryPage(entries, { query: "不存在" }).total, 0);
});

test("status and platform filters refer to the same child task", () => {
  const mixed = task(1, "running", {
    platforms: ["doubao", "deepseek"],
    children: { doubao: { status: "failed" }, deepseek: { status: "running" } }
  });
  assert.equal(getHistoryPage([mixed], { status: "failed" }).total, 1);
  assert.equal(getHistoryPage([mixed], { status: "failed", platform: "doubao" }).total, 1);
  assert.equal(getHistoryPage([mixed], { status: "failed", platform: "deepseek" }).total, 0);
  assert.equal(getHistoryPage([mixed], { status: "active" }).total, 1);
  assert.equal(getHistoryPage([mixed], { platform: "kimi" }).total, 0);
});

test("completed group filter excludes partially completed work; selected platform can be completed", () => {
  const mixed = task(1, "queued", {
    platforms: ["doubao", "qianwen"],
    children: { doubao: { status: "success" } }
  });
  assert.equal(getHistoryPage([mixed], { status: "success" }).total, 0);
  assert.equal(getHistoryPage([mixed], { status: "success", platform: "doubao" }).total, 1);
  assert.equal(getHistoryPage([mixed], { status: "queued", platform: "qianwen" }).total, 0);
  assert.equal(getHistoryPage([mixed], { status: "idle", platform: "qianwen" }).total, 1);
  assert.equal(getHistoryPage([mixed], { status: "active", platform: "qianwen" }).total, 1);
});

test("pagination clamps after deletions, handles empty results and validates page sizes", () => {
  const entries = Array.from({ length: 21 }, (_, i) => task(i));
  assert.equal(getHistoryPage(entries, { page: 99 }).page, 2);
  assert.equal(getHistoryPage(entries.slice(0, 20), { page: 2 }).page, 1);
  assert.deepEqual(getHistoryPage([], { page: 9 }), {
    items: [], total: 0, page: 1, pageCount: 1, start: 0, end: 0
  });
  assert.equal(getHistoryPage(entries, { pageSize: "10" }).items.length, 10);
  assert.equal(getHistoryPage(entries, { page: -1, pageSize: 0 }).items.length, 20);
});

test("retention preserves every unfinished task and limits only completed records", () => {
  const entries = [
    ...Array.from({ length: 510 }, (_, i) => task(i, i % 2 ? "failed" : "success")),
    task("running", "running"), task("login", "waiting_login"), task("idle", "idle"),
    ...Array.from({ length: 137 }, (_, i) => task(`queued-${i}`))
  ];
  const retained = retainTaskHistory(entries);
  assert.equal(retained.length, 640);
  assert.deepEqual(retained.slice(500), entries.slice(510));
  assert.equal(retained[499].id, "task-499");
  assert.equal(entries.length, 650);
});

test("retention accounts for incomplete platform groups and legacy records", () => {
  const entry = task(1, "failed", {
    platforms: ["doubao", "kimi"], children: { doubao: { status: "failed" } }
  });
  assert.equal(retainTaskHistory([entry], 0).length, 1);
  assert.equal(retainTaskHistory([{ status: "queued", task: { id: "old" } }], 0).length, 1);
  assert.equal(retainTaskHistory([{ status: "success", task: { id: "old" } }], 0).length, 0);
});

test("both background history writers preserve more than 50 queued questions", async () => {
  const source = await readFile(new URL("../background.js", import.meta.url), "utf8");
  let storedHistory = Array.from({ length: 70 }, (_, i) => task(i));
  const context = {
    chrome: { storage: { local: {
      get: async () => ({ collectorHistory: storedHistory }),
      set: async ({ collectorHistory }) => { storedHistory = collectorHistory; }
    } } },
    mergePlatformNames, resolveGroupedTaskStatus, resolveHistoryPlatforms, retainTaskHistory,
    publicTask: (value) => value, collectorLog: () => {}
  };
  const queuedStart = source.indexOf("async function upsertQueuedQuestionGroupLocked(");
  const queuedEnd = source.indexOf("function enqueuePlatformTask(", queuedStart);
  const stateStart = source.indexOf("async function upsertHistoryLocked(");
  const stateEnd = source.indexOf("function publicTask(", stateStart);
  runInNewContext(source.slice(queuedStart, queuedEnd) + source.slice(stateStart, stateEnd), context);
  await context.upsertQueuedQuestionGroupLocked([
    { id: "new:doubao", parentId: "new", platform: "doubao", question: "新问题" }
  ], "排队中");
  assert.equal(storedHistory.length, 71);
  await context.upsertHistoryLocked({
    status: "running", task: { id: "task-69:doubao", parentId: "task-69", platform: "doubao" }
  });
  assert.equal(storedHistory.length, 71);
  assert.equal(storedHistory[0].status, "running");
  assert.equal(storedHistory.at(-1).id, "task-68");
});
