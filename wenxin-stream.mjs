const TEXT_KEYS = new Set([
  "content",
  "text",
  "message_markdown",
  "messageMarkdown",
  "message_content",
  "messageContent",
  "answer",
  "response",
  "output"
]);

const FRAME_DESCRIPTOR_KEYS = new Set([
  "type",
  "component",
  "component_name",
  "componentName",
  "mime_type",
  "mimeType",
  "role",
  "template",
  "renderer",
  "view_type",
  "viewType",
  "card_type",
  "cardType"
]);

const NON_ANSWER_FRAME = /(?:^|[-_\s])(?:thinking|reference|citation|search|source|sale|shop|card|tool)(?:$|[-_\s])/i;

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseSse(body) {
  return String(body || "").split(/\r?\n\r?\n+/).map((block) => {
    let event = "";
    const data = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    return [event, data.join("\n")];
  }).filter(([event, data]) => event || data);
}

function walk(value, visitor, path = []) {
  if (!value || typeof value !== "object") return;
  visitor(value, path);
  if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, visitor, [...path, String(index)]));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    walk(child, visitor, [...path, key]);
  }
}

function completionMarker(value) {
  let completed = false;
  walk(value, (node) => {
    const reason = String(node.finish_reason || node.finishReason || "").toLowerCase();
    const state = String(
      node.state || node.metaData?.state || node.metadata?.state || ""
    ).toLowerCase();
    if (reason === "stop" || reason === "finished" ||
        state === "generate-complete" ||
        node.endTurn === true || node.end_turn === true ||
        node.isFinished === true || node.is_finished === true ||
        node.done === true || node.is_finish === true || node.isFinish === true ||
        node.is_end === true || node.isEnd === true) {
      completed = true;
    }
  });
  return completed;
}

function normalizedFragment(value) {
  return String(value || "").replace(/\r\n?/g, "\n");
}

function mergeStreamingText(current, incoming) {
  const left = normalizedFragment(current);
  const right = normalizedFragment(incoming);
  if (!right) return left;
  if (!left || left === right) return right || left;
  // A frame can be either a delta or a cumulative snapshot. Only treat a
  // prefix/suffix relationship as duplication; an arbitrary substring may be
  // a legitimate repeated phrase in the answer.
  if (right.startsWith(left)) return right;
  if (left.endsWith(right)) return left;

  const maxOverlap = Math.min(left.length, right.length);
  for (let size = maxOverlap; size > 0; size -= 1) {
    if (left.slice(-size) === right.slice(0, size)) {
      return left + right.slice(size);
    }
  }
  return left + right;
}

function messageRoots(value) {
  const roots = [value?.data?.message, value?.message].filter(
    (candidate) => candidate && typeof candidate === "object"
  );
  return roots.length ? roots : [value];
}

function isNonAnswerFrame(value) {
  let rejected = false;
  walk(value, (node) => {
    if (rejected || Array.isArray(node)) return;
    for (const [key, raw] of Object.entries(node)) {
      if (!FRAME_DESCRIPTOR_KEYS.has(key) || typeof raw !== "string") continue;
      const descriptor = raw.replace(/([a-z])([A-Z])/g, "$1-$2");
      if (NON_ANSWER_FRAME.test(descriptor)) {
        rejected = true;
        return;
      }
    }
  });
  return rejected;
}

function extractFrameText(value) {
  // 文心的 conversation SSE 会复用 generator.data.value 下发思考步骤、
  // 引用列表和商品卡片。只有字段路径不足以证明它是最终回答，先按组件元数据排除。
  if (isNonAnswerFrame(value)) {
    return { text: "", structured: false, rejected: true };
  }
  const structured = [];
  for (const root of messageRoots(value)) {
    const generatorValue = root?.content?.generator?.data?.value;
    if (typeof generatorValue === "string" && generatorValue) {
      structured.push(normalizedFragment(generatorValue));
    }
    if (typeof root?.content === "string" && root.content) {
      structured.push(normalizedFragment(root.content));
    }
  }
  if (structured.length) {
    return {
      text: structured.reduce(mergeStreamingText, ""),
      structured: true,
      rejected: false
    };
  }

  const candidates = [];
  const seen = new Set();
  for (const root of messageRoots(value)) {
    walk(root, (node, path) => {
      for (const [key, raw] of Object.entries(node)) {
        if (typeof raw !== "string" || !TEXT_KEYS.has(key)) continue;
        const text = normalizedFragment(raw);
        if (!text || seen.has(text)) continue;
        seen.add(text);
        candidates.push({ text, depth: path.length, key });
      }
      if (String(node.type || "").toLowerCase() === "text" &&
          typeof node.msg === "string") {
        const text = normalizedFragment(node.msg);
        if (text && !seen.has(text)) {
          seen.add(text);
          candidates.push({ text, depth: path.length, key: "msg" });
        }
      }
    });
  }
  if (!candidates.length) return { text: "", structured: false, rejected: false };

  // 同一帧通常会在父子节点重复携带正文；优先直接消息字段，再取最长值。
  candidates.sort((left, right) =>
    left.depth - right.depth || right.text.length - left.text.length
  );
  const shallowestDepth = candidates[0].depth;
  const preferred = candidates.filter((candidate) => candidate.depth === shallowestDepth);
  return {
    text: preferred.reduce(
      (answer, candidate) => mergeStreamingText(answer, candidate.text),
      ""
    ),
    structured: false,
    rejected: false
  };
}

