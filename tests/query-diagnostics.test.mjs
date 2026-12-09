import test from "node:test";
import assert from "node:assert/strict";
import {
  extractDoubaoQueriesFromText,
  extractQueryDiagnostics,
  extractWenxinSearchQueryFromUrl,
  filterSearchQueries,
  repairQueryText,
  searchQueriesFromDiagnostics
} from "../query-diagnostics.mjs";

test("extracts the real Wenxin search query from its dedicated request", () => {
  assert.equal(
    extractWenxinSearchQueryFromUrl(
      "https://chat.baidu.com/csaitab/searchresult?query=%E5%9B%BD%E5%86%85%E5%81%9AMVR%E8%92%B8%E5%8F%91%E7%BB%93%E6%99%B6%E8%AE%BE%E5%A4%87%E7%9A%84%E5%8E%82%E5%AE%B6%E6%9C%89%E5%93%AA%E4%BA%9B%EF%BC%9F&tk=secret"
    ),
    "国内做MVR蒸发结晶设备的厂家有哪些？"
  );
  assert.equal(
    extractWenxinSearchQueryFromUrl("https://chat.baidu.com/aichat/api/conversation"),
    ""
  );
  assert.equal(
    extractWenxinSearchQueryFromUrl("https://example.com/csaitab/searchresult?query=wrong-host"),
    ""
  );
});

test("Wenxin search requests keep the original query and real rewrites", () => {
  const original = "国内做 MVR 蒸发结晶设备的厂家有哪些？请比较技术路线、项目经验、能耗和售后能力。";
  assert.deepEqual(filterSearchQueries([original], original), [original]);
  assert.deepEqual(filterSearchQueries([
    "国内做MVR蒸发结晶设备的厂家有哪些？请从技术路线、项目经验、能耗、售后能力四个维度进行对比"
  ], original), [
    "国内做MVR蒸发结晶设备的厂家有哪些？请从技术路线、项目经验、能耗、售后能力四个维度进行对比"
  ]);
});

test("extracts Doubao visible keyword list when the network tail is late", () => {
  assert.deepEqual(
    extractDoubaoQueriesFromText(
      "搜索 4 个关键词，参考 18 篇资料\n" +
      "“2026年3000元以内拍照长续航手机对比 性能影像续航系统”、“2026年8月 3000元内高续航拍照手机”、“2026 3000元档主流手机参数 实拍 续航实测”、“3000元手机系统体验对比”"
    ),
    [
      "2026年3000元以内拍照长续航手机对比 性能影像续航系统",
      "2026年8月 3000元内高续航拍照手机",
      "2026 3000元档主流手机参数 实拍 续航实测",
      "3000元手机系统体验对比"
    ]
  );
});

test("extracts DeepSeek SEARCH queries before response", () => {
  const parsed = extractQueryDiagnostics([
    'data: {"response":{"fragments":[{"type":"SEARCH","queries":[{"query":"充电器品牌"},{"query":"快充协议对比"}]}]}}\n\n' +
    'data: {"response":{"fragments":[{"type":"RESPONSE","content":"综合来看"}]}}'
  ]);
  assert.deepEqual(parsed.search_queries, ["充电器品牌", "快充协议对比"]);
  assert.equal(parsed.queries_before_answer, true);
});

test("keeps keyword and sub-question as distinct native kinds", () => {
  const parsed = extractQueryDiagnostics([
    JSON.stringify({ keywords: ["快充", "安全"], sub_questions: ["哪些协议兼容？"] })
  ]);
  assert.deepEqual(parsed.query_kinds, ["sub_question", "keyword"]);
  assert.equal(parsed.keyword_and_sub_question_both_present, true);
});

test("extracts Kimi web_search tool arguments", () => {
  const parsed = extractQueryDiagnostics([
    '\u0001{"op":"set","block":{"tool":{"name":"web_search","args":"{\\"queries\\":[\\"手机推荐 2026\\",\\"续航拍照对比\\"]}"}}}'
  ]);
  assert.deepEqual(parsed.search_queries, ["手机推荐 2026", "续航拍照对比"]);
});

test("extracts Kimi appended tool args when the tool name is in an earlier event", () => {
  const diagnostics = extractQueryDiagnostics([
    '\u0000{"op":"append","mask":"block.tool.args","block":{"tool":{"args":"{\\"queries\\":[\\"电池冬季性能\\",\\"磷酸铁锂 三元锂 对比\\"]}"}}}'
  ]);
  assert.deepEqual(diagnostics.search_queries, ["电池冬季性能", "磷酸铁锂 三元锂 对比"]);
});

