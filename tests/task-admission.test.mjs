import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import {
  resolveTaskGroupPlatforms, resolveHistoryPlatforms,
  resolveGroupedTaskStatus, retainTaskHistory
} from "../history-platforms.mjs";

const source = await readFile(new URL("../background.js", import.meta.url), "utf8");
const popup = await readFile(new URL("../popup.js", import.meta.url), "utf8");
const platforms = ["deepseek", "doubao", "yuanbao", "qianwen"];

function functions(text, ...names) {
  return names.map((name) => {
    const start = text.search(new RegExp(`(?:async )?function ${name}\\(`));
    assert.ok(start >= 0, `Missing ${name}`);
    return text.slice(start, text.indexOf("\n}", start) + 2);
  }).join("\n");
}

function collector(initialPending) {
  const groups = [];
  const context = {
    chrome: { action: { setBadgeText: async () => {} } },
    pendingTaskKeys: new Set(Array.from({ length: initialPending }, (_, i) => `old-${i}:deepseek`)),
    platformQueues: new Map(), startupRecovery: Promise.resolve(),
    collectorLog: () => {}, collectorRuntimeMetadata: () => ({}),
    resolveTaskGroupPlatforms, enqueueQuestionGroup: tasks => groups.push(tasks)
  };
  runInNewContext(functions(source, "handleMessage", "taskQueueKey"), context);
  return {
    groups,
    start(task) {
      let reply;
      context.handleMessage({ type: "START_TASK", task }, value => { reply = value; });
      return reply;
    }
  };
}

for (const backlog of [19, 20, 100]) {
  test(`all selected platforms are queued with ${backlog} pending DeepSeek tasks`, async () => {
    const runtime = collector(backlog);
    for (let i = 1; i <= 6; i++) {
      const reply = runtime.start({ id: `batch-${i}`, question: `问题 ${i}`, platform: platforms
      });
      assert.equal(reply.accepted, true);
      assert.deepEqual(Array.from(reply.platforms), platforms);
      assert.equal(reply.skippedPlatforms.length, 0);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtime.groups.length, 6);
    let entries = [];
    const historyContext = {
      chrome: { storage: { local: {
        get: async () => ({ collectorHistory: entries }),
        set: async value => { entries = value.collectorHistory; }
      } } },
      publicTask: value => value,
      resolveHistoryPlatforms, resolveGroupedTaskStatus, retainTaskHistory
    };
    runInNewContext(functions(source, "upsertQueuedQuestionGroupLocked"), historyContext);
    for (const [i, group] of runtime.groups.entries()) {
      assert.deepEqual(Array.from(group, task => task.platform), platforms);
      const deepseek = group.find(task => task.platform === "deepseek");
      await historyContext.upsertQueuedQuestionGroupLocked(group, "排队中");
    }
    assert.equal(entries.length, 6);
    assert.ok(entries.every(entry => platforms.every(platform => entry.children[platform].status === "queued")));
  });
}

test("DeepSeek-only tasks and batches larger than twenty enter the queue without duplicates", async () => {
  const runtime = collector(20);
  for (let i = 1; i <= 25; i++) {
    const task = { id: `batch-${i}`, question: `问题 ${i}`, platform: "deepseek", batchIndex: i, batchSize: 25 };
    const first = runtime.start(task);
    const duplicate = runtime.start(task);
    assert.equal(first.accepted, true);
    assert.equal(first.alreadyQueued, false);
    assert.equal(duplicate.alreadyQueued, true);
  }
  await new Promise(resolve => setImmediate(resolve));
  const tasks = runtime.groups.flat();
  assert.equal(tasks.length, 25);
  assert.equal(new Set(tasks.map(task => task.id)).size, 25);
  assert.ok(tasks.every(task => task.platform === "deepseek"));
});

