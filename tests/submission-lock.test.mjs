import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

const backgroundPath = new URL("../background.js", import.meta.url);
const source = await readFile(backgroundPath, "utf8");
const popupPath = new URL("../popup.js", import.meta.url);
const popupSource = await readFile(popupPath, "utf8");
const popupHtmlPath = new URL("../popup.html", import.meta.url);
const popupHtml = await readFile(popupHtmlPath, "utf8");

test("platform preparation never activates an existing tab outside the lock", () => {
  const start = source.indexOf("async function findOrCreatePlatformTab");
  const end = source.indexOf("async function ensureCollectorWindow", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const preparationSource = source.slice(start, end);
  assert.doesNotMatch(preparationSource, /activatePlatformTab\s*\(/);
  assert.doesNotMatch(preparationSource, /active\s*:\s*true/);
});

test("all six platforms verify the active tab immediately before submission", () => {
  const matches = source.match(
    /await ensurePlatformTabActiveForSubmission\(tab, task\);/g
  ) || [];
  assert.equal(matches.length, 6);
});

test("all six platforms focus and restore the collector window for submission", () => {
  const matches = source.match(
    /await withFocusedCollectorWindowForSubmission\(tab, task, async \(\) => \{/g
  ) || [];
  assert.equal(matches.length, 6);
  assert.match(source, /submission_window\.focus_verified/);
  assert.match(source, /submission_window\.restored/);
});

test("background submission mode never requests foreground window focus", () => {
  const start = source.indexOf("if (backgroundSubmissionEnabled)");
  const end = source.indexOf(
    "const previousWindow = await chrome.windows.getLastFocused()",
    start
  );
  const backgroundBranch = source.slice(start, end);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  assert.doesNotMatch(backgroundBranch, /chrome\.windows\.update/);
  assert.match(backgroundBranch, /Emulation\.setFocusEmulationEnabled/);
  assert.match(source, /submission_window\.background_mode_started/);
  assert.match(source, /foregroundFocusRequested: false/);
});

test("popup shows both submission modes and defaults to background mode", () => {
  assert.match(popupHtml, /id="backgroundSubmissionToggle"/);
  assert.match(popupHtml, /采集窗口模式/);
  assert.match(popupHtml, /后台采集/);
  assert.doesNotMatch(popupHtml, /submission-mode-options/);
  assert.match(popupSource, /backgroundSubmissionEnabled: true/);
  assert.match(popupSource, /COLLECTOR_SETTINGS_KEY/);
  assert.match(source, /backgroundSubmissionEnabled !== false/);
});

test("popup homepage shows the installed extension version", () => {
  assert.match(popupHtml, /id="appVersion"/);
  assert.match(popupSource, /chrome\.runtime\.getManifest\(\)/);
  assert.match(popupSource, /appVersion[\s\S]*?manifest\.version/);
});

test("all six platform results preserve a dedicated markdown answer", () => {
  assert.equal((source.match(/messageMarkdown: markdownAnswer/g) || []).length, 6);
  assert.match(source, /network_markdown/);
  assert.match(source, /dom_markdown/);
  assert.match(source, /dom_text_fallback/);
});

test("all six platform results expose formal search query arrays", () => {
  assert.equal(
    (source.match(/searchQueries: searchQueriesFromDiagnostics\(queryDiagnostics, task\.question\)/g) || []).length,
    4
  );
  assert.match(source, /searchQueries: formalSearchQueries/);
  assert.match(source, /searchQueries: networkSearchQueries\.length \? networkSearchQueries : uiSearchQueries/);
});

test("popup shows search queries below the answer and above references", () => {
  const answerPosition = popupSource.indexOf('class="detail-value answer markdown-answer"');
  const queryPosition = popupSource.indexOf('class="detail-label query-label">查询词');
  const referencePosition = popupSource.indexOf('class="detail-label reference-label">引用');
  assert.ok(answerPosition >= 0 && answerPosition < queryPosition);
  assert.ok(queryPosition < referencePosition);
  assert.match(popupSource, /class="query-item"/);
  assert.doesNotMatch(popupSource, /searchQueries\.join\("、"\)/);
});

test("Yuanbao captures hintV2 prompts after the main answer", () => {
  assert.match(source, /isYuanbaoHintUrl\(url\)/);
  assert.match(source, /waitForYuanbaoHintPayload\(run, 5_000\)/);
  assert.match(source, /\.\.\.run\.payloads, \.\.\.run\.auxiliaryPayloads/);
});

test("Doubao DOM query fallback keeps page regex escaped and cannot fail the answer", () => {
  assert.match(source, /const summaryPattern = \/搜索\\\\s\*\\\\d\+/);
  assert.match(source, /extractDoubaoUiSearchText\(tab\.id\)\.catch/);
  assert.match(source, /extractUiReferences\(tab\.id, task\)\.catch/);
});

test("query diagnostics repair short mojibake fragments mixed with Chinese", () => {
  assert.match(source, /repairUtf8Mojibake\(candidate\.value, 1\)/);
  assert.match(source, /repairUtf8Mojibake\(query, 1\)/);
});

test("Doubao DOM fallback recovers headings from md-box-root", () => {
  assert.match(source, /"div\.md-box-root"/);
  assert.match(source, /isUsableNetworkMarkdown\(networkAnswer, domAnswer, domContent\.markdown\)/);
  assert.match(source, /hasBlockMarkdown\(domMarkdown\)/);
});

test("Doubao captcha waits for user verification and never saves the prompt as an answer", () => {
  const completionStart = source.indexOf("async function waitForCompletion(tabId, run)");
  const completionEnd = source.indexOf("async function extractDomAnswer", completionStart);
  const completion = source.slice(completionStart, completionEnd);
  assert.match(completion, /await checkDoubaoVerification\(run, "waiting_for_answer"\);/);
  assert.ok(
    completion.indexOf("checkDoubaoVerification") <
      completion.indexOf("isDoubaoCompletionReady")
  );
  assert.match(source, /async function readDoubaoVerificationState\(tabId\)/);
  assert.match(source, /doubao\.verification_required/);
  assert.match(source, /error\.code = "WAITING_LOGIN"/);
  assert.match(source, /await checkDoubaoVerification\(run, "before_result_save"\)/);
  assert.match(source, /compact\(markdownAnswer\) === compact\(task\.question\)/);
});

test("Doubao resets via the explicit new-chat control, never the reassigned shortcut", () => {
  const start = source.indexOf("async function ensureFreshDoubaoConversation");
  const end = source.indexOf("async function ensureFreshYuanbaoConversation", start);
  const body = source.slice(start, end);
  assert.match(body, /findDoubaoNewChatButton/);
  assert.match(body, /method: point \? "new_chat_button" : "navigate_fallback"/);
  assert.doesNotMatch(body, /Input\.dispatchKeyEvent/);
  assert.match(source, /normalize\(el\.innerText \|\| el\.textContent\) === "新对话"/);
});

test("Doubao switches the redesigned home screen back to chat mode before submitting", () => {
  const start = source.indexOf("async function runDoubaoTask");
  const end = source.indexOf("async function runYuanbaoTask", start);
  const body = source.slice(start, end);
  assert.match(body, /await ensureDoubaoChatMode\(tab\.id\)/);
  assert.match(source, /async function ensureDoubaoChatMode\(tabId\)/);
  assert.match(source, /normalize\(el\.innerText \|\| el\.textContent\) === "对话"/);
  assert.match(source, /未找到“对话”模式入口/);
});

test("Wenxin waits for the complete response body before extracting", () => {
  assert.match(source, /waitForWenxinNetworkPayload\(run, 10_000\)/);
  assert.match(source, /async function waitForWenxinNetworkPayload\(run, timeoutMs\)/);
});

test("Wenxin logs every query candidate field for precise diagnosis", () => {
  assert.match(source, /"wenxin\.query_diagnostics"/);
  assert.match(source, /observedRewriteQueries/);
  assert.match(source, /observedGlobalSearchQueries/);
  assert.match(source, /recommendedQuestions/);
});


test("all six platforms submit through one serial queue", () => {
  assert.equal(
    (source.match(/await withSubmissionQueue\(task, async \(\) => \{/g) || []).length,
    6
  );
  // Doubao has a second confirmation path for an already-clicked submission
  // that was paused for verification.
  assert.equal((source.match(/await waitForPlatformRequest\(tab, run\);/g) || []).length, 7);
  assert.match(source, /submission_queue\.waiting/);
  assert.match(source, /submission_queue\.acquired/);
  assert.match(source, /submission_queue\.released/);
});

test("platform bottlenecks do not hold the question-group scheduler", () => {
  assert.match(source, /const MAX_ACTIVE_BROWSER_OPERATIONS = 3;/);
  assert.match(source, /async function acquireBrowserOperationSlot/);
  assert.match(source, /async function withBrowserOperationSlot/);
  assert.match(source, /reason: "platform_tasks_dispatched"/);
  assert.match(source, /task\.platform === "deepseek"\) return runTask\(task\)/);
  assert.match(source, /releaseBrowserSlot = await acquireBrowserOperationSlot\(task\)/);
  assert.match(source, /if \(next\) \{[\s\S]*?activeBrowserOperations,[\s\S]*?next\.resolve\(\)/);
  assert.doesNotMatch(
    source,
    /if \(next\) \{\s*activeBrowserOperations \+= 1/
  );
});

test("question scheduler dispatches groups while browser operations stay capped", () => {
  assert.match(source, /const MAX_ACTIVE_QUESTION_GROUPS = 3;/);
  assert.match(source, /const MAX_ACTIVE_BROWSER_OPERATIONS = 3;/);
  assert.match(source, /\.then\(\(\) => enqueueQuestionGroup\(acceptedTasks\)\)/);
  assert.doesNotMatch(source, /acceptedTasks\.forEach\(enqueuePlatformTask\)/);
  assert.match(
    source,
    /activeQuestionGroups\.size < MAX_ACTIVE_QUESTION_GROUPS/
  );
  assert.match(source, /question_queue\.queued/);
  assert.match(source, /question_queue\.acquired/);
  assert.match(source, /question_queue\.released/);
  assert.match(source, /reason: "platform_tasks_dispatched"/);
  assert.doesNotMatch(source, /Promise\.allSettled\(platformRuns\)/);
  assert.match(source, /upsertQueuedQuestionGroupLocked/);
  assert.match(source, /persistQueuedState: false/);
});

test("debug logs are non-blocking and flushed in batches", () => {
  const collectorStart = source.indexOf("function collectorLog");
  const collectorEnd = source.indexOf("\nfunction scheduleDebugLogFlush", collectorStart);
  const collectorBody = source.slice(collectorStart, collectorEnd);
  const flushStart = source.indexOf("function flushDebugLogs");
  const flushEnd = source.indexOf("\nfunction clearDebugLogs", flushStart);
  const flushBody = source.slice(flushStart, flushEnd);
  assert.match(source, /const DEBUG_LOG_BATCH_SIZE = 100;/);
  assert.match(source, /const DEBUG_LOG_FLUSH_DELAY_MS = 250;/);
  assert.match(collectorBody, /pendingDebugLogs\.push\(entry\)/);
  assert.match(collectorBody, /return Promise\.resolve\(entry\)/);
  assert.doesNotMatch(collectorBody, /chrome\.storage\.local/);
  assert.match(flushBody, /\.\.\.logs, \.\.\.batch/);
  assert.match(source, /flushDebugLogs\(\)\.catch/);
});

test("high-frequency platform POST diagnostics are sampled", () => {
  assert.match(source, /run\.observedPostCount % 25 === 0/);
  assert.match(source, /first_each_25th_match_or_completion/);
});

test("fresh conversation verification accepts a late valid final snapshot", () => {
  assert.match(source, /const FRESH_CONVERSATION_STABLE_ROUNDS = 3;/);
  assert.match(source, /const DOUBAO_FRESH_CONVERSATION_TIMEOUT_MS = 30_000;/);
  assert.match(source, /const YUANBAO_FRESH_CONVERSATION_TIMEOUT_MS = 30_000;/);
  assert.match(
    source,
    /stableRounds >= FRESH_CONVERSATION_STABLE_ROUNDS/
  );
  assert.match(
    source,
    /if \(isFreshConversationSnapshot\(lastSnapshot, before\)\)[\s\S]*?timeout_final_snapshot/
  );
  assert.match(source, /timeout_without_empty_snapshot/);
  assert.match(source, /requiredStableRounds/);
});

test("Doubao waits for the redesigned input engine to hydrate", () => {
  const start = source.indexOf("async function ensureFreshDoubaoConversation");
  const end = source.indexOf("async function ensureDoubaoChatMode", start);
  const body = source.slice(start, end);
  assert.ok(source.includes(
    "doubao: \"#input-engine-container .tiptap.ProseMirror[contenteditable='true']"
  ));
  assert.match(body, /DOUBAO_FRESH_CONVERSATION_TIMEOUT_MS/);
  assert.match(
    body,
    /await navigateToFreshConversation\([\s\S]*?DOUBAO_FRESH_CONVERSATION_TIMEOUT_MS/
  );
});

test("Yuanbao allows slow accounts to mount the input before resetting again", () => {
  const start = source.indexOf("async function ensureFreshYuanbaoConversation");
  const end = source.indexOf("async function waitForYuanbaoInput", start);
  const body = source.slice(start, end);
  assert.match(body, /YUANBAO_FRESH_CONVERSATION_TIMEOUT_MS/);
  assert.match(
    body,
    /await navigateToFreshConversation\([\s\S]*?YUANBAO_FRESH_CONVERSATION_TIMEOUT_MS/
  );
});

test("Yuanbao reloads a verified blank page as well as an old chat to clear dialogs", async () => {
  const start = source.indexOf("async function ensureFreshYuanbaoConversation");
  const end = source.indexOf("async function waitForYuanbaoInput", start);
  const body = source.slice(start, end);
  assert.ok(start >= 0 && end > start);

  for (const before of [
    { canonicalFreshRoute: true, messageCount: 0, inputFound: true },
    { canonicalFreshRoute: false, messageCount: 1, inputFound: true }
  ]) {
    const navigations = [];
    const ensureFresh = runInNewContext(`${body}\nensureFreshYuanbaoConversation`, {
      readConversationSnapshot: async () => before,
      logConversationSnapshot: async () => {},
      navigateToFreshConversation: async (...args) => navigations.push(args),
      YUANBAO_URL: "https://yuanbao.tencent.com/",
      YUANBAO_FRESH_CONVERSATION_TIMEOUT_MS: 30_000
    });
    await ensureFresh(42);
    assert.deepEqual([...navigations[0]], [
      42, "yuanbao", "https://yuanbao.tencent.com/", before, 30_000,
      "conversation.reset_navigation"
    ]);
    assert.equal(navigations.length, 1);
  }
});

test("Yuanbao fresh-conversation verification supports the redesigned composer", () => {
  assert.match(
    source,
    /yuanbao: "div\.chat-input-editor textarea,[^"\n]*textarea,\[contenteditable\]:not\(\[contenteditable='false'\]\),\[role='textbox'\]"/
  );
});

test("Yuanbao keeps the redesigned Quill composer focused in background mode", () => {
  const start = source.indexOf("async function typeYuanbaoQuestion");
  const end = source.indexOf("async function ensureQuestionInputCleared", start);
  const body = source.slice(start, end);
  assert.match(body, /Emulation\.setFocusEmulationEnabled/);
  assert.match(body, /yuanbao\.input_focus_diagnostics/);
  assert.match(body, /documentHasFocus/);
  assert.match(body, /finally/);
});

test("waiting for answers happens after leaving the serial submission queue", () => {
  const doubaoStart = source.indexOf("async function runDoubaoTask");
  const doubaoSubmit = source.indexOf("async function submitDoubaoTask");
  const doubaoEnd = source.indexOf("async function runYuanbaoTask");
  const doubao = source.slice(doubaoStart, doubaoSubmit);
  const submission = source.slice(doubaoSubmit, doubaoEnd);
  assert.match(doubao, /await submitDoubaoTask[\s\S]*?\(\) => waitForCompletion/);
  assert.match(submission, /await withSubmissionQueue[\s\S]*?await waitForPlatformRequest/);
  const cases = [
    ["runYuanbaoTask", "waitForYuanbaoCompletion"],
    ["runKimiTask", "waitForKimiCompletion"],
    ["runDeepSeekTask", "waitForDeepSeekCompletion"],
    ["runWenxinTask", "waitForWenxinCompletion"],
    ["runQianwenTask", "waitForQianwenCompletion"]
  ];
  for (const [functionName, completionName] of cases) {
    const start = source.indexOf(`async function ${functionName}`);
    const end = source.indexOf("\nasync function ", start + 20);
    const body = source.slice(start, end);
    const queueStart = body.indexOf("await withSubmissionQueue(task");
    const submitConfirmed = body.indexOf("await waitForPlatformRequest(tab, run)");
    const answerWait = body.indexOf(`() => ${completionName}`);
    assert.ok(queueStart >= 0, `${functionName} should enter the submission queue`);
    assert.ok(
      submitConfirmed > queueStart,
      `${functionName} should confirm submission inside the queue`
    );
    assert.ok(
      answerWait > submitConfirmed,
      `${functionName} should wait for the answer after submission`
    );
  }
});

test("DeepSeek rate-limit waiting does not occupy the serial submission queue", () => {
  const start = source.indexOf("async function runDeepSeekTask");
  const end = source.indexOf("\nasync function ", start + 20);
  const body = source.slice(start, end);
  assert.ok(
    body.indexOf("await waitForDeepSeekSendWindow(task)") <
      body.indexOf("await withSubmissionQueue(task"),
    "DeepSeek should finish rate-limit waiting before entering the submission queue"
  );
});

test("DeepSeek rolling daily safety limit is forty confirmed sends", () => {
  assert.match(source, /const DEEPSEEK_MAX_SENDS_PER_DAY = 40;/);
  assert.match(source, /await recordDeepSeekSendAttempt\(task\);/);
});

test("confirmed submissions enter the parallel result queue with a receipt", () => {
  assert.equal(
    (source.match(/await withParallelResultQueue\(/g) || []).length,
    6
  );
  assert.match(source, /submission\.receipt_created/);
  assert.match(source, /submission\.receipt_confirmed/);
  assert.match(source, /result_queue\.started/);
  assert.match(source, /result_queue\.completed/);
  assert.match(source, /SUBMISSION_RECEIPTS_KEY/);
});

test("result failures reconcile the original conversation before any retry", () => {
  assert.match(
    source,
    /await reconcileSubmissionReceipt\(task, error, "parallel_result"\)/
  );
  assert.match(source, /historyQuestionFound/);
  assert.match(source, /historyConversationMatched/);
  assert.match(source, /autoResubmitEligible/);
  assert.match(source, /submission\.safe_retry_started/);
  assert.match(source, /result_queue\.recovered_from_history/);
});

test("exported diagnostics include submission receipts", () => {
  assert.match(source, /receipts/);
  assert.match(popupSource, /submissionReceipts: response\.receipts/);
});

test("Kimi and Wenxin allow ten minutes for slow background answers", () => {
  assert.match(source, /const KIMI_TASK_TIMEOUT_MS = 600_000;/);
  assert.match(source, /const WENXIN_TASK_TIMEOUT_MS = 600_000;/);
  assert.match(source, /waitForKimiCompletion[\s\S]*?KIMI_TASK_TIMEOUT_MS/);
  assert.match(source, /waitForWenxinCompletion[\s\S]*?WENXIN_TASK_TIMEOUT_MS/);
});

test("Kimi recognizes its current final action toolbar while Connect remains open", () => {
  const start = source.indexOf("async function waitForKimiCompletion");
  const end = source.indexOf("async function waitForKimiNetworkPayload", start);
  const body = source.slice(start, end);
  assert.match(body, /segment-assistant-actions svg\[name='Copy'\]/);
  assert.match(body, /segment-assistant-actions svg\[name='Refresh'\]/);
  assert.match(body, /segment-assistant-actions \.ref-action/);
  assert.match(body, /el\.getAttribute\("name"\)/);
  assert.match(body, /state\?\.finalUiVisible[\s\S]*?stableRounds >= 4/);
});

test("Wenxin timeout excludes suspended poll gaps and keeps post-stream grace", () => {
  assert.match(source, /const WENXIN_POST_STREAM_GRACE_MS = 120_000;/);
  assert.match(source, /const WENXIN_MAX_COUNTED_POLL_GAP_MS = 5_000;/);
  const start = source.indexOf("async function waitForWenxinCompletion");
  const end = source.indexOf("\nasync function extractWenxinDomAnswer", start);
  const body = source.slice(start, end);
  assert.match(body, /excludedSuspendedMs/);
  assert.match(body, /activeElapsedMs \+= countedPollGapMs/);
  assert.match(body, /completion\.poll_resumed/);
  assert.match(body, /completion\.post_stream_grace_started/);
  assert.match(
    body,
    /postStreamStartedAtActiveMs \+ WENXIN_POST_STREAM_GRACE_MS/
  );
  assert.match(body, /if \(activeElapsedMs >= activeTimeoutMs\) break;/);
  assert.doesNotMatch(body, /Date\.now\(\) < deadline/);
});

test("Wenxin uses complete SSE text and only falls back after a long DOM quiet period", () => {
  assert.match(source, /const WENXIN_DOM_QUIET_AFTER_STREAM_MS = 30_000;/);
  const start = source.indexOf("async function waitForWenxinCompletion");
  const end = source.indexOf("\nasync function extractWenxinDomAnswer", start);
  const body = source.slice(start, end);
  assert.match(body, /parseWenxinStreamPayloads\(run\.payloads\)/);
  assert.match(body, /reason: "network_complete_answer"/);
  assert.match(body, /reason: "post_stream_dom_quiet"/);
  assert.doesNotMatch(body, /reason: "network_stream_end"/);
  assert.match(source, /networkAnswerReliable: parsed\.reliableAnswer/);
});

test("Wenxin does not treat COMPLETE as rendered while the SSE or DOM is still growing", () => {
  assert.match(source, /data-chat-status/);
  assert.match(source, /data-status/);
  assert.match(source, /Network\.streamResourceContent/);
  assert.match(source, /method === "Network\.dataReceived"/);
  assert.match(source, /appendWenxinStreamChunk/);
  assert.match(source, /const parsedStream = run\.payloads\.length/);
  assert.match(source, /reason: "explicit_dom_long_quiet"/);
  assert.match(source, /answerQuietMs >= WENXIN_DOM_QUIET_WITH_PENDING_STREAM_MS/);
  assert.doesNotMatch(source, /reason: "explicit_dom_complete"/);
  assert.match(source, /qaStatus: state\?\.qaStatus/);
  assert.match(source, /answerStatus: state\?\.answerStatus/);
});

test("Wenxin verifies DOM stability before saving a fallback answer", () => {
  assert.match(source, /async function verifyWenxinFinalDomSnapshot/);
  assert.match(source, /answer\.final_verification/);
  assert.match(source, /WENXIN_FINAL_VERIFY_STABLE_ROUNDS/);
  assert.match(source, /selectWenxinAnswer\(/);
  assert.match(source, /initialSelection\.source === "network"/);
  assert.match(source, /answerSelectionReason: selection\.reason/);
});

test("Kimi and DeepSeek preserve usable network markdown instead of flattening DOM text", () => {
  for (const functionName of ["runKimiTask", "runDeepSeekTask"]) {
    const start = source.indexOf(`async function ${functionName}`);
    const end = source.indexOf("\nasync function ", start + 20);
    const body = source.slice(start, end);
    assert.match(body, /isUsableNetworkMarkdown\(\s*networkAnswer, domAnswer, domContent\.markdown\s*\)/);
    assert.match(body, /messageMarkdown: markdownAnswer/);
  }
  assert.doesNotMatch(source, /node\.delta\?\.content \?\? node\.content/);
});

test("Kimi and DeepSeek success messages use the final answer variable", () => {
  for (const [functionName, label] of [
    ["runKimiTask", "Kimi"],
    ["runDeepSeekTask", "DeepSeek"]
  ]) {
    const start = source.indexOf(`async function ${functionName}`);
    const end = source.indexOf("\nasync function ", start + 20);
    const body = source.slice(start, end);
    assert.match(body, new RegExp(`${label} 采集完成：回答 \\$\\{markdownAnswer\\.length\\} 字`));
    assert.doesNotMatch(body, /采集完成：回答 \$\{answer\.length\} 字/);
  }
});

test("Yuanbao always settles the DOM after a stream instead of accepting network prelude text", () => {
  const start = source.indexOf("async function waitForYuanbaoCompletion");
  const end = source.indexOf("\nasync function waitForYuanbaoNetworkPayload", start);
  const body = source.slice(start, end);
  assert.match(body, /parseYuanbaoPayloads\(run\.payloads\)\.answer/);
  assert.match(body, /compact\(networkAnswer\)\.length >= 20/);
  assert.match(body, /completion\.prelude_ignored/);
  assert.match(body, /completion\.stream_settling/);
  assert.match(body, /!isYuanbaoResponsePending\(run\)/);
  assert.doesNotMatch(body, /if \(compact\(networkAnswer\)\.length >= 20\) return;/);
  assert.doesNotMatch(body, /if \(run\.streamEnded\) return;/);
});

test("Wenxin merges every markdown block from the latest answer", () => {
  const start = source.indexOf("async function readWenxinDomSnapshot");
  const end = source.indexOf("\nasync function ", start + 20);
  const body = source.slice(start, end);
  assert.ok(start >= 0, "Wenxin DOM snapshot helper should exist");
  assert.match(body, /querySelectorAll\("\.ai-entry"\)/);
  assert.match(body, /\.ai-entry-block\.ai-markdown \.marklang/);
  assert.match(body, /blocks\.join\("\\\\n\\\\n"\)/);
  assert.doesNotMatch(body, /\.sort\(/);
  assert.match(body, /blockCount: blocks\.length/);
  assert.match(body, /blockLengths: blocks\.map/);
  assert.match(body, /!el\.closest\("\.ai-thinking-steps"\)/);
  assert.match(source, /waitForWenxinCompletion[\s\S]*?readWenxinDomSnapshot\(tabId\)/);
  assert.match(
    source,
    /const networkPending = run\.completionSeen[\s\S]*?!run\.responseFinished[\s\S]*?!run\.streamEnded/
  );
  assert.match(source, /answer\.extracted[\s\S]*?domBlockLengths/);
});

test("retrying all failed platforms creates one question-level task", () => {
  const start = popupSource.indexOf('$("retryFailed").addEventListener');
  const body = popupSource.slice(start);
  assert.match(body, /buildHistoryRetryTask\(item, failedPlatforms\)/);
  assert.match(body, /retryableHistoryPlatforms\(item\)/);
  assert.doesNotMatch(body, /Promise\.all\(failedPlatforms\.map/);
});


