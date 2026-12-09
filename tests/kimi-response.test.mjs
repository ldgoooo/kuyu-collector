import test from "node:test";
import assert from "node:assert/strict";

import { parseKimiResponsePayloads } from "../kimi-response.mjs";

test("Kimi Connect JSON extracts Markdown from message blocks", () => {
  const answer = [
    "## 系统型厂家",
    "",
    "| 厂家 | 特点 |",
    "| --- | --- |",
    "| 高捷 | MVR 蒸发结晶 |"
  ].join("\n");
  const payload = "\u0000\u0000\u0000\u0001" + JSON.stringify({
    message: {
      role: "assistant",
      status: "MESSAGE_STATUS_COMPLETED",
      blocks: [{ text: { content: answer } }]
    },
    references: [{
      url: "https://example.com/mvr",
      title: "MVR 厂家资料"
    }]
  });

  const parsed = parseKimiResponsePayloads([payload]);
  assert.equal(parsed.answer, answer);
  assert.equal(parsed.diagnostics.selectedSource, "assistant_blocks");
  assert.equal(parsed.diagnostics.selectedAnswerLength, answer.length);
  assert.deepEqual(parsed.references, [{
    url: "https://example.com/mvr",
    title: "MVR 厂家资料"
  }]);
});

test("Kimi explicit Markdown remains the highest-priority answer", () => {
  const parsed = parseKimiResponsePayloads([JSON.stringify({
    message_markdown: "## 完整回答\n\n- 第一项\n- 第二项",
    message_text: "完整回答 第一项 第二项",
    blocks: [{ text: { content: "较长但不是最终格式的普通正文".repeat(4) } }]
  })]);

  assert.equal(parsed.answer, "## 完整回答\n\n- 第一项\n- 第二项");
  assert.equal(parsed.diagnostics.selectedSource, "explicit_markdown");
});

