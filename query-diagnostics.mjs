function tryJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function queryMojibakeScore(value) {
  return (String(value || "").match(/[ÃÂâæçéåäðïœžŸ™š\u0080-\u009f]/g) || []).length;
}

function isQueryMojibakeChar(char) {
  const code = char.codePointAt(0);
  return code <= 0xff ||
    /[ÃÂâæçéåäðïœžŸ™š]/.test(char) ||
    (code >= 0x80 && code <= 0x9f) ||
    [0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6,
      0x2030, 0x0160, 0x2039, 0x0152, 0x017d, 0x2018, 0x2019, 0x201c,
      0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a,
      0x0153, 0x017e, 0x0178].includes(code);
}

function decodeQueryMojibakeChunk(text) {
  const cp1252 = new Map([
    [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84],
    [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88],
    [0x2030, 0x89], [0x0160, 0x8a], [0x2039, 0x8b], [0x0152, 0x8c],
    [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92], [0x201c, 0x93],
    [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
    [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b],
    [0x0153, 0x9c], [0x017e, 0x9e], [0x0178, 0x9f]
  ]);
  const bytes = [];
  for (const char of text) {
    const code = char.codePointAt(0);
    if (cp1252.has(code)) bytes.push(cp1252.get(code));
    else if (code <= 0xff) bytes.push(code);
    else return text;
  }
  for (let index = 1; index + 1 < bytes.length; index += 1) {
    if (bytes[index] === 0x20 && (
      (bytes[index - 1] >= 0xc2 && bytes[index - 1] <= 0xdf) ||
      (bytes[index - 1] >= 0xe0 && bytes[index - 1] <= 0xef &&
        bytes[index + 1] >= 0x80 && bytes[index + 1] <= 0xbf)
    )) {
      bytes[index] = 0xa0;
    }
  }
  for (let index = 2; index < bytes.length; index += 1) {
    if (bytes[index] === 0x20 &&
        bytes[index - 2] >= 0xe0 && bytes[index - 2] <= 0xef &&
        bytes[index - 1] >= 0x80 && bytes[index - 1] <= 0xbf) {
      bytes[index] = 0xa0;
    }
  }
  if (bytes.length >= 2 &&
      bytes.at(-2) >= 0xe0 && bytes.at(-2) <= 0xef &&
      bytes.at(-1) >= 0x80 && bytes.at(-1) <= 0xbf) {
    bytes.push(0xa0);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true })
      .decode(Uint8Array.from(bytes));
  } catch {
    return text;
  }
}

function repairQueryMojibakeOnce(value) {
  const text = String(value || "");
  if (queryMojibakeScore(text) === 0) return text;
  const chunks = [];
  let current = "";
  for (const char of text) {
    const code = char.codePointAt(0);
    if (isQueryMojibakeChar(char)) {
      current += char;
    } else {
      if (current) chunks.push({ convertible: true, text: current });
      chunks.push({ convertible: false, text: char });
      current = "";
    }
  }
  if (current) chunks.push({ convertible: true, text: current });
  return chunks.map((chunk) => chunk.convertible
    ? decodeQueryMojibakeChunk(chunk.text)
    : chunk.text).join("");
}

export function repairQueryText(value) {
  let current = String(value || "");
  for (let round = 0; round < 3; round += 1) {
    const repaired = repairQueryMojibakeOnce(current);
    if (repaired === current) break;
    current = repaired;
  }
  return current;
}

function embeddedJsonValues(body) {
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
  const sse = text.split(/\r?\n\r?\n+/).flatMap((block) =>
    block.split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => tryJson(line.slice(5).trim()))
      .filter(Boolean)
  );
  return sse.length ? sse : embeddedJsonValues(text);
}

function walk(value, visit, path = [], depth = 0) {
  if (depth > 18 || value == null) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, visit, [...path, String(index)], depth + 1));
    return;
  }
  if (typeof value !== "object") return;
  visit(value, path);
  Object.entries(value).forEach(([key, child]) =>
    walk(child, visit, [...path, key], depth + 1)
  );
}

function strings(value) {
  if (typeof value === "string") {
    const text = value.trim();
    return text ? [text] : [];
  }
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (typeof item === "string") return item;
    if (!item || typeof item !== "object") return "";
    return item.query || item.text || item.question || item.keyword || "";
  }).map((item) => String(item || "").trim()).filter(Boolean);
}

