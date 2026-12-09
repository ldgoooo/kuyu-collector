import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url)));
const background = await readFile(new URL("../background.js", import.meta.url), "utf8");

test("only the extension's own pages can submit runtime commands", () => {
  const start = background.indexOf("function isCollectorUiSender(");
  const end = background.indexOf("\n}", start) + 2;
  const extensionId = "a".repeat(32);
  const origin = `chrome-extension://${extensionId}/`;
  const context = { chrome: { runtime: { id: extensionId, getURL: path => origin + path } } };
  runInNewContext(background.slice(start, end), context);
  assert.equal(context.isCollectorUiSender({ id: extensionId, url: origin + "popup.html" }), true);
  for (const sender of [undefined, {}, { id: extensionId },
    { id: extensionId, url: "https://www.doubao.com/chat/" },
    { id: "b".repeat(32), url: origin + "popup.html" },
    { id: extensionId, url: origin.slice(0, -1) + ".example.org/popup.html" }]) {
    assert.equal(context.isCollectorUiSender(sender), false);
  }
});

test("standalone manifest has no web bridge or external message interface", () => {
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  const domains = new Set(["doubao.com", "www.doubao.com", "yuanbao.tencent.com",
    "kimi.com", "www.kimi.com", "*.moonshot.cn", "chat.deepseek.com",
    "chat.baidu.com", "yiyan.baidu.com", "qianwen.com", "www.qianwen.com"]);
  for (const pattern of manifest.host_permissions) {
    assert.ok(pattern.startsWith("https://"));
    assert.ok(domains.has(pattern.slice(8, -2)), pattern);
  }
  assert.equal(manifest.host_permissions.length, domains.size);
});
