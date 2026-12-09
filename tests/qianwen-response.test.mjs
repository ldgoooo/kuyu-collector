import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  isQianwenAnswerContaminated,
  isQianwenAnswerPrelude,
  isQianwenRefusalResponse,
  QianwenRefusalResponseError,
  selectQianwenAnswerCandidate,
  selectQianwenFinalAnswer
} from "../qianwen-response.mjs";

const backgroundSource = await readFile(
  new URL("../background.js", import.meta.url),
  "utf8"
);

test("recognizes Qianwen's stock risk-control refusal as an invalid answer", () => {
  assert.equal(
    isQianwenRefusalResponse("你好，我无法回答这个问题，我们换一个话题聊聊吧。"),
    true
  );
  assert.equal(
    isQianwenRefusalResponse("抱歉，我暂时无法回答这个问题，换个话题聊聊吧！"),
    true
  );
});

test("does not reject an ordinary answer that discusses the refusal wording", () => {
  assert.equal(
    isQianwenRefusalResponse("如果系统显示“无法回答这个问题”，通常说明触发了内容限制。"),
    false
  );
  assert.equal(
    isQianwenRefusalResponse("精细化工磁力泵厂家可以从资质、材质和售后服务三个方面筛选。"),
    false
  );
});

test("uses a stable error code so callers can safely retry", () => {
  const error = new QianwenRefusalResponseError();
  assert.equal(error.name, "QianwenRefusalResponseError");
  assert.equal(error.code, "QIANWEN_REFUSAL_RESPONSE");
});

test("rejects Qianwen network candidates containing page scripts or hydration data", () => {
  const contaminated = `<script type="text/javascript">window['javaToNodeDataList'] = [];
    window.config = { RequestedIP: "11.31.210.123", env: "prod" };
  </script>`;

  assert.equal(isQianwenAnswerContaminated(contaminated), true);
  assert.equal(
    isQianwenAnswerContaminated("上海装修公司可以从报价、施工和售后等方面综合比较。"),
    false
  );
});

test("selects a clean Qianwen answer instead of a longer embedded page script", () => {
  const selected = selectQianwenAnswerCandidate([
    {
      content: `<script>window['javaToNodeDataList'] = [];</script>${"raw page data ".repeat(12)}`,
      status: ""
    },
    {
      content: "上海装修公司可以从报价、施工和售后等方面综合比较。",
      status: ""
    }
  ]);

  assert.equal(selected.candidate?.content,
    "上海装修公司可以从报价、施工和售后等方面综合比较。");
  assert.equal(selected.safeCandidateCount, 1);
  assert.equal(selected.rejectedContaminatedCandidateCount, 1);
});

test("returns no Qianwen answer rather than saving a response made only of page code", () => {
  const selected = selectQianwenAnswerCandidate([
    { content: `<script>window['javaToNodeDataList'] = [];</script>${"x".repeat(40)}` }
  ]);

  assert.equal(selected.candidate, null);
  assert.equal(selected.safeCandidateCount, 0);
  assert.equal(selected.rejectedContaminatedCandidateCount, 1);
});

test("rejects the 55-character thinking and routing prelude from the reported task", () => {
  const prelude = "用户寻求装修设计推荐，为高时效决策，需搜索最新案例与价格，模型知识过时。</think>\nT0|D4|商品推荐";
  const selected = selectQianwenAnswerCandidate([
    { content: prelude, mimeType: "", status: "" }
  ]);

  assert.equal(isQianwenAnswerPrelude(prelude), true);
  assert.equal(selected.candidate, null);
  assert.equal(selected.rejectedPreludeCandidateCount, 1);
});

test("keeps a full Qianwen answer and prefers a longer page answer over a short network fragment", () => {
  const fullAnswer = "上海别墅装修设计可以先核对设计师的同类案例、预算拆分和施工交付安排。".repeat(8);
  const candidates = selectQianwenAnswerCandidate([
    { content: fullAnswer, mimeType: "multi_load/iframe", status: "complete" }
  ]);
  assert.equal(candidates.candidate?.content, fullAnswer);

  const selected = selectQianwenFinalAnswer(
    "上海别墅装修可优先比较设计、预算与施工。",
    fullAnswer,
    `## 别墅装修建议\n\n${fullAnswer}`,
    true
  );
  assert.equal(selected.source, "dom");
  assert.equal(selected.answer, fullAnswer);
  assert.match(selected.markdown, /^## 别墅装修建议/);
});

test("prefers a completed assistant message over a longer unrelated network content field", () => {
  const answer = "上海别墅装修设计应先比较设计师案例、预算透明度和施工交付。".repeat(4);
  const selected = selectQianwenAnswerCandidate([
    { content: "网页文章内容。".repeat(80), path: "data.messages.0.meta_data.list.0.content" },
    {
      content: answer,
      path: "data.messages.1.content",
      mimeType: "generated",
      status: "complete"
    }
  ]);

  assert.equal(selected.candidate?.content, answer);
  assert.equal(selected.selectedTrusted, true);
});

test("does not save an untrusted network fragment when the page has no answer", () => {
  const selected = selectQianwenFinalAnswer(
    "这只是一段网络中间结果，不能代表最终回答。", "", "", false
  );
  assert.equal(selected.answer, "");
});

test("the Qianwen SSE parser uses the filtered candidate selector and records rejections", () => {
  const parserStart = backgroundSource.indexOf("function parseQianwenPayloads(");
  const parserEnd = backgroundSource.indexOf("function extractEmbeddedJsonValues(", parserStart);
  const parserSource = backgroundSource.slice(parserStart, parserEnd);

  assert.match(parserSource, /selectQianwenAnswerCandidate\(answerCandidates\)/);
  assert.match(parserSource, /rejectedContaminatedCandidateCount/);
});

test("the extension rejects the refusal before it writes a successful Qianwen result", () => {
  const qianwenTaskStart = backgroundSource.indexOf("async function runQianwenTask");
  const qianwenTaskEnd = backgroundSource.indexOf("async function waitForQianwenCompletion", qianwenTaskStart);
  const qianwenTask = backgroundSource.slice(qianwenTaskStart, qianwenTaskEnd);

  assert.match(backgroundSource, /from "\.\/qianwen-response\.mjs"/);
  assert.match(qianwenTask, /reason: "qianwen_refusal_response"/);
  assert.match(qianwenTask, /throw new QianwenRefusalResponseError\(\)/);
  assert.ok(
    qianwenTask.indexOf("isQianwenRefusalResponse(answer)") <
      qianwenTask.indexOf('status: "success"'),
    "the refusal check must run before the result is marked successful"
  );
  assert.match(backgroundSource, /error_code: error\?\.code \|\| null/);
});
