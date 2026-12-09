import test from "node:test";
import assert from "node:assert/strict";

import { domElementToMarkdown } from "../dom-markdown.mjs";

test("serializes DeepSeek citation anchors as portable citation tokens", () => {
  const citation = { textContent: "-8" };
  const anchor = {
    nodeType: 1,
    tagName: "A",
    hidden: false,
    className: "",
    getAttribute: () => null,
    querySelector: (selector) => selector === ".ds-markdown-cite" ? citation : null,
    childNodes: [],
  };

  assert.equal(domElementToMarkdown(anchor), "[citation:8]");
});