function answerSignal(node) {
  if (String(node.type || "").toUpperCase() === "RESPONSE" &&
      typeof node.content === "string" && node.content) return true;
  if (String(node.type || "").toLowerCase() === "text" &&
      typeof node.msg === "string" && node.msg) return true;
  if (typeof node.choices?.[0]?.delta?.content === "string" &&
      node.choices[0].delta.content) return true;
  if (typeof node.delta?.content === "string" && node.delta.content) return true;
  if (node.mime_type === "multi_load/iframe" &&
      typeof node.content === "string" && node.content) return true;
  const mime = String(node.mime_type || node.mimeType || "").toLowerCase();
  if (typeof node.content === "string" && node.content &&
      /text|markdown|answer|generated/.test(mime)) return true;
  if (typeof node?.content?.generator?.data?.value === "string" &&
      node.content.generator.data.value) return true;
  if (String(node.mask || "").includes("block.text") &&
      typeof node?.block?.text?.content === "string") return true;
  if (node.content?.text_block &&
      typeof node.content.text_block.text === "string" &&
      node.content.text_block.text) return true;
  if (typeof node.text === "string" && node.text &&
      Object.keys(node).length === 1) return true;
  return false;
}

function addCandidate(target, seen, candidate) {
  const value = String(candidate.value || "").replace(/\s+/g, " ").trim();
  if (!value) return;
  const key = `${candidate.kind}\u0000${value}`;
  if (seen.has(key)) return;
  seen.add(key);
  target.push({ ...candidate, value });
}

export function extractQueryDiagnostics(payloads) {
  const candidates = [];
  const seen = new Set();
  const observedRewriteQueries = [];
  const observedGlobalSearchQueries = [];
  const recommendedQuestions = [];
  const diagnosticSeen = new Set();
  let eventOrder = 0;
  let firstAnswerEvent = null;

  const addDiagnosticValue = (target, kind, value) => {
    for (const item of strings(value)) {
      const cleaned = repairQueryText(item).replace(/\s+/g, " ").trim();
      const key = `${kind}\u0000${cleaned}`;
      if (!cleaned || diagnosticSeen.has(key)) continue;
      diagnosticSeen.add(key);
      target.push(cleaned);
    }
  };

  for (const body of payloads || []) {
    for (const root of payloadValues(body)) {
      walk(root, (node, path) => {
        const order = eventOrder;
        eventOrder += 1;
        if (firstAnswerEvent == null && answerSignal(node)) firstAnswerEvent = order;

        const pushAll = (values, kind, sourcePath) => values.forEach((value) =>
          addCandidate(candidates, seen, {
            kind,
            value,
            path: [...path, sourcePath].join("."),
            event: order
          })
        );

        if (String(node.type || "").toUpperCase() === "SEARCH") {
          pushAll(strings(node.queries), "search_query", "queries");
        }
        if (node.search_query_result_block) {
          pushAll(
            strings(node.search_query_result_block.queries),
            "search_query",
            "search_query_result_block.queries"
          );
        }
        if (node.searchQuery) {
          pushAll(strings(node.searchQuery.querys), "search_query", "searchQuery.querys");
          pushAll(strings(node.searchQuery.queries), "search_query", "searchQuery.queries");
        }
        if (node.rewrite_query != null) {
          addDiagnosticValue(observedRewriteQueries, "rewrite_query", node.rewrite_query);
          pushAll(strings(node.rewrite_query), "search_query", "rewrite_query");
        }
        if (node.globalSearchQuery != null) {
          addDiagnosticValue(
            observedGlobalSearchQueries,
            "globalSearchQuery",
            node.globalSearchQuery
          );
          pushAll(strings(node.globalSearchQuery), "search_query", "globalSearchQuery");
        }
        pushAll(strings(node.query_list), "search_query", "query_list");
        pushAll(strings(node.sub_questions), "sub_question", "sub_questions");
        pushAll(strings(node.subQuestions), "sub_question", "subQuestions");
        pushAll(strings(node.keywords), "keyword", "keywords");
        if (Array.isArray(node.hints)) {
          pushAll(strings(node.hints.map((hint) => hint?.prompt)), "sub_question", "hints.prompt");
        }
        if (String(node.component || "").toLowerCase() === "questionclosely") {
          addDiagnosticValue(
            recommendedQuestions,
            "recommended_question",
            (node.data?.recommendWord || []).map((item) => item?.text)
          );
          addDiagnosticValue(
            recommendedQuestions,
            "recommended_question",
            (node.data?.inputBoxGuide || []).map((item) => item?.text)
          );
        }

        if (node.goodsContent?.goods?.query) {
          addCandidate(candidates, seen, {
            kind: "goods_query",
            value: node.goodsContent.goods.query,
            path: [...path, "goodsContent.goods.query"].join("."),
            event: order
          });
        }

        const toolNode = node.tool || (node.block?.tool ? node.block.tool : null);
        const toolCallId = String(node.toolCallId || toolNode?.toolCallId || "").toLowerCase();
        const hasWebSearchTool = String(node.name || "").toLowerCase() === "web_search" ||
          String(toolNode?.name || "").toLowerCase() === "web_search" ||
          toolCallId.includes("web_search") ||
          Boolean(toolNode?.args && String(node.mask || "").includes("block.tool.args"));
        if (hasWebSearchTool) {
          const rawArgs = node.args ?? toolNode?.args;
          const args = typeof rawArgs === "string" ? tryJson(rawArgs) : rawArgs;
          pushAll(strings(args?.queries), "search_query", "tool.args.queries");
          pushAll(strings(args?.query), "search_query", "tool.args.query");
        }
      });
    }
  }

  const firstQueryEvent = candidates.length
    ? Math.min(...candidates.map((candidate) => candidate.event))
    : null;
  const kinds = [...new Set(candidates.map((candidate) => candidate.kind))];
  return {
    query_candidates: candidates,
    query_kinds: kinds,
    search_queries: candidates
      .filter((candidate) => candidate.kind === "search_query")
      .map((candidate) => candidate.value),
    observed_rewrite_queries: observedRewriteQueries,
    observed_global_search_queries: observedGlobalSearchQueries,
    recommended_questions: recommendedQuestions,
    first_query_event: firstQueryEvent,
    first_answer_event: firstAnswerEvent,
    queries_before_answer: firstQueryEvent != null && firstAnswerEvent != null
      ? firstQueryEvent < firstAnswerEvent
      : null,
    keyword_and_sub_question_both_present:
      kinds.includes("keyword") && kinds.includes("sub_question")
  };
}

