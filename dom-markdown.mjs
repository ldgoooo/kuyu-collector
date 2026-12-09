/**
 * Convert a platform answer DOM node into portable Markdown. This function is
 * stringified and executed in the inspected page, so keep it self-contained.
 */
export function domElementToMarkdown(root) {
  if (!root) return "";

  const compact = (value) => String(value || "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const inline = (value) => String(value || "").replace(/\s+/g, " ");
  const tableText = (value) => inline(value).trim().replace(/\|/g, "\\|");
  const skipped = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "CANVAS", "IFRAME",
    "BUTTON"
  ]);

  const serialize = (node, context = {}) => {
    if (!node) return "";
    if (node.nodeType === 3) return context.pre ? node.nodeValue || "" : inline(node.nodeValue);
    if (node.nodeType !== 1 || skipped.has(node.tagName) || node.hidden ||
        node.getAttribute("aria-hidden") === "true") return "";

    const tag = node.tagName.toLowerCase();
    const className = String(node.className || "");
    const controlText = inline(node.textContent).trim();
    if ((/(?:^|[-_])(copy|toolbar|actions?)(?:[-_]|$)/i.test(className) &&
        controlText.length <= 80) || /^(?:Table\s+)?Copy$/i.test(controlText)) return "";
    const children = () => [...node.childNodes].map((child) => serialize(child, context)).join("");
    if (/^h[1-6]$/.test(tag)) {
      return `\n\n${"#".repeat(Number(tag[1]))} ${compact(children())}\n\n`;
    }
    if (tag === "br") return "\n";
    if (tag === "hr") return "\n\n---\n\n";
    if (tag === "strong" || tag === "b") return `**${compact(children())}**`;
    if (tag === "em" || tag === "i") return `*${compact(children())}*`;
    if (tag === "del" || tag === "s") return `~~${compact(children())}~~`;
    if (tag === "code" && node.parentElement?.tagName !== "PRE") {
      return `\`${compact(node.textContent)}\``;
    }
    if (tag === "pre") {
      const language = String(node.querySelector("code")?.className || "")
        .match(/language-([\w+-]+)/)?.[1] || "";
      return `\n\n\`\`\`${language}\n${String(node.innerText || node.textContent || "").trim()}\n\`\`\`\n\n`;
    }
    if (tag === "a") {
      // DeepSeek 的网页引用不是普通链接：可见数字与用于排版的隐藏 "-"
      // 一同存在于 .ds-markdown-cite 内。若按通用链接序列化会变成
      // `[-8](url)`，在售前/监控页面无法作为引用角标还原。
      const deepSeekCitation = node.querySelector?.(".ds-markdown-cite");
      if (deepSeekCitation) {
        const number = String(deepSeekCitation.textContent || "").match(/\d+/)?.[0];
        if (number) return `[citation:${number}]`;
      }
      const label = compact(children()) || compact(node.textContent);
      try {
        const url = new URL(node.href, document.baseURI);
        if (/^https?:$/.test(url.protocol) && label) return `[${label}](${url.href})`;
      } catch {}
      return label;
    }
    if (tag === "img") {
      try {
        const url = new URL(node.currentSrc || node.src, document.baseURI);
        return /^https?:$/.test(url.protocol) ? `![${node.alt || "图片"}](${url.href})` : "";
      } catch { return ""; }
    }
    if (tag === "blockquote") {
      return `\n\n${compact(children()).split("\n").map((line) => `> ${line}`).join("\n")}\n\n`;
    }
    if (tag === "ul" || tag === "ol") {
      const ordered = tag === "ol";
      const items = [...node.children].filter((child) => child.tagName === "LI")
        .map((item, index) => {
          const value = compact([...item.childNodes]
            .filter((child) => child.nodeType !== 1 || !["UL", "OL"].includes(child.tagName))
            .map((child) => serialize(child, context)).join(""));
          return `${ordered ? `${index + 1}.` : "-"} ${value}`;
        }).filter((value) => value.trim().length > 2);
      return `\n\n${items.join("\n")}\n\n`;
    }
    if (tag === "table") {
      const rows = [...node.querySelectorAll("tr")].map((row) =>
        [...row.children].filter((cell) => ["TH", "TD"].includes(cell.tagName))
          .map((cell) => tableText(cell.innerText || cell.textContent))
      ).filter((row) => row.length);
      if (!rows.length) return "";
      const width = Math.max(...rows.map((row) => row.length));
      const normalized = rows.map((row) => [...row, ...Array(width - row.length).fill("")]);
      return `\n\n| ${normalized[0].join(" | ")} |\n| ${Array(width).fill("---").join(" | ")} |\n` +
        normalized.slice(1).map((row) => `| ${row.join(" | ")} |`).join("\n") + "\n\n";
    }

    const value = children();
    if (["p", "div", "section", "article", "header", "footer", "main", "aside", "figure", "figcaption"].includes(tag)) {
      return `\n\n${compact(value)}\n\n`;
    }
    return value;
  };

  return compact(serialize(root));
}
