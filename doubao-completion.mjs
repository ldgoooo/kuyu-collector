export function hasDoubaoResponseEnd(body) {
  const text = String(body || "");
  return /(?:^|\r?\n)event:\s*SSE_REPLY_END\s*(?:\r?\n|$)/i.test(text) ||
    /(?:^|\r?\n)data:\s*\[DONE\]\s*(?:\r?\n|$)/i.test(text);
}

export function hasDoubaoStreamError(body) {
  return /(?:^|\r?\n)event:\s*STREAM_ERROR\s*(?:\r?\n|$)/i.test(String(body || ""));
}

// Serialized into the page by the extension's debugger session.
export function scanDoubaoVerificationPage() {
  const explicit = "#captcha_container,#vc_captcha_box,.vc-captcha-verify," +
    ".vc-captcha-verify-visibility,#captcha_verify_image,[data-vc-id]";
  const attributes = ["id", "class", "src", "title", "name", "aria-label", "data-testid"];
  const marker = /captcha|secsdk|challenge|(?:^|[\s_/-])verify(?:[\s_.?/-]|$)|verification/i;
  const prompt = /安全验证|人机验证|请完成验证|异常访问|图形验证码|滑块验证|拖动.{0,16}滑块|拖拽.{0,16}滑块|security check|captcha/i;
  const selector = explicit + ",iframe,[role='dialog'],[aria-modal='true']," +
    "[id*='captcha' i],[id*='verify' i],[id*='challenge' i],[id*='secsdk' i]," +
    "[class*='captcha' i],[class*='verify' i],[class*='challenge' i]," +
    "[class*='secsdk' i],[class*='security' i],[class*='risk' i],[class*='modal' i]";
  const visible = (element) => {
    const { width, height } = element.getBoundingClientRect();
    if (!width || !height) return false;
    const view = element.ownerDocument.defaultView;
    for (let node = element; node; node = node.parentElement) {
      const style = view.getComputedStyle(node);
      if (node.hidden || node.getAttribute("aria-hidden") === "true" ||
          style.display === "none" || style.visibility === "hidden" ||
          style.visibility === "collapse" || style.opacity === "0") return false;
    }
    return true;
  };
  const find = (doc) => {
    for (const element of doc.querySelectorAll(selector)) {
      if (!visible(element)) continue;
      if (element.matches(explicit)) return "captcha_container";
      const inFrame = element.localName === "iframe";
      const metadata = attributes.map((name) => element.getAttribute(name)).join(" ");
      if (marker.test(metadata)) return inFrame ? "captcha_frame" : "captcha_surface";
      if (prompt.test(String(element.innerText || "").slice(0, 1200)) || prompt.test(metadata)) {
        return "verification_prompt";
      }
      if (inFrame && element.contentDocument) {
        const reason = find(element.contentDocument);
        if (reason) return reason;
      }
    }
    return "";
  };
  const reason = find(document);
  return {
    required: Boolean(reason),
    reason,
    ready: Boolean(document.body) && document.readyState !== "loading" &&
      /^(?:www\.)?doubao\.com$/i.test(document.location.hostname)
  };
}

export function isDoubaoCompletionReady({
  streamEnded, responseFinished, networkAnswerLength, domAnswerLength,
  stableRounds
}) {
  if (streamEnded && networkAnswerLength >= 20) return true;
  return (streamEnded || responseFinished) && domAnswerLength >= 20 &&
    stableRounds >= 3;
}

export function isDoubaoNetworkAnswerClearlyLonger(networkAnswer, domAnswer) {
  return String(networkAnswer || "").length >= 20 &&
    String(networkAnswer || "").length > String(domAnswer || "").length * 1.5;
}

// Inspect protocol errors, never answer text, source titles or echoed questions.
// Keep only the latest decision so an earlier rejected request cannot poison a
// later successful answer in the same run.
export function getDoubaoVerificationSignal(payloads) {
  let signal = null;
  const verification = /captcha|verify[_-]|verification|security[_-]?(?:check|risk)|risk[_-]?control|验证码|安全验证|人机验证|请完成验证|异常访问/i;
  const records = [];
  for (const body of Array.isArray(payloads) ? payloads : []) {
    const text = String(body || "");
    try {
      records.push(["", JSON.parse(text)]);
      continue;
    } catch {}
    for (const block of text.split(/\r?\n\r?\n/)) {
      const lines = block.split(/\r?\n/);
      const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim() || "";
      const data = lines.filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim()).join("\n");
      try { records.push([event, JSON.parse(data)]); } catch {}
    }
  }
  for (const [event, value] of records) {
    if (!value || typeof value !== "object") continue;
    const errorEvent = /error|fail|captcha|verify|verification/i.test(event);
    const candidates = [["root", value], ["header", value.header], ["error", value.error]];
    // Some error envelopes put their code/message in data. Do not descend into
    // arbitrary nested content (which includes quoted JSON and search results).
    if (value.data && typeof value.data === "object") candidates.push(["data", value.data]);
    let current = null;
    for (const [path, node] of candidates) {
      if (!node || typeof node !== "object") continue;
      const code = node.error_code ?? node.errorCode ?? node.code ?? node.status_code;
      const failed = code != null && !["0", "200", "ok", "success"].includes(String(code).toLowerCase());
      const required = ["need_verify", "need_captcha", "captcha_required", "verification_required"]
        .some((key) => node[key] === true || node[key] === 1 || node[key] === "true");
      const message = [node.message, node.msg, node.error_msg, node.error_message,
        typeof node.error === "string" ? node.error : ""]
        .filter((item) => typeof item === "string").join(" ");
      if (required || ((failed || errorEvent || path === "error") &&
          verification.test(`${code ?? ""} ${message}`))) {
        current = { event, path, code: code == null ? null : String(code).slice(0, 80) };
        break;
      }
    }
    if (current) {
      signal = current;
    } else if (event.toUpperCase() === "CHUNK_DELTA" &&
        typeof value.text === "string" && value.text.trim()) {
      signal = null;
    }
  }
  return signal;
}
