import test from "node:test";
import assert from "node:assert/strict";
import { researchStats, parseQuestionLines, safeSourceUrl, collectionMarkdown } from "../workspace-ui.mjs";
import { getHistoryPage } from "../history-list.mjs";

const item = { id: "research", question: "如何核验来源？", status: "running", platforms: ["doubao", "kimi", "deepseek", "qianwen"], children: {
  doubao: { status: "success", result: { result: { message: "完整回答", references: [{ title: "来源", url: "https://example.com/" }] } } },
  kimi: { status: "success", result: { result: { messageMarkdown: "**回答**", references: [{ title: "重复来源", url: "https://example.com/" }, { url: "javascript:alert(1)" }] } } },
  deepseek: { status: "running" }
} };

test("workspace counts actual answers, deduplicates valid sources and includes missing tasks", () => {
  assert.deepEqual(researchStats([item]), { questions: 1, answers: 2, references: 1, active: 1, attention: 1 });
  assert.deepEqual(researchStats([]), { questions: 0, answers: 0, references: 0, active: 0, attention: 0 });
});

test("question imports trim BOM and whitespace, deduplicate and preserve order", () => {
  assert.deepEqual(parseQuestionLines("\uFEFF 第一个问题 \r\n\n第二个问题\n第一个问题 \n"), ["第一个问题", "第二个问题"]);
  assert.deepEqual(parseQuestionLines(" \n"), []);
});

test("source links accept HTTP(S) and reject script, local-file and malformed URLs", () => {
  for (const value of ["javascript:alert(1)", "data:text/html,test", "file:///etc/passwd", "broken", "//example.com"]) assert.equal(safeSourceUrl(value), "");
  assert.equal(safeSourceUrl("https://example.com/a?query=1"), "https://example.com/a?query=1");
});

test("Markdown export contains only selected platforms and safe references", () => {
  const output = collectionMarkdown(item, ["kimi"]);
  assert.match(output, /## Kimi/);
  assert.match(output, /\*\*回答\*\*/);
  assert.match(output, /https:\/\/example.com\//);
  assert.doesNotMatch(output, /豆包|完整回答|javascript:/);
});

test("attention filter includes failed, verification and missing platform tasks", () => {
  const waiting = { ...item, id: "waiting", children: { doubao: { status: "waiting_login" } } };
  const done = { ...item, id: "done", status: "success", platforms: ["doubao"], children: { doubao: item.children.doubao } };
  assert.equal(getHistoryPage([item, waiting, done], { status: "attention" }).total, 2);
  assert.equal(getHistoryPage([item], { status: "attention", platform: "qianwen" }).total, 1);
  assert.equal(getHistoryPage([item], { status: "attention", platform: "deepseek" }).total, 0);
});
