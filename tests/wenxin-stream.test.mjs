import test from "node:test";
import assert from "node:assert/strict";

import {
  hasWenxinStreamEnd,
  parseWenxinStreamPayloads,
  selectWenxinAnswer
} from "../wenxin-stream.mjs";

function event(data) {
  return `event:message\ndata:${JSON.stringify(data)}\n\n`;
}

test("Wenxin recognizes generate-complete and endTurn", () => {
  const body = event({
    status: 0,
    data: {
      message: {
        metaData: { state: "generate-complete", endTurn: true }
      }
    },
    seq_id: 300
  });

  assert.equal(hasWenxinStreamEnd(body), true);
  assert.equal(parseWenxinStreamPayloads([body]).completionSeen, true);
});

test("Wenxin recognizes an end frame after streamed chunks are accumulated", () => {
  const body = event({
    seq_id: 1,
    data: {
      message: {
        content: { generator: { data: { value: "完整的文心回答正文，长度足够用于可靠结果。" } } }
      }
    }
  }) + event({
    seq_id: 300,
    data: { message: { metaData: { state: "generate-complete", endTurn: true } } }
  });
  const splitAt = Math.floor(body.length / 2);
  const firstChunk = body.slice(0, splitAt);
  const accumulatedBody = firstChunk + body.slice(splitAt);

  assert.equal(hasWenxinStreamEnd(firstChunk), false);
  assert.equal(hasWenxinStreamEnd(accumulatedBody), true);
  assert.equal(parseWenxinStreamPayloads([accumulatedBody]).reliableAnswer, true);
});

test("Wenxin rebuilds ordered answer from delta and cumulative SSE frames", () => {
  const body = [
    event({
      seq_id: 1,
      data: { message: { content: "一、远度科技\n" } }
    }),
    event({
      seq_id: 2,
      data: { message: { content: "一、远度科技\n核心产品：灵隼ZT-25V。\n" } }
    }),
    event({
      seq_id: 3,
      data: { message: { content: "二、蜂巢航宇\n核心产品：SU-50Pro。" } }
    }),
    event({
      seq_id: 300,
      data: {
        message: {
          metaData: { state: "generate-complete", endTurn: true }
        }
      }
    })
  ].join("");

  const parsed = parseWenxinStreamPayloads([body]);
  assert.equal(
    parsed.answer,
    "一、远度科技\n核心产品：灵隼ZT-25V。\n二、蜂巢航宇\n核心产品：SU-50Pro。"
  );
  assert.equal(parsed.reliableAnswer, true);
  assert.equal(parsed.diagnostics.textFrameCount, 3);
  assert.equal(parsed.diagnostics.lastSequence, 300);
});

test("Wenxin does not treat one short fragment as a reliable complete answer", () => {
  const body = event({
    seq_id: 1,
    data: { message: { content: "这里只捕获到一小段不完整的正文内容。" } }
  }) + event({
    seq_id: 2,
    data: { message: { metaData: { state: "generate-complete", endTurn: true } } }
  });

  const parsed = parseWenxinStreamPayloads([body]);
  assert.equal(parsed.completionSeen, true);
  assert.equal(parsed.reliableAnswer, false);
});

test("Wenxin prefers the generator markdown path over longer search-result content", () => {
  const body = event({
    seq_id: 1,
    data: {
      message: {
        content: {
          generator: { data: { value: "## 推荐楼盘\n\n- 楼盘 A\n- 楼盘 B" } },
          searchResults: {
            content: "很长的搜索结果标题".repeat(30)
          }
        }
      }
    }
  }) + event({
    seq_id: 2,
    data: { message: { metaData: { state: "generate-complete", endTurn: true } } }
  });

  const parsed = parseWenxinStreamPayloads([body]);
  assert.equal(parsed.answer, "## 推荐楼盘\n\n- 楼盘 A\n- 楼盘 B");
  assert.equal(parsed.reliableAnswer, true);
  assert.equal(parsed.diagnostics.structuredTextFrameCount, 1);
});

test("Wenxin excludes reference component generator frames from the answer", () => {
  const referenceText = "山东浓缩蒸发器供应从选型到应用全解析".repeat(20);
  const answer = "结合你的需求，推荐青岛康景辉、江苏高捷等五家设备厂家。";
  const body = event({
    seq_id: 1,
    data: {
      message: {
        metaData: { component_name: "thinkingSteps-reference-list" },
        content: { generator: { data: { value: referenceText } } }
      }
    }
  }) + event({
    seq_id: 2,
    data: {
      message: {
        metaData: { component_name: "markdown" },
        content: { generator: { data: { value: answer } } }
      }
    }
  }) + event({
    seq_id: 300,
    data: { message: { metaData: { state: "generate-complete", endTurn: true } } }
  });

  const parsed = parseWenxinStreamPayloads([body]);
  assert.equal(parsed.answer, answer);
  assert.equal(parsed.reliableAnswer, true);
  assert.equal(parsed.diagnostics.rejectedFrameCount, 1);
});

test("Wenxin uses the rendered DOM when a reliable network answer is contaminated", () => {
  const dom = "结合你的需求，以下是适配医药废水蒸发浓缩处理的高适配性设备厂家推荐：青岛康景辉、江苏高捷。";
  const network = "山东浓缩蒸发器供应从选型到应用全解析".repeat(40);

  assert.deepEqual(selectWenxinAnswer(network, dom, true), {
    answer: dom,
    source: "dom",
    reason: "network_dom_mismatch"
  });
});

test("Wenxin keeps network markdown when it agrees with the rendered DOM", () => {
  const network = "## 推荐厂家\n\n结合你的需求，推荐青岛康景辉和江苏高捷，两家均可处理高盐高 COD 医药废水。";
  const dom = "推荐厂家\n结合你的需求，推荐青岛康景辉和江苏高捷，两家均可处理高盐高 COD 医药废水。";

  assert.deepEqual(selectWenxinAnswer(network, dom, true), {
    answer: network,
    source: "network",
    reason: "network_dom_agree"
  });
});

test("Wenxin keeps a longer network answer when DOM is only a prefix", () => {
  const dom = "结合你的需求，推荐青岛康景辉和江苏高捷，适合高盐废水和浓缩减量项目。";
  const network = `${dom}\n\n三、其他厂家：江苏高捷、上海神农和更多完整方案。`;

  assert.deepEqual(selectWenxinAnswer(network, dom, true), {
    answer: network,
    source: "network",
    reason: "network_more_complete_than_dom"
  });
});