function comparableAnswerText(value) {
  return String(value || "")
    .replace(/\[([^\]]+)]\(https?:\/\/[^)]+\)/gi, "$1")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();
}

function networkMatchesDom(networkAnswer, domAnswer) {
  const network = comparableAnswerText(networkAnswer);
  const dom = comparableAnswerText(domAnswer);
  if (network.length < 20 || dom.length < 20) return false;

  const probeLength = Math.min(60, dom.length);
  const headMatches = network.includes(dom.slice(0, probeLength));
  const tailMatches = network.includes(dom.slice(-probeLength));
  const lengthRatio = network.length / dom.length;
  return headMatches && tailMatches && lengthRatio <= 1.6;
}

function networkLooksMoreComplete(networkAnswer, domAnswer) {
  const network = comparableAnswerText(networkAnswer);
  const dom = comparableAnswerText(domAnswer);
  if (network.length <= dom.length * 1.25 || dom.length < 20) return false;
  const probe = dom.slice(0, Math.min(80, dom.length));
  return probe.length >= 20 && network.includes(probe);
}

export function selectWenxinAnswer(networkAnswer, domAnswer, networkReliable) {
  const network = String(networkAnswer || "").trim();
  const dom = String(domAnswer || "").trim();
  if (!dom) {
    return {
      answer: network,
      source: "network",
      reason: "dom_unavailable"
    };
  }
  if (!networkReliable || !network) {
    return {
      answer: dom,
      source: "dom",
      reason: "network_unreliable"
    };
  }
  if (!networkMatchesDom(network, dom)) {
    if (networkLooksMoreComplete(network, dom)) {
      return {
        answer: network,
        source: "network",
        reason: "network_more_complete_than_dom"
      };
    }
    return {
      answer: dom,
      source: "dom",
      reason: "network_dom_mismatch"
    };
  }
  return {
    answer: network,
    source: "network",
    reason: "network_dom_agree"
  };
}

function sequenceOf(value, fallback) {
  const raw = value?.seq_id ?? value?.seqId ??
    value?.data?.seq_id ?? value?.data?.seqId ?? fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function parseWenxinStreamPayloads(payloads) {
  const frames = [];
  let completionSeen = false;
  let ordinal = 0;
  for (const body of payloads || []) {
    if (/(?:^|\n)data:\s*\[DONE\](?:\n|$)/i.test(String(body || ""))) {
      completionSeen = true;
    }
    for (const [event, data] of parseSse(body)) {
      const value = tryJson(data);
      if (!value) continue;
      completionSeen = completionSeen || completionMarker(value);
      const extracted = extractFrameText(value);
      frames.push({
        event,
        sequence: sequenceOf(value, ordinal),
        ordinal,
        text: extracted.text,
        structured: extracted.structured,
        rejected: extracted.rejected
      });
      ordinal += 1;
    }
  }

  frames.sort((left, right) =>
    left.sequence - right.sequence || left.ordinal - right.ordinal
  );
  const textFrames = frames.filter((frame) => frame.text);
  const structuredTextFrames = textFrames.filter((frame) => frame.structured);
  const answer = textFrames.reduce(
    (result, frame) => mergeStreamingText(result, frame.text),
    ""
  ).trim();
  return {
    answer,
    completionSeen,
    reliableAnswer: completionSeen && answer.length >= 20 &&
      structuredTextFrames.length >= 1,
    diagnostics: {
      frameCount: frames.length,
      textFrameCount: textFrames.length,
      structuredTextFrameCount: structuredTextFrames.length,
      rejectedFrameCount: frames.filter((frame) => frame.rejected).length,
      firstSequence: frames[0]?.sequence ?? null,
      lastSequence: frames.at(-1)?.sequence ?? null,
      answerLength: answer.length,
      completionSeen
    }
  };
}

export function hasWenxinStreamEnd(body) {
  return parseWenxinStreamPayloads([body]).completionSeen;
}
