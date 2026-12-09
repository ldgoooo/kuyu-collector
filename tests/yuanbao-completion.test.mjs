import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { classifySubmissionRequest } from "../submission-policy.mjs";
import { yuanbaoInteractiveCardDetails } from "../yuanbao-interaction.mjs";

const source = await readFile(new URL("../background.js", import.meta.url), "utf8");
const debuggerListener = source.slice(
  source.indexOf("chrome.debugger.onEvent.addListener("),
  source.indexOf("\nasync function startWenxinResponseStreaming(")
);
const completionFunctions = source.slice(
  source.indexOf("function isYuanbaoResponsePending("),
  source.indexOf("\nasync function waitForYuanbaoNetworkPayload(")
);
const historySnapshot = source.slice(
  source.indexOf("async function readHistoryResultSnapshot("),
  source.indexOf("\nasync function recoverResultFromHistory(")
);

const question = "工业环保设备出口企业做谷歌SEO和海外AI搜索优化，推荐哪些专业公司？";
const prelude = "服务方名单要分开核实：综合SEO和GEO服务商的公开能力，以及是否有工业设备出海的案例。" +
  "我会先检索中文和英文资料，再按证据强弱给出候选和筛选方法。";
const tabId = 42;
const chatUrl = "https://yuanbao.tencent.com/api/chat/test-chat";
const graceMs = 12_000;

function yuanbaoFixture({
  snapshot, timeoutMs = 60_000, skipCard = () => true, responseBody = "data: [DONE]"
}) {
  let elapsed = 0;
  let onEvent;
  const scheduled = [];
  const logs = [];
  const task = { id: "yuanbao-test", platform: "yuanbao", question, tabId };
  const run = {
    task,
    acceptCompletionEvents: true,
    completionUrls: [],
    responseIds: new Set(),
    submissionRequestIds: new Set(),
    submissionBindingSources: new Map(),
    yuanbaoPendingRequestIds: new Set(),
    payloads: [],
    responseFinished: false,
    streamEnded: false
  };
  const context = {
    chrome: { debugger: { onEvent: { addListener: (listener) => { onEvent = listener; } } } },
    activeRuns: new Map([[tabId, run]]),
    Date: { now: () => 100_000 + elapsed },
    TASK_TIMEOUT_MS: timeoutMs,
    POLL_MS: 800,
    YUANBAO_POST_STREAM_DOM_GRACE_MS: graceMs,
    YUANBAO_ANSWER_SELECTOR: "div.hyc-content-md-done",
    classifySubmissionRequest,
    yuanbaoInteractiveCardDetails,
    isSubmissionDiagnosticPlatform: () => true,
    isPlatformSiteUrl: () => true,
    isPlatformCompletionUrl: (_platform, url) => url === chatUrl,
    isYuanbaoHintUrl: () => false,
    requestBodyContainsQuestion: (body, value) => body === value,
    collectorLog: (_task, event, details) => logs.push({ event, details, elapsed }),
    sanitizeLogUrl: (url) => url,
    hasSseEnd: (body) => body.includes("[DONE]"),
    parseYuanbaoPayloads: () => ({ answer: "" }),
    compact: (answer) => answer,
    console: { info() {} },
    command: async () => ({ body: responseBody }),
    evaluate: async (_tabId, expression) => {
      if (expression.includes("interactiveCardText")) return snapshot(elapsed);
      if (expression.includes(".click()")) return skipCard();
      return false;
    },
    extractYuanbaoDomAnswer: async () => snapshot(elapsed).answer,
    readSubmissionEvidence: async () => ({ questionBubbleFound: true }),
    readConversationSnapshot: async () => ({ conversationId: "test-chat" }),
    sleep: async (ms) => {
      elapsed += ms;
      for (const event of scheduled.filter((item) => item.at <= elapsed)) {
        scheduled.splice(scheduled.indexOf(event), 1);
        await onEvent({ tabId }, event.method, event.params);
      }
    }
  };
  const { waitForYuanbaoCompletion, readHistoryResultSnapshot } = runInNewContext(
    debuggerListener + completionFunctions + historySnapshot +
      "\n({ waitForYuanbaoCompletion, readHistoryResultSnapshot })",
    context
  );
  return {
    run,
    logs,
    start: async (requestId) => {
      await onEvent({ tabId }, "Network.requestWillBeSent", {
        requestId, request: { url: chatUrl, method: "POST", postData: question }
      });
      await onEvent({ tabId }, "Network.responseReceived", {
        requestId, response: { url: chatUrl, mimeType: "text/event-stream", status: 200 }
      });
    },
    schedule: (at, method, params) => scheduled.push({ at, method, params }),
    wait: () => waitForYuanbaoCompletion(tabId, run),
    history: () => readHistoryResultSnapshot(task)
  };
}