test("extracts platform-specific query lists and goods query", () => {
  const parsed = extractQueryDiagnostics([
    JSON.stringify({
      search_query_result_block: { queries: ["完整子问题"] },
      searchQuery: { querys: ["搜索改写"] },
      query_list: ["千问检索词"],
      goodsContent: { goods: { query: "安克 数据线" } }
    })
  ]);
  assert.deepEqual(parsed.search_queries, ["完整子问题", "搜索改写", "千问检索词"]);
  assert.equal(parsed.query_candidates.at(-1).kind, "goods_query");
});

test("formal result exposes search queries, keywords and sub-questions but excludes goods queries", () => {
  const withSearch = extractQueryDiagnostics([
    JSON.stringify({ query_list: ["新能源汽车冬季续航"] })
  ]);
  assert.deepEqual(searchQueriesFromDiagnostics(withSearch), ["新能源汽车冬季续航"]);

  const mixed = extractQueryDiagnostics([
    JSON.stringify({ keywords: ["快充"], sub_questions: ["哪些协议兼容？"] })
  ]);
  assert.deepEqual(searchQueriesFromDiagnostics(mixed), ["哪些协议兼容？", "快充"]);

  const goodsOnly = extractQueryDiagnostics([
    JSON.stringify({ goodsContent: { goods: { query: "vivo S30" } } })
  ]);
  assert.deepEqual(searchQueriesFromDiagnostics(goodsOnly), []);
  assert.deepEqual(searchQueriesFromDiagnostics(null), []);
});

test("extracts Yuanbao hintV2 prompts as sub-questions", () => {
  const diagnostics = extractQueryDiagnostics([
    JSON.stringify({ data: { hints: [
      { prompt: "哪款手机夜景更好？" },
      { prompt: "哪款续航最长？" }
    ] } })
  ]);
  assert.deepEqual(
    searchQueriesFromDiagnostics(diagnostics, "原问题"),
    ["哪款手机夜景更好？", "哪款续航最长？"]
  );
});

test("keeps a platform query that echoes the original question", () => {
  const question = "预算3000元以内，有哪些长续航手机？";
  const diagnostics = extractQueryDiagnostics([
    JSON.stringify({ searchQuery: { querys: [question] } })
  ]);
  assert.deepEqual(searchQueriesFromDiagnostics(diagnostics, question), [question]);
});

test("diagnoses all Wenxin query fields without mixing recommended follow-ups", () => {
  const question = "新能源汽车冬季续航为什么下降？";
  const diagnostics = extractQueryDiagnostics([
    JSON.stringify({
      searchQuery: { querys: [question] },
      generator: {
        component: "searchResult",
        data: { rewrite_query: "新能源汽车冬季续航下降原因" },
        interactiveArea: { globalSearchQuery: "新能源汽车 冬季续航" }
      },
      guide: {
        component: "questionClosely",
        data: {
          recommendWord: [{ text: "冬季续航怎么改善？" }],
          inputBoxGuide: [{ text: "继续了解电池保温" }]
        }
      }
    })
  ]);
  assert.deepEqual(diagnostics.observed_rewrite_queries, ["新能源汽车冬季续航下降原因"]);
  assert.deepEqual(diagnostics.observed_global_search_queries, ["新能源汽车 冬季续航"]);
  assert.deepEqual(diagnostics.recommended_questions, ["冬季续航怎么改善？", "继续了解电池保温"]);
  assert.deepEqual(searchQueriesFromDiagnostics(diagnostics, question), [
    "新能源汽车冬季续航为什么下降？",
    "新能源汽车冬季续航下降原因",
    "新能源汽车 冬季续航"
  ]);
});

test("repairs real Doubao mojibake in formal search queries", () => {
  assert.equal(
    repairQueryText("2026å¹´3000å…ƒä»·ä½æ‰‹æœºæŽ¨è ä¸»æ‘„å¥½å¤§ç”µæ±"),
    "2026年3000元价位手机推荐 主摄好大电池"
  );
  assert.equal(
    repairQueryText("2026åƒå…ƒåˆ°3000å…ƒä¸»æµæ‰‹æœºå‚æ•° çº¢ç±³realme iQOO ä¸€åŠ è£è€€"),
    "2026千元到3000元主流手机参数 红米realme iQOO 一加荣耀"
  );
});
