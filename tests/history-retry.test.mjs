import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { buildHistoryRetryTask } from "../history-retry.mjs";
import {
  mergePlatformNames, resolveGroupedTaskStatus, resolveHistoryPlatforms,
  resolveTaskGroupPlatforms, retainTaskHistory
} from "../history-platforms.mjs";

const source = await readFile(new URL("../background.js", import.meta.url), "utf8");
const question = "请介绍浏览器扩展的常见用途。";
const platforms = ["doubao", "yuanbao", "deepseek", "qianwen"];

function fixture() {
  return {
    id: "sample-question", question, platforms,
    status: "queued", children: {
      doubao: { status: "success", result: { result: { message: "豆包完整回答" } }, task: {
        id: "sample-question:doubao", platform: "doubao",

      } },
      yuanbao: { status: "success", result: { result: { message: "元宝完整回答" } } }
    }
  };
}

function backgroundFunctions(...names) {
  return names.map((name) => {
    const pattern = new RegExp(`(?:async )?function ${name}\\(`);
    const start = source.search(pattern);
    assert.ok(start >= 0, `Missing ${name}`);
    return source.slice(start, source.indexOf("\n}", start) + 2);
  }).join("\n");
}

test("repair retries missing platforms and preserves successful siblings", () => {
  const entry = fixture();
  const before = structuredClone(entry);
  const task = buildHistoryRetryTask(entry, ["deepseek", "qianwen"]);
  assert.deepEqual(task.platform, ["deepseek", "qianwen"]);
  assert.deepEqual(task.groupPlatforms, platforms);
  assert.equal(task.parentId, entry.id);
  assert.deepEqual(entry, before);
});

test("single-platform repair keeps original identity", () => {
  const entry = fixture();
  const missing = buildHistoryRetryTask(entry, ["deepseek"]);
  assert.equal(missing.id, `${entry.id}:deepseek`);
  assert.equal(missing.platform, "deepseek");
  const retry = buildHistoryRetryTask(entry, ["doubao"]);
  assert.equal(retry.id, entry.children.doubao.task.id);
});

test("retrying empty platform selection is rejected", () => {
  assert.throws(() => buildHistoryRetryTask(fixture(), []), /请选择/);
});

test("repair admission queues both missing platforms once and preserves platform identity", async () => {
  const groups = [];
  const context = {
    chrome: { action: { setBadgeText: async () => {} } },
    pendingTaskKeys: new Set(),
    platformQueues: new Map(), startupRecovery: Promise.resolve(),
    collectorLog: () => {}, collectorRuntimeMetadata: () => ({}),
    resolveTaskGroupPlatforms, enqueueQuestionGroup: (tasks) => groups.push(tasks)
  };
  runInNewContext(backgroundFunctions("handleMessage", "taskQueueKey"), context);
  const task = buildHistoryRetryTask(fixture(), ["deepseek", "qianwen"]);
  const replies = [];
  context.handleMessage({ type: "START_TASK", task }, (reply) => replies.push(reply));
  context.handleMessage({ type: "START_TASK", task }, (reply) => replies.push(reply));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(replies[0].accepted, true);
  assert.equal(replies[1].alreadyQueued, true);
  assert.equal(groups[0].length, 2);
  assert.equal(groups[1].length, 0);
});

test("history progresses from missing tasks through real queue to full completion without erasing results", async () => {
  let entries = [fixture()];
  const savedDoubao = structuredClone(entries[0].children.doubao);
  const context = {
    chrome: { storage: { local: {
      get: async () => ({ collectorHistory: entries }),
      set: async (value) => { entries = value.collectorHistory; }
    } } },
    mergePlatformNames, resolveGroupedTaskStatus, resolveHistoryPlatforms, retainTaskHistory,
    publicTask: (value) => value, collectorLog: () => {}
  };
  runInNewContext(backgroundFunctions("upsertQueuedQuestionGroupLocked", "upsertHistoryLocked"), context);
  const task = buildHistoryRetryTask(entries[0], ["deepseek", "qianwen"]);
  const tasks = ["deepseek", "qianwen"].map((platform) => ({ ...task, platform, id: `${task.parentId}:${platform}` }));
  await context.upsertQueuedQuestionGroupLocked(tasks, "已进入采集队列");
  assert.equal(entries[0].status, "queued");
  assert.equal(entries[0].children.deepseek.status, "queued");
  assert.deepEqual(entries[0].children.doubao, savedDoubao);
  for (const task of tasks) {
    await context.upsertHistoryLocked({ status: "success", task, result: { result: { message: "补采回答" } } });
  }
  assert.equal(entries[0].status, "success");
  assert.equal(entries[0].message, "4/4 个平台已完成");
  assert.deepEqual(entries[0].children.doubao, savedDoubao);
});

test("restart corrects phantom queues but keeps interrupted real tasks as retryable failures", async () => {
  const missing = fixture();
  const interrupted = { ...fixture(), id: "interrupted", children: { doubao: { status: "queued" } } };
  let stored = { collectorHistory: [missing, interrupted] };
  const context = {
    chrome: { storage: { local: {
      get: async () => stored,
      set: async (value) => { stored = { ...stored, ...value }; }
    } } }, resolveHistoryPlatforms, resolveGroupedTaskStatus
  };
  runInNewContext(backgroundFunctions("recoverInterruptedTasks", "recoverInterruptedVerification"), context);
  await context.recoverInterruptedTasks();
  assert.equal(stored.collectorHistory[0].status, "idle");
  assert.equal(stored.collectorHistory[1].children.doubao.status, "failed");

});
