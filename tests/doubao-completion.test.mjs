import test from "node:test";
import assert from "node:assert/strict";
import {
  hasDoubaoResponseEnd,
  isDoubaoCompletionReady,
  isDoubaoNetworkAnswerClearlyLonger
} from "../doubao-completion.mjs";

test("Doubao waits while an early heading is stable but the response is still streaming", () => {
  assert.equal(isDoubaoCompletionReady({
    streamEnded: false, responseFinished: false,
    networkAnswerLength: 0, domAnswerLength: 49, stableRounds: 20
  }), false);
});

test("Doubao accepts a completed stream and waits for stable DOM when the body is unavailable", () => {
  assert.equal(isDoubaoCompletionReady({
    streamEnded: true, responseFinished: false,
    networkAnswerLength: 400, domAnswerLength: 49, stableRounds: 0
  }), true);
  assert.equal(isDoubaoCompletionReady({
    streamEnded: false, responseFinished: true,
    networkAnswerLength: 0, domAnswerLength: 49, stableRounds: 2
  }), false);
  assert.equal(isDoubaoCompletionReady({
    streamEnded: false, responseFinished: true,
    networkAnswerLength: 0, domAnswerLength: 49, stableRounds: 3
  }), true);
});

test("Doubao end detection ignores intermediate JSON completion markers", () => {
  assert.equal(hasDoubaoResponseEnd('event: CHUNK_DELTA\ndata: {"done":true}\n\n'), false);
  assert.equal(hasDoubaoResponseEnd('event: SSE_REPLY_END\ndata: {}\n\n'), true);
  assert.equal(hasDoubaoResponseEnd('data: [DONE]\n\n'), true);
});

test("Doubao keeps the full network answer when DOM contains only the opening heading", () => {
  assert.equal(isDoubaoNetworkAnswerClearlyLonger("完整正文".repeat(100), "只有标题"), true);
  assert.equal(isDoubaoNetworkAnswerClearlyLonger("简短完整回答", "页面已有较长的正文内容"), false);
});
