import test from "node:test";
import assert from "node:assert/strict";

import { yuanbaoInteractiveCardDetails } from "../yuanbao-interaction.mjs";

test("recognizes Yuanbao's timed skip-all clarification card", () => {
  assert.deepEqual(
    yuanbaoInteractiveCardDetails("这套设备主要是处理什么类型的污水？ 1/4 跳过所有 (52s) 1 农村生活污水"),
    { step: "1/4", skipLabel: "跳过所有 (52s)", text: "这套设备主要是处理什么类型的污水？ 1/4 跳过所有 (52s) 1 农村生活污水" }
  );
});

test("does not match ordinary text containing similar words", () => {
  assert.equal(yuanbaoInteractiveCardDetails("共有 1/4 的项目，建议跳过所有不可靠来源。"), null);
});