function comparableQuery(value) {
  return repairQueryText(String(value || ""))
    .toLowerCase()
    .replace(/[\s，。！？、；：,.!?;:'"“”‘’（）()《》【】\[\]{}<>-]+/g, "");
}

export function filterSearchQueries(queries, originalQuestion = "") {
  const seen = new Set();
  const result = [];
  for (const value of queries || []) {
    if (typeof value !== "string") continue;
    const query = repairQueryText(value).replace(/\s+/g, " ").trim();
    if (!query) continue;
    const comparable = comparableQuery(query);
    // A platform may legitimately submit the original question as its search
    // query. Keep it: callers need to distinguish "no query" from "query is
    // the original question". The originalQuestion argument remains for API
    // compatibility with existing callers.
    if (seen.has(comparable)) continue;
    seen.add(comparable);
    result.push(query);
  }
  return result;
}

export function extractWenxinSearchQueryFromUrl(value) {
  try {
    const url = new URL(String(value || ""));
    if (url.protocol !== "https:" || url.hostname !== "chat.baidu.com" ||
        url.pathname !== "/csaitab/searchresult") return "";
    return repairQueryText(url.searchParams.get("query") || "")
      .replace(/\s+/g, " ")
      .trim();
  } catch {
    return "";
  }
}

export function searchQueriesFromDiagnostics(diagnostics, originalQuestion = "") {
  if (!Array.isArray(diagnostics?.query_candidates)) return [];
  return filterSearchQueries(diagnostics.query_candidates
    .filter((candidate) => ["search_query", "sub_question", "keyword"].includes(candidate?.kind))
    .map((candidate) => candidate?.value), originalQuestion);
}

export function extractDoubaoQueriesFromText(value) {
  const text = repairQueryText(String(value || ""));
  const summary = text.match(/搜索\s*(\d+)\s*个关键词[^\n]{0,40}?参考\s*\d+\s*篇资料/);
  if (!summary) return [];
  const expected = Math.max(0, Math.min(Number(summary[1]) || 0, 20));
  if (!expected) return [];
  const tail = text.slice((summary.index || 0) + summary[0].length, (summary.index || 0) + summary[0].length + 2000);
  const result = [];
  const seen = new Set();
  for (const match of tail.matchAll(/[“"]([^”"\n]{2,300})[”"]/g)) {
    const query = match[1].replace(/\s+/g, " ").trim();
    if (!query || seen.has(query)) continue;
    seen.add(query);
    result.push(query);
    if (result.length >= expected) break;
  }
  return result;
}
