function tryJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function extractEmbeddedJsonValues(body) {
  const text = String(body || "");
  const values = [];
  let start = -1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const parsed = tryJson(text.slice(start, index + 1));
        if (parsed) values.push(parsed);
        start = -1;
      }
    }
  }
  return values;
}

function payloadValues(body) {
  const text = String(body || "");
  const direct = tryJson(text.trim());
  if (direct) return [direct];
  const sseValues = text.split(/\n\n+/).flatMap((block) =>
    block.split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => tryJson(line.slice(5).trim()))
      .filter(Boolean)
  );
  return sseValues.length ? sseValues : extractEmbeddedJsonValues(text);
}

function walk(value, visit, depth = 0) {
  if (depth > 16 || value == null) return;
  if (Array.isArray(value)) {
    value.forEach((item) => walk(item, visit, depth + 1));
    return;
  }
  if (typeof value !== "object") return;
  visit(value);
  Object.values(value).forEach((item) => walk(item, visit, depth + 1));
}

function blockText(block) {
  const candidates = [
    block?.text?.content,
    block?.text?.value,
    typeof block?.text === "string" ? block.text : "",
    block?.markdown?.content,
    block?.markdown,
    block?.content?.text,
    typeof block?.content === "string" ? block.content : ""
  ];
  return candidates.find((value) => typeof value === "string" && value.trim())?.trim() || "";
}

function messageBlockAnswer(message) {
  const blocks = Array.isArray(message?.blocks) ? message.blocks : [];
  return blocks.map(blockText).filter(Boolean).join("\n\n").trim();
}

function referenceFromNode(node) {
  const url = [
    node.url, node.href, node.source_url, node.sourceUrl, node.link, node.website
  ].find((value) => typeof value === "string" && /^https?:/i.test(value));
  if (!url || /(?:^|\.)kimi\.com|(?:^|\.)moonshot\.cn/i.test(url)) return null;
  const title = [
    node.title, node.quote, node.name, node.summary, node.snippet,
    node.description, node.desc
  ].find((value) => typeof value === "string" && value.trim());
  return title ? { url, title: title.trim().slice(0, 180) } : null;
}

function longest(values) {
  return [...new Set(values.filter(Boolean))]
    .sort((left, right) => right.length - left.length)[0] || "";
}

/** Parse Kimi web's Connect JSON envelopes and legacy JSON/SSE payloads. */
export function parseKimiResponsePayloads(payloads) {
  const markdownCandidates = [];
  const assistantBlockCandidates = [];
  const blockCandidates = [];
  const plainCandidates = [];
  const references = [];
  const seenReferences = new Set();
  let parsedValueCount = 0;

  for (const body of payloads || []) {
    const values = payloadValues(body);
    parsedValueCount += values.length;
    for (const value of values) {
      walk(value, (node) => {
        for (const key of [
          "message_markdown", "messageMarkdown", "content_markdown", "contentMarkdown"
        ]) {
          if (typeof node[key] === "string" && node[key].trim().length >= 20) {
            markdownCandidates.push(node[key].trim());
          }
        }

        for (const message of [node, node.message]) {
          const answer = messageBlockAnswer(message);
          if (answer.length < 20) continue;
          const role = String(message?.role || message?.sender || "").toLowerCase();
          if (!role || /assistant|bot|model/.test(role)) assistantBlockCandidates.push(answer);
          else blockCandidates.push(answer);
        }

        const nestedText = blockText(node);
        if (nestedText.length >= 20) blockCandidates.push(nestedText);
        for (const key of ["message_text", "messageText", "content_text", "contentText"]) {
          if (typeof node[key] === "string" && node[key].trim().length >= 20) {
            plainCandidates.push(node[key].trim());
          }
        }

        const reference = referenceFromNode(node);
        if (reference && !seenReferences.has(reference.url)) {
          seenReferences.add(reference.url);
          references.push(reference);
        }
      });
    }
  }

  const candidateGroups = [
    ["explicit_markdown", markdownCandidates],
    ["assistant_blocks", assistantBlockCandidates],
    ["content_blocks", blockCandidates],
    ["plain_fields", plainCandidates]
  ];
  const selectedGroup = candidateGroups.find(([, candidates]) => candidates.length) || ["none", []];
  const answer = longest(selectedGroup[1]);
  return {
    answer,
    references: references.slice(0, 30),
    diagnostics: {
      payloadCount: (payloads || []).length,
      payloadBodyLength: (payloads || []).reduce(
        (total, body) => total + String(body || "").length, 0
      ),
      parsedValueCount,
      selectedSource: selectedGroup[0],
      selectedAnswerLength: answer.length,
      explicitMarkdownCandidateCount: markdownCandidates.length,
      assistantBlockCandidateCount: assistantBlockCandidates.length,
      contentBlockCandidateCount: blockCandidates.length,
      plainFieldCandidateCount: plainCandidates.length,
      referenceCount: references.length
    }
  };
}

