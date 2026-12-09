import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { renderSafeMarkdown } from "../markdown-renderer.mjs";

test("renders AI headings, lists and GFM tables", () => {
  const html = renderSafeMarkdown([
    "## 综合评分最高",
    "",
    "| 品牌/产品 | 价格 | 产地 |",
    "| --- | --- | --- |",
    "| 大庄园 | 35元/斤 | 新西兰 |",
    "",
    "- 口感均衡",
    "- 性价比高"
  ].join("\n"));

  assert.match(html, /<h2>综合评分最高<\/h2>/);
  assert.match(html, /<table>[\s\S]*<th>品牌\/产品<\/th>/);
  assert.match(html, /<td>大庄园<\/td>/);
  assert.match(html, /<ul><li>口感均衡<\/li><li>性价比高<\/li><\/ul>/);
});

test("escapes raw HTML and rejects executable markdown links", () => {
  const html = renderSafeMarkdown(
    "<img src=x onerror=alert(1)> [危险](javascript:alert(1)) [来源](https://example.com/a)"
  );

  assert.doesNotMatch(html, /<img/);
  assert.doesNotMatch(html, /href="javascript:/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /href="https:\/\/example\.com\/a"/);
});

test("renders valid Yuanbao citation tokens as reference links", () => {
  const html = renderSafeMarkdown(
    "已用于多个项目[citation:2]，另见 [citation:9]。",
    { referenceCount: 3 }
  );

  assert.match(html, /<sup class="citation"><a href="#ref-2"[^>]*>\[2\]<\/a><\/sup>/);
  assert.match(html, /\[citation:9\]/);
});

test("popup displays messageMarkdown through the shared safe renderer", async () => {
  const source = await readFile(new URL("../popup.js", import.meta.url), "utf8");
  const html = await readFile(new URL("../popup.html", import.meta.url), "utf8");
  assert.match(source, /messageMarkdown \|\| plainAnswer/);
  assert.match(source, /renderSafeMarkdown\(answer, \{/);
  assert.match(source, /id="ref-\$\{index \+ 1\}"/);
  assert.match(source, /检索分词: excelSafeText\(searchQueries\.join\("\\n"\)\)/);
  assert.match(source, /回答: excelSafeText\(result\.messageMarkdown \|\| result\.message\)/);
  assert.match(html, /type="module" src="popup\.js"/);
});