test("popup submits every question and platform in a batch larger than twenty", async () => {
  const sent = [];
  const runtime = collector(20);
  const elements = Object.fromEntries(["submitTasks", "createError", "questionInput"].map(id => [id, {}]));
  const context = {
    getCreateQuestions: () => Array.from({ length: 25 }, (_, i) => `问题 ${i + 1}`),
    getSelectedCreatePlatforms: () => platforms,
    $: id => elements[id], CREATE_DRAFT_KEY: "draft",
    chrome: { runtime: { sendMessage: async message => {
      sent.push(message);
      return runtime.start(message.task);
    } }, storage: { local: { remove: async () => {} } } },
    showList: () => {}, updateCreateSummary: () => {}
  };
  runInNewContext(functions(popup, "submitCreatedTasks"), context);
  await context.submitCreatedTasks();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.createError.hidden, true);
  assert.equal(sent.length, 25);
  assert.equal(runtime.groups.flat().length, 100);
  assert.ok(runtime.groups.every(group => group.some(task => task.platform === "deepseek")));
});

test("invalid requests still fail explicitly before creating tasks", async () => {
  const runtime = collector(100);
  assert.equal(runtime.start({ id: "bad-platform", question: "问题", platform: ["deepseek", "unknown"] }).accepted, false);
  assert.equal(runtime.start({ id: "blank", question: " ", platform: platforms }).accepted, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.groups.length, 0);
});

test("execution waits for the hourly sending window after admission", async () => {
  const states = [];
  const waits = [];
  const now = Date.now();
  let checks = 0;
  const context = {
    PLATFORM_SAFETY_KEY: "safety", DEEPSEEK_DAILY_WINDOW_MS: 86400000,
    DEEPSEEK_RATE_WINDOW_MS: 3600000, DEEPSEEK_MAX_SENDS_PER_HOUR: 20,
    DEEPSEEK_SLOWDOWN_AFTER_DAILY_SENDS: 30,
    DEEPSEEK_MIN_SEND_INTERVAL_MS: 120000, DEEPSEEK_MAX_SEND_INTERVAL_MS: 240000,
    getDeepSeekDailyLimit: async () => 40,
    mutatePlatformSafety: async mutator => mutator({ deepseek: {
      attempts: checks++ === 0 ? Array(20).fill(now) : []
    } }),
    collectorLog: () => {}, setState: async (...args) => states.push(args),
    sleep: async ms => waits.push(ms)
  };
  runInNewContext(functions(source, "waitForDeepSeekSendWindow"), context);
  const task = { id: "hourly", platform: "deepseek" };
  await context.waitForDeepSeekSendWindow(task);
  assert.equal(checks, 2);
  assert.equal(waits.length, 1);
  assert.ok(waits[0] > 0);
  assert.equal(states[0][0], "queued");
  assert.equal(states[0][2], task);
});

test("a sending limit failure is recorded for the admitted task", async () => {
  const failed = [];
  const task = { id: "daily-limited", platform: "deepseek" };
  const context = {
    DEEPSEEK_DAILY_WINDOW_MS: 86400000, DEEPSEEK_RATE_WINDOW_MS: 3600000,
    DEEPSEEK_MAX_SENDS_PER_HOUR: 20, DEEPSEEK_SLOWDOWN_AFTER_DAILY_SENDS: 30,
    getDeepSeekDailyLimit: async () => 1,
    mutatePlatformSafety: async mutator => mutator({ deepseek: {
      attempts: [Date.now() - 7200000]
    } }),
    platformQueues: new Map(), pendingTaskKeys: new Set(["daily-limited:deepseek"]),
    activeRuns: new Map(), collectorLog: () => {},
    finishFailed: async (task, error) => failed.push({ task, error })
  };
  runInNewContext(functions(source, "waitForDeepSeekSendWindow", "enqueuePlatformTask", "taskQueueKey"), context);
  context.runTask = task => context.waitForDeepSeekSendWindow(task);
  await context.enqueuePlatformTask(task, { persistQueuedState: false });
  assert.equal(failed.length, 1);
  assert.equal(failed[0].task, task);
  assert.match(failed[0].error.message, /24小时最多1条/);
  assert.equal(context.pendingTaskKeys.size, 0);
});
