import test from "node:test";
import assert from "node:assert/strict";

import { normalizeYuanbaoContent } from "../yuanbao-content.mjs";

test("removes Yuanbao underline markers without removing Markdown or citations", () => {
  const answer = [
    "## 厂家推荐",
    "",
    "-[](@mark_underline=1) **上海神农**：项目经验丰富 " +
      "[](@mark_underline=2)[citation:2][](@mark_underline=3)",
    "[](@mark_underline=10)- **山东康景辉**：支持大型项目[citation:15]"
  ].join("\n");

  assert.equal(normalizeYuanbaoContent(answer), [
    "## 厂家推荐",
    "",
    "- **上海神农**：项目经验丰富 [citation:2]",
    "- **山东康景辉**：支持大型项目[citation:15]"
  ].join("\n"));
});

test("accepts whitespace and non-numeric Yuanbao marker identifiers", () => {
  assert.equal(
    normalizeYuanbaoContent("正文[](@mark_underline = start_2)[citation:1]"),
    "正文[citation:1]"
  );
});
