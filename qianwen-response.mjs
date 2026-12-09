// 千问在触发风控或临时频控后，可能仍以正常 SSE 完成状态返回这条固定话术。
// 它不是用户问题的有效回答，必须在写入成功结果前拒绝。
export function isQianwenRefusalResponse(value) {
  const text = String(value || "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, "")
    .trim();
  return /^(?:你好[，,。.!！]*)?(?:抱歉[，,。.!！]*)?(?:我)?(?:暂时)?无法回答(?:你)?这个问题[，,；;。.!！]*(?:我们)?换(?:一)?个话题聊聊吧[。.!！]*$/.test(text);
}

// 千问联网回答的 SSE 中可能同时包含网页正文和页面初始化数据。
// 这些内容也会出现在通用 content 字段里，不能当作模型回答展示。
export function isQianwenAnswerContaminated(value) {
  const text = String(value || "");
  if (/<\/?(?:script|style|html|head|body|iframe|noscript)\b/i.test(text)) {
    return true;
  }

  const low = text.toLowerCase();
  const sourceSignals = [
    "javatonodedatalist", "document.write(", "window['", 'window["',
    "requestedip", "isbizcssinline"
  ];
  if (sourceSignals.some((signal) => low.includes(signal))) return true;

  const styleSignals = [
    "--quark-style-", "box-sizing:border-box", "box-sizing: border-box",
    "position:absolute", "position: absolute", "padding-top:",
    ".video-item-", "var(--quark-"
  ];
  return styleSignals.filter((signal) => low.includes(signal)).length >= 3;
}

// 联网流里的思考过程和路由决策不是展示给用户的最终回答。
export function isQianwenAnswerPrelude(value) {
  const text = String(value || "").trim();
  return /<\/?think\b/i.test(text) ||
    /(?:^|\n)T\d+\|D\d+\|/i.test(text);
}

export function isQianwenTrustedNetworkAnswer(candidate) {
  if (!candidate) return false;
  const path = String(candidate.path || "");
  const status = String(candidate.status || "").toLowerCase();
  return /^(?:data\.)?messages\.\d+\.content$/.test(path) &&
    ["completed", "complete", "finished", "success", "done"].includes(status);
}

export function selectQianwenAnswerCandidate(candidates) {
  const safeCandidates = (Array.isArray(candidates) ? candidates : [])
    .filter((candidate) => candidate &&
      typeof candidate.content === "string" &&
      candidate.content.trim().length >= 20 &&
      !isQianwenAnswerContaminated(candidate.content) &&
      !isQianwenAnswerPrelude(candidate.content));
  const completeCandidates = safeCandidates.filter((candidate) =>
    ["completed", "complete", "finished", "success", "done"].includes(
      String(candidate.status || "").toLowerCase()
    )
  );
  const trustedCandidates = safeCandidates.filter(isQianwenTrustedNetworkAnswer);
  const eligibleCandidates = trustedCandidates.length
    ? trustedCandidates
    : (completeCandidates.length ? completeCandidates : safeCandidates);
  const candidate = [...eligibleCandidates].sort(
    (left, right) => right.content.length - left.content.length
  )[0] || null;

  return {
    candidate,
    selectedTrusted: isQianwenTrustedNetworkAnswer(candidate),
    trustedCandidateCount: trustedCandidates.length,
    safeCandidateCount: safeCandidates.length,
    rejectedContaminatedCandidateCount: (Array.isArray(candidates) ? candidates : [])
      .filter((item) => item && typeof item.content === "string" &&
        item.content.trim().length >= 20 &&
        isQianwenAnswerContaminated(item.content)).length,
    rejectedPreludeCandidateCount: (Array.isArray(candidates) ? candidates : [])
      .filter((item) => item && typeof item.content === "string" &&
        item.content.trim().length >= 20 &&
        !isQianwenAnswerContaminated(item.content) &&
        isQianwenAnswerPrelude(item.content)).length
  };
}

export function selectQianwenFinalAnswer(
  networkAnswer, domAnswer, domMarkdown, networkTrusted = false
) {
  const network = networkTrusted ? String(networkAnswer || "").trim() : "";
  const dom = String(domAnswer || "").trim();
  const markdown = String(domMarkdown || "").trim();
  if (dom && (!network || dom.length >= network.length + 60)) {
    return { source: "dom", answer: dom, markdown: markdown || dom };
  }
  if (network) {
    return { source: "network", answer: network, markdown: network };
  }
  return { source: "dom", answer: dom, markdown: markdown || dom };
}

export class QianwenRefusalResponseError extends Error {
  constructor() {
    super("千问返回拒答提示（可能触发限流或风控），未获得有效回答，请稍后重新抓取");
    this.name = "QianwenRefusalResponseError";
    this.code = "QIANWEN_REFUSAL_RESPONSE";
  }
}
