export function isSubmissionTabActive(tabDiagnostics) {
  return Boolean(tabDiagnostics?.active);
}

export function classifySubmissionRequest({
  platform,
  url,
  method,
  contentType,
  configuredCompletionUrl,
  questionMatched
} = {}) {
  if (String(method || "").toUpperCase() !== "POST") return null;
  if (questionMatched) {
    return configuredCompletionUrl
      ? "configured_url_and_question"
      : "question_body_fallback";
  }
  const opaqueKimiConnectRequest = platform === "kimi" &&
    configuredCompletionUrl === true &&
    /chatservice\/chat(?:$|[/?#])/i.test(String(url || "")) &&
    /^application\/connect\+json(?:\s*;|$)/i.test(String(contentType || ""));
  return opaqueKimiConnectRequest ? "configured_kimi_connect_request" : null;
}
