/**
 * Remove Yuanbao's private inline-position markers while preserving portable
 * Markdown and citation tokens such as [citation:2].
 */
export function normalizeYuanbaoContent(value) {
  return String(value ?? "")
    .replace(/\[\s*\]\(\s*@mark_underline\s*=\s*[^)\s]+\s*\)/gi, "")
    .trim();
}
