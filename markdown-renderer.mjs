function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function safeUrl(value) {
  try {
    const url = new URL(String(value || "").trim());
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

function renderInline(value, referenceCount = 0) {
  const tokens = [];
  const token = (html) => {
    const index = tokens.push(html) - 1;
    return `\u0000KUYU_INLINE_${index}\u0000`;
  };
  let text = String(value || "")
    .replace(/`([^`\n]+)`/g, (_match, code) => token(`<code>${escapeHtml(code)}</code>`))
    .replace(/\[([^\]\n]+)\]\(([^\s)]+)(?:\s+["'][^"']*["'])?\)/g,
      (match, label, href) => {
        const url = safeUrl(href);
        if (!url) return match;
        return token(
          `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">` +
          `${escapeHtml(label)}</a>`
        );
      })
    .replace(/\[citation\s*:\s*(\d+)\]/gi, (match, rawIndex) => {
      const index = Number(rawIndex);
      if (!Number.isSafeInteger(index) || index < 1 || index > referenceCount) {
        return match;
      }
      return token(
        `<sup class="citation"><a href="#ref-${index}" title="查看引用 ${index}">` +
        `[${index}]</a></sup>`
      );
    });

  text = escapeHtml(text)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
    .replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

  return text.replace(/\u0000KUYU_INLINE_(\d+)\u0000/g,
    (_match, index) => tokens[Number(index)] || "");
}

function tableCells(line) {
  const trimmed = String(line || "").trim();
  const body = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const withoutTrailing = body.endsWith("|") ? body.slice(0, -1) : body;
  return withoutTrailing.split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));
}

function isTableSeparator(line) {
  const cells = tableCells(line);
  return cells.length > 1 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isBlockStart(lines, index) {
  const line = String(lines[index] || "");
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^```/.test(trimmed) || /^#{1,6}\s+/.test(trimmed) || /^>\s?/.test(trimmed) ||
      /^[-+*]\s+/.test(trimmed) || /^\d+[.)]\s+/.test(trimmed) ||
      /^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) return true;
  return index + 1 < lines.length && line.includes("|") && isTableSeparator(lines[index + 1]);
}

/**
 * Render the Markdown subset returned by AI platforms. The input is escaped first;
 * only HTML produced by this module is returned, so raw platform HTML cannot execute.
 */
export function renderSafeMarkdown(markdown, options = {}) {
  const referenceCount = Math.max(0, Number(options.referenceCount) || 0);
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }

    const fence = trimmed.match(/^```\s*([\w+-]*)\s*$/);
    if (fence) {
      const code = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/.test(lines[index].trim())) {
        code.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      const language = fence[1] ? ` class="language-${escapeHtml(fence[1])}"` : "";
      out.push(`<pre><code${language}>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2], referenceCount)}</h${level}>`);
      index += 1;
      continue;
    }

    if (index + 1 < lines.length && line.includes("|") && isTableSeparator(lines[index + 1])) {
      const headers = tableCells(line);
      index += 2;
      const rows = [];
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
        rows.push(tableCells(lines[index]));
        index += 1;
      }
      out.push("<div class=\"markdown-table-wrap\"><table><thead><tr>" +
        headers.map((cell) => `<th>${renderInline(cell, referenceCount)}</th>`).join("") +
        "</tr></thead><tbody>" +
        rows.map((row) => "<tr>" + headers.map((_header, cellIndex) =>
          `<td>${renderInline(row[cellIndex] || "", referenceCount)}</td>`).join("") + "</tr>").join("") +
        "</tbody></table></div>");
      continue;
    }

    const unordered = trimmed.match(/^[-+*]\s+(.+)$/);
    const ordered = trimmed.match(/^\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      const tag = unordered ? "ul" : "ol";
      const items = [];
      while (index < lines.length) {
        const match = lines[index].trim().match(
          tag === "ul" ? /^[-+*]\s+(.+)$/ : /^\d+[.)]\s+(.+)$/
        );
        if (!match) break;
        items.push(`<li>${renderInline(match[1], referenceCount)}</li>`);
        index += 1;
      }
      out.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const quote = [];
      while (index < lines.length && /^>\s?/.test(lines[index].trim())) {
        quote.push(lines[index].trim().replace(/^>\s?/, ""));
        index += 1;
      }
      out.push(`<blockquote>${quote.map((value) =>
        renderInline(value, referenceCount)).join("<br>")}</blockquote>`);
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push("<hr>");
      index += 1;
      continue;
    }

    const paragraph = [trimmed];
    index += 1;
    while (index < lines.length && !isBlockStart(lines, index)) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    out.push(`<p>${paragraph.map((value) =>
      renderInline(value, referenceCount)).join("<br>")}</p>`);
  }

  return out.join("\n");
}