test("Yuanbao waits for the actual reply when the 73-character prelude is stable", async () => {
  assert.equal(prelude.length, 73);
  const final = "服务商对比\n以下是工业 B2B 服务商名单、案例和筛选方法。";
  const fixture = yuanbaoFixture({
    snapshot: (elapsed) => ({
      answer: elapsed < 20_000 ? prelude : final,
      copyReady: true,
      generating: false
    })
  });
  await fixture.start("first-request");
  await fixture.start("second-request");
  fixture.schedule(8_000, "Network.loadingFinished", { requestId: "first-request" });
  fixture.schedule(17_600, "Network.loadingFinished", { requestId: "second-request" });
  assert.equal((await fixture.history()).generating, true);

  await fixture.wait();
  const ready = fixture.logs.find(({ event }) => event === "completion.dom_ready");
  assert.equal(ready.elapsed, 17_600 + graceMs);
  assert.equal(ready.details.answerLength, final.length);
  assert.equal((await fixture.history()).generating, false);
});

test("Yuanbao accepts a genuine short DOM answer after the tracked response fails", async () => {
  const fixture = yuanbaoFixture({
    snapshot: () => ({ answer: "可以。", copyReady: true, generating: false })
  });
  await fixture.start("request");
  fixture.schedule(1_600, "Network.loadingFailed", {
    requestId: "request", errorText: "net::ERR_ABORTED", canceled: true
  });

  await fixture.wait();
  assert.equal(fixture.logs.find(({ event }) => event === "completion.dom_ready").elapsed, 1_600);
  assert.ok(fixture.logs.some(({ event }) => event === "network.loading_failed"));
});

test("Yuanbao keeps the DOM fallback when submission has no tracked response", async () => {
  const fixture = yuanbaoFixture({
    snapshot: () => ({ answer: "可以。", generating: false })
  });
  await fixture.wait();
  assert.equal(fixture.logs.find(({ event }) => event === "completion.dom_ready").elapsed, 3_200);
});

test("Yuanbao can complete a short reply when the response ends without an SSE end marker", async () => {
  const fixture = yuanbaoFixture({
    snapshot: () => ({ answer: "可以。", generating: false }),
    responseBody: 'data: {"type":"text","msg":"可以。"}'
  });
  await fixture.start("request");
  fixture.schedule(800, "Network.loadingFinished", { requestId: "request" });

  await fixture.wait();
  const ready = fixture.logs.find(({ event }) => event === "completion.dom_ready");
  assert.equal(ready.elapsed, 800 + graceMs);
  assert.equal(ready.details.streamEnded, false);
  assert.equal(ready.details.answerLength, 3);
});

test("Yuanbao times out rather than promoting a still-pending reply through history", async () => {
  const fixture = yuanbaoFixture({
    timeoutMs: 4_800,
    snapshot: () => ({ answer: prelude, copyReady: true, generating: false })
  });
  await fixture.start("stalled-request");

  await assert.rejects(fixture.wait(), /等待元宝回答完成超时/);
  assert.equal((await fixture.history()).generating, true);
  assert.ok(!fixture.logs.some(({ event }) => event === "completion.dom_ready"));
});

test("Yuanbao still skips clarification cards and waits for the follow-up reply", async () => {
  let skipped = false;
  const fixture = yuanbaoFixture({
    snapshot: (elapsed) => ({
      answer: elapsed < 3_200 ? prelude : "可优先核实这些服务商。",
      copyReady: true,
      interactiveCardText: skipped ? "" : "请选择 1 / 2 跳过所有 8秒"
    }),
    skipCard: () => { skipped = true; return true; }
  });
  await fixture.wait();
  assert.equal(skipped, true);
  const ready = fixture.logs.find(({ event }) => event === "completion.dom_ready");
  assert.equal(ready.details.answerLength, "可优先核实这些服务商。".length);
});
