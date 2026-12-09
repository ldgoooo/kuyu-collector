import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import {
  getDoubaoVerificationSignal,
  hasDoubaoStreamError,
  isDoubaoCompletionReady
} from "../doubao-completion.mjs";

const sse = (event, value) => `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
const challenge = JSON.stringify({ code: 403, message: "请完成安全验证 captcha_required" });
const source = await readFile(new URL("../background.js", import.meta.url), "utf8");

test("answer text, echoed questions and source metadata cannot trigger a captcha", () => {
  for (const body of [
    sse("CHUNK_DELTA", { text: "验证码、安全验证与 verification 的常见问题" }),
    sse("SSE_REPLY_END", { code: 0, message: "success", verify_data: "metadata" }),
    JSON.stringify({ code: 0, message: "captcha 验证已完成", data: { need_verify: false } }),
    sse("CHUNK_DELTA", { text_block: { text: "captcha" }, references: [{ title: "人机验证", url: "https://example.com/verification" }] }),
    "captcha metadata in an unparsed response"
  ]) assert.equal(getDoubaoVerificationSignal([body]), null);
});

test("structured verification errors are detected with or without a visible dialog", () => {
  for (const body of [
    challenge,
    sse("SSE_REPLY_ERROR", { message: "请完成验证" }),
    sse("SSE_REPLY", { header: { code: 403, message: "安全验证" } }),
    JSON.stringify({ data: { captcha_required: true } }),
    JSON.stringify({ error: { message: "captcha required" } })
  ]) assert.ok(getDoubaoVerificationSignal([body]));
  assert.equal(getDoubaoVerificationSignal([JSON.stringify({ code: 500, message: "服务繁忙" })]), null);
});

test("a later answer supersedes an old challenge, while later challenges still block", () => {
  const answer = sse("CHUNK_DELTA", { text: "本次问题的正常回答" });
  assert.equal(getDoubaoVerificationSignal([challenge, answer]), null);
  assert.ok(getDoubaoVerificationSignal([answer, challenge]));
  assert.ok(getDoubaoVerificationSignal([challenge, sse("SSE_REPLY_END", {})]));
  assert.equal(getDoubaoVerificationSignal([sse("SSE_REPLY_ERROR", { message: "captcha" }) + answer]), null);
});

function section(start, end) {
  return source.slice(source.indexOf(start), source.indexOf(end));
}

const verificationSource = section("function doubaoVerificationRetry", "async function waitForCompletion");
function verificationHarness(readUi, overrides = {}) {
  const events = [];
  const states = [];
  let now = 0;
  const context = {
    getDoubaoVerificationSignal,
    hasDoubaoStreamError,
    readUi,
    Date: { now: () => now },
    sleep: async (ms) => { now += ms; },
    POLL_MS: 800,
    DOUBAO_VERIFICATION_OVERLAY_GRACE_MS: 2_500,
    collectorLog: (_task, event, details) => { events.push({ event, details }); },
    setState: async (status, message, task, details) => {
      states.push({ status, message, task, details });
    },
    activateTabById: async () => {},
    notifyUserAttention: async () => {},
    ...overrides
  };
  const check = runInNewContext(
    verificationSource + "\nreadDoubaoVerificationState = readUi; checkDoubaoVerification",
    context
  );
  return { check, events, states, context };
}

const ready = { required: false, ready: true };
const visible = { required: true, reason: "captcha_container" };
const taskRun = (payloads = []) => ({ tabId: 1, task: { platform: "doubao" }, payloads });

test("the logged no-dialog scenario does not pause on a keyword in normal content", async () => {
  const { check, events } = verificationHarness(async () => ready);
  await check(taskRun([sse("CHUNK_DELTA", { text: "verification" })]), "waiting_for_answer");
  assert.equal(events.length, 0);
});

test("a real rejected request explains retry after verification instead of claiming logout", async () => {
  const { check, events, states } = verificationHarness(async () => ready);
  await assert.rejects(check(taskRun([challenge]), "waiting_for_answer"), (error) => {
    assert.equal(error.code, "WAITING_LOGIN");
    assert.match(error.message, /已完成验证后重试/);
    return true;
  });
  assert.equal(events.find(({ event }) => event === "doubao.verification_request_rejected")
    .details.payloadSignal.code, "403");
  assert.equal(states.length, 0, "there is no visible dialog to wait on");
});

test("verification suspends answer handling until the page is clear and stable again", async () => {
  const observations = [visible, ready, null, visible, ready, ready];
  const { check, states, events } = verificationHarness(async () => observations.shift());
  assert.equal(await check(taskRun([sse("CHUNK_DELTA", { text: "回答" })]), "waiting_for_answer"), 4_000);
  assert.equal(observations.length, 0);
  assert.deepEqual(states.map(({ status }) => status), ["waiting_login", "running"]);
  assert.equal(states[0].details.verificationPending, true);
  assert.deepEqual(events.map(({ event }) => event), [
    "doubao.verification_required", "doubao.verification_cleared"
  ]);
});

test("a late dialog after STREAM_ERROR is waited on, and its incomplete reply needs a retry", async () => {
  const observations = [ready, ready, visible, ready, ready];
  const { check, states } = verificationHarness(async () => observations.shift());
  await assert.rejects(
    check(taskRun([sse("CHUNK_DELTA", { text: "不完整" }) + sse("STREAM_ERROR", {})]), "waiting_for_answer"),
    { code: "WAITING_LOGIN", message: /回答已中断/ }
  );
  assert.deepEqual(states.map(({ status }) => status), ["waiting_login", "running"]);
});

test("a plain stream error remains a transport error when no dialog appears", async () => {
  const { check, states } = verificationHarness(async () => ready);
  await assert.rejects(check(taskRun([sse("STREAM_ERROR", {})]), "waiting_for_answer"), {
    code: "DOUBAO_STREAM_ERROR"
  });
  assert.equal(states.length, 0);
});

test("closing the verification tab ends the wait and leaves the task retryable", async () => {
  let reads = 0;
  const { check, states } = verificationHarness(async () => {
    if (!reads++) return visible;
    throw new Error("No tab with id");
  });
  await assert.rejects(check(taskRun(), "waiting_for_answer"), {
    code: "WAITING_LOGIN", message: /页面已关闭或断开/
  });
  assert.deepEqual(states.map(({ status }) => status), ["waiting_login"]);
});

const submissionSource = section("async function submitDoubaoTask", "async function runYuanbaoTask");
const schedulingSource = section("function enqueuePlatformTask", "chrome.debugger.onEvent.addListener");
const serialSource = section("async function withSubmissionQueue", "function sanitizeLogUrl");
const receiptSource = section("async function waitForPlatformRequest", "function readSubmissionEvidence");

for (const phase of ["before sending", "during submit confirmation", "while waiting for the answer"]) {
  test("the Doubao queue parks " + phase, async () => {
    let open = phase === "before sending";
    let unblock;
    let reachedWait;
    const blocked = new Promise((resolve) => { unblock = resolve; });
    const waiting = new Promise((resolve) => { reachedWait = resolve; });
    const started = [];
    const sends = [];
    const failed = [];
    const runs = new Map();
    const { context, states } = verificationHarness(async () => open ? visible : ready, {
      platformQueues: new Map(),
      pendingTaskKeys: new Set(),
      activeRuns: runs,
      serialBrowserQueue: Promise.resolve(),
      serialBrowserWaiting: 0,
      withBrowserOperationSlot: (_task, work) => work(),
      finishFailed: (_task, error) => { failed.push(error); },
      isSubmissionDiagnosticPlatform: () => false,
      sanitizeLogUrl: (url) => url,
      confirmSubmissionReceipt: async () => {},
      reconcileSubmissionReceipt: async () => assert.fail("verification should not reconcile or resend"),
      activatePlatformTab: async () => {},
      ensureFreshDoubaoConversation: async () => {},
      ensureDoubaoChatMode: async () => {},
      waitForInput: async () => {},
      typeQuestion: async (tabId, question) => { runs.get(tabId).draft = question; },
      readInputState: async (tabId) => ({ focused: true, text: runs.get(tabId).draft }),
      compact: (value) => value.trim(),
      randomBetween: () => 1_000,
      withFocusedCollectorWindowForSubmission: (_tab, _task, work) => work(),
      ensurePlatformTabActiveForSubmission: async () => {},
      beginSubmission: (run) => { run.acceptCompletionEvents = true; },
      clickSend: async (tabId) => {
        sends.push(tabId);
        runs.get(tabId).completionSeen = true;
        if (tabId === 1 && phase === "during submit confirmation") open = true;
      }
    });
    const advanceTime = context.sleep;
    context.sleep = async (ms) => {
      if (ms === 800 && open) {
        reachedWait();
        await blocked;
      }
      await advanceTime(ms);
    };
    const fixture = runInNewContext(
      [verificationSource, submissionSource, schedulingSource, serialSource, receiptSource,
        "readDoubaoVerificationState = readUi; ({ enqueuePlatformTask, submitDoubaoTask, withSerialBrowserOperation, checkDoubaoVerification })"
      ].join("\n"),
      context
    );
    context.runTask = async (task) => {
      started.push(task.id);
      const run = { ...taskRun(), task, tabId: task.id, completionUrls: [] };
      runs.set(task.id, run);
      await fixture.submitDoubaoTask(task, async () => ({ tab: { id: task.id }, run }));
      if (task.id === 1 && phase === "while waiting for the answer") {
        open = true;
        await fixture.checkDoubaoVerification(run, "waiting_for_answer");
      }
    };
    const enqueue = (id) => fixture.enqueuePlatformTask({
      id, platform: "doubao", question: "问题 " + id
    }, { persistQueuedState: false });
    const first = enqueue(1);
    const second = enqueue(2);
    const third = enqueue(3);
    await waiting;
    assert.deepEqual(started, [1]);
    assert.deepEqual(sends, phase === "before sending" ? [] : [1]);
    assert.equal(states.at(-1).details.verificationPending, true);
    await fixture.withSerialBrowserOperation(null, "other_platform", async () => {});
    open = false;
    unblock();
    await Promise.all([first, second, third]);
    assert.deepEqual(failed, []);
    assert.deepEqual(sends, [1, 2, 3]);
  });
}

test("human verification time does not consume the answer timeout", async () => {
  let now = 0;
  let polls = 0;
  const run = taskRun();
  const waitForCompletion = runInNewContext(
    section("async function waitForCompletion", "async function extractDomAnswer") + "\nwaitForCompletion",
    {
      Date: { now: () => now },
      TASK_TIMEOUT_MS: 180_000,
      POLL_MS: 800,
      sleep: async (ms) => { now += ms; },
      checkDoubaoVerification: async () => {
        if (polls) return 0;
        now += 480_000;
        return 480_000;
      },
      evaluate: async () => {
        if (++polls === 2) {
          run.streamEnded = true;
          run.payloads.push("completed replay in the same request");
        }
        return { generating: polls < 2, answer: "" };
      },
      parseNetworkPayloads: (payloads) => ({ answer: payloads.at(-1) }),
      isDoubaoCompletionReady,
      collectorLog: () => {}
    }
  );
  await waitForCompletion(run.tabId, run);
  assert.equal(polls, 2);
});

const queueSource = source.slice(
  source.indexOf("async function withParallelResultQueue"),
  source.indexOf("async function completeSubmissionReceipt")
);
test("verification prompts cannot enter history-answer recovery; transport errors still can", async () => {
  for (const code of ["WAITING_LOGIN", "DOUBAO_STREAM_ERROR", "NETWORK_ERROR"]) {
    let recoveryCalls = 0;
    const runs = new Map();
    const queue = runInNewContext(`${queueSource}; withParallelResultQueue`, {
      parallelResultRuns: runs,
      activeRuns: new Map(),
      collectorLog: () => {},
      sanitizeLogUrl: (value) => value,
      reconcileSubmissionReceipt: async () => ({ reconciliation: "submitted" }),
      recoverResultFromHistory: async () => { recoveryCalls++; return { recovered: true }; },
      updateSubmissionReceipt: async () => {},
      logSubmissionReceiptError: () => {}
    });
    const error = Object.assign(new Error("test failure"), { code });
    const operation = queue({ id: "task", platform: "doubao", submissionReceipt: {} }, async () => { throw error; });
    if (code !== "NETWORK_ERROR") {
      await assert.rejects(operation, (received) => received === error);
      assert.equal(recoveryCalls, 0);
      assert.equal(runs.size, 0);
    } else {
      assert.equal((await operation).recovered, true);
      assert.equal(recoveryCalls, 1);
    }
  }
});
