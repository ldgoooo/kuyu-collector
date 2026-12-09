import {
  mergePlatformNames,
  retainTaskHistory,
  resolveGroupedTaskStatus,
  resolveHistoryPlatforms,
  resolveTaskGroupPlatforms
} from "./history-platforms.mjs";
import {
  classifySubmissionRequest,
  isSubmissionTabActive
} from "./submission-policy.mjs";
import {
  hasWenxinStreamEnd,
  parseWenxinStreamPayloads,
  selectWenxinAnswer
} from "./wenxin-stream.mjs";
import { domElementToMarkdown } from "./dom-markdown.mjs";
import {
  getDoubaoVerificationSignal,
  hasDoubaoResponseEnd,
  hasDoubaoStreamError,
  isDoubaoCompletionReady,
  isDoubaoNetworkAnswerClearlyLonger,
  scanDoubaoVerificationPage
} from "./doubao-completion.mjs";
import { parseKimiResponsePayloads } from "./kimi-response.mjs";
import { normalizeYuanbaoContent } from "./yuanbao-content.mjs";
import { yuanbaoInteractiveCardDetails } from "./yuanbao-interaction.mjs";
import {
  isQianwenAnswerContaminated,
  isQianwenAnswerPrelude,
  isQianwenRefusalResponse,
  QianwenRefusalResponseError,
  selectQianwenAnswerCandidate,
  selectQianwenFinalAnswer
} from "./qianwen-response.mjs";
import {
  extractDoubaoQueriesFromText,
  extractQueryDiagnostics,
  extractWenxinSearchQueryFromUrl,
  filterSearchQueries,
  searchQueriesFromDiagnostics
} from "./query-diagnostics.mjs";

const DOUBAO_URL = "https://www.doubao.com/chat/";
const YUANBAO_URL = "https://yuanbao.tencent.com/";
const KIMI_URL = "https://www.kimi.com/";
const DEEPSEEK_URL = "https://chat.deepseek.com/";
const WENXIN_URL = "https://chat.baidu.com/?enter_type=sidebar_dialog";
const QIANWEN_URL = "https://www.qianwen.com/chat";
const COMPLETION_PATH = "/chat/completion";
const TASK_TIMEOUT_MS = 180_000;
const QIANWEN_POST_STREAM_DOM_GRACE_MS = 60_000;
const KIMI_TASK_TIMEOUT_MS = 600_000;
const WENXIN_TASK_TIMEOUT_MS = 600_000;
const WENXIN_POST_STREAM_GRACE_MS = 120_000;
const WENXIN_MAX_COUNTED_POLL_GAP_MS = 5_000;
const WENXIN_DOM_QUIET_AFTER_STREAM_MS = 30_000;
const WENXIN_DOM_QUIET_WITH_PENDING_STREAM_MS = 60_000;
const WENXIN_FINAL_VERIFY_INTERVAL_MS = 3_000;
const WENXIN_FINAL_VERIFY_STABLE_ROUNDS = 2;
const WENXIN_FINAL_VERIFY_TIMEOUT_MS = 30_000;
const POLL_MS = 800;
const FRESH_CONVERSATION_STABLE_ROUNDS = 3;
// 豆包新版 /chat 首屏会先渲染路由外壳，再异步挂载 input engine；8 秒不足以覆盖
// 网络较慢或首开时的 hydration，不能误判为没有登录或无法新建会话。
const DOUBAO_FRESH_CONVERSATION_TIMEOUT_MS = 30_000;
const DOUBAO_VERIFICATION_OVERLAY_GRACE_MS = 2_500;
const YUANBAO_POST_STREAM_DOM_GRACE_MS = 12_000;
const YUANBAO_ANSWER_SELECTOR = "div.hyc-content-md-done:not(" +
  ".hyc-component-deep-search-agent__think *, " +
  ".hyc-component-deep-search-agent__think-container *)";
// 元宝部分账号首次打开新会话时会先恢复页面状态，输入框可能在 8 秒后才挂载。
const YUANBAO_FRESH_CONVERSATION_TIMEOUT_MS = 30_000;
const DEBUG_LOG_KEY = "collectorDebugLogs";
const MAX_DEBUG_LOGS = 5000;
const DEBUG_LOG_FLUSH_DELAY_MS = 250;
const DEBUG_LOG_BATCH_SIZE = 100;
const SUBMISSION_RECEIPTS_KEY = "collectorSubmissionReceipts";
const MAX_SUBMISSION_RECEIPTS = 500;
const COLLECTOR_WINDOW_KEY = "collectorWindowId";
const COLLECTOR_UI_WINDOW_KEY = "collectorUiWindowId";
const COLLECTOR_SETTINGS_KEY = "collectorSettings";
const PLATFORM_SAFETY_KEY = "collectorPlatformSafety";
const DEEPSEEK_MIN_SEND_INTERVAL_MS = 2 * 60 * 1000;
const DEEPSEEK_MAX_SEND_INTERVAL_MS = 4 * 60 * 1000;
// 前 30 次发送保持正常节奏；达到后才启用随机间隔。
const DEEPSEEK_SLOWDOWN_AFTER_DAILY_SENDS = 30;
const DEEPSEEK_MAX_SENDS_PER_HOUR = 20;
const DEEPSEEK_MAX_SENDS_PER_DAY = 40;
// 千问的固定拒答通常是短时风控或限频信号。与其在同一账号上连续重试，
// 保持稳定发送节奏；一旦命中拒答则暂停后续请求，等待人工或稍后重试。
const QIANWEN_MIN_SEND_INTERVAL_MS = 60 * 1000;
const QIANWEN_REFUSAL_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_ACTIVE_QUESTION_GROUPS = 3;
const MAX_ACTIVE_BROWSER_OPERATIONS = 3;
const DEEPSEEK_RATE_WINDOW_MS = 60 * 60 * 1000;
const DEEPSEEK_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEEPSEEK_RATE_LIMIT_PAUSE_MS = 60 * 60 * 1000;
const DOM_ELEMENT_TO_MARKDOWN_SOURCE = domElementToMarkdown.toString();

async function getDeepSeekDailyLimit() {
  try {
    const stored = await chrome.storage.local.get(COLLECTOR_SETTINGS_KEY);
    const configured = Number(stored[COLLECTOR_SETTINGS_KEY]?.deepseekDailyLimit);
    return Number.isFinite(configured) && configured >= 1
      ? Math.min(10_000, Math.floor(configured))
      : DEEPSEEK_MAX_SENDS_PER_DAY;
  } catch {
    return DEEPSEEK_MAX_SENDS_PER_DAY;
  }
}

function collectorRuntimeMetadata() {
  const manifest = chrome.runtime.getManifest();
  return {
    extension_id: chrome.runtime.id,
    extension_name: manifest.name,
    extension_version: manifest.version,
    manifest_version: manifest.manifest_version,
    minimum_chrome_version: manifest.minimum_chrome_version || null,
    user_agent: globalThis.navigator?.userAgent || "",
    language: globalThis.navigator?.language || "",
    platform: globalThis.navigator?.platform || ""
  };
}

const activeRuns = new Map();
const platformQueues = new Map();
const pendingTaskKeys = new Set();
const pendingQuestionGroups = [];
const activeQuestionGroups = new Map();
const browserOperationWaiters = [];
let activeBrowserOperations = 0;
const platformTabs = new Map();
let collectorWindowId = null;
let collectorWindowPromise = null;
let historyWriteQueue = Promise.resolve();
let debugLogWriteQueue = Promise.resolve();
let pendingDebugLogs = [];
let debugLogFlushTimer = null;
let submissionReceiptWriteQueue = Promise.resolve();
let platformSafetyWriteQueue = Promise.resolve();
let serialBrowserQueue = Promise.resolve();
let serialBrowserWaiting = 0;
let questionGroupPumpScheduled = false;
const parallelResultRuns = new Map();
const attentionTabs = new Map();
const startupRecovery = recoverInterruptedTasks();

chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  const run = activeRuns.get(tabId);
  if (run) {
    void collectorLog(run.task, "tab.removed", {
      tabId,
      windowId: removeInfo?.windowId || null,
      isWindowClosing: Boolean(removeInfo?.isWindowClosing)
    }, "error");
  }
  for (const [platform, cachedTabId] of platformTabs.entries()) {
    if (cachedTabId === tabId) platformTabs.delete(platform);
  }
  activeRuns.delete(tabId);
});

chrome.windows.onRemoved.addListener((windowId) => {
  for (const run of activeRuns.values()) {
    if (run.windowId === windowId) {
      void collectorLog(run.task, "window.removed", {
        windowId,
        tabId: run.tabId
      }, "error");
    }
  }
  if (collectorWindowId === windowId) {
    collectorWindowId = null;
    platformTabs.clear();
    void chrome.storage.session.remove(COLLECTOR_WINDOW_KEY);
  }
  void chrome.storage.session.get(COLLECTOR_UI_WINDOW_KEY).then((stored) => {
    if (Number(stored[COLLECTOR_UI_WINDOW_KEY]) === windowId) {
      return chrome.storage.session.remove(COLLECTOR_UI_WINDOW_KEY);
    }
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const run = activeRuns.get(source.tabId);
  if (!run) return;
  void collectorLog(run.task, "debugger.detached", {
    tabId: source.tabId,
    reason
  }, reason === "target_closed" ? "warn" : "error");
});

chrome.action.onClicked.addListener(() => {
  void openCollectorUiWindow();
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  const tabId = attentionTabs.get(notificationId);
  if (!tabId) return;
  try {
    await activateTabById(tabId);
  } catch {
    // 标签页已关闭时无需继续定位。
  }
});

async function openCollectorUiWindow() {
  const stored = await chrome.storage.session.get(COLLECTOR_UI_WINDOW_KEY);
  const existingWindowId = Number(stored[COLLECTOR_UI_WINDOW_KEY]) || null;
  if (existingWindowId != null) {
    try {
      await chrome.windows.update(existingWindowId, { focused: true });
      return;
    } catch {
      await chrome.storage.session.remove(COLLECTOR_UI_WINDOW_KEY);
    }
  }
  const currentWindow = await chrome.windows.getLastFocused();
  const width = Math.min(1280, currentWindow.width || 1280);
  const height = currentWindow.height || 900;
  const left = (currentWindow.left || 0) + Math.max(0, (currentWindow.width || width) - width);
  const collectorUiWindow = await chrome.windows.create({
    url: chrome.runtime.getURL("popup.html"),
    type: "popup",
    focused: true,
    width,
    height,
    left,
    top: currentWindow.top || 0
  });
  await chrome.storage.session.set({
    [COLLECTOR_UI_WINDOW_KEY]: collectorUiWindow.id
  });
}

function isCollectorUiSender(sender) {
  return sender?.id === chrome.runtime.id &&
    typeof sender.url === "string" &&
    sender.url.startsWith(chrome.runtime.getURL(""));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isCollectorUiSender(sender)) {
    sendResponse({ ok: false, error: "请从酷鱼采集器界面操作" });
    return false;
  }
  return handleMessage(message, sendResponse);
});

function handleMessage(message, sendResponse) {
  if (message?.type === "GET_PLATFORM_SAFETY") {
    platformSafetyWriteQueue
      .catch(() => {})
      .then(() => chrome.storage.local.get(PLATFORM_SAFETY_KEY))
      .then((stored) => sendResponse({
        ok: true,
        safety: stored[PLATFORM_SAFETY_KEY] || {}
      }))
      .catch((error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }));
    return true;
  }
  if (message?.type === "RESUME_PLATFORM") {
    const platform = String(message.platform || "").toLowerCase();
    if (platform !== "deepseek") {
      sendResponse({ ok: false, error: `暂不支持解除 ${platform || "未知平台"} 的安全暂停` });
      return false;
    }
    mutatePlatformSafety((state) => {
      const current = state.deepseek || {};
      state.deepseek = {
        ...current,
        manualPaused: false,
        pausedUntil: 0,
        pauseReason: null,
        resumedAt: Date.now()
      };
      return state.deepseek;
    }).then((safety) => sendResponse({ ok: true, safety }))
      .catch((error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }));
    return true;
  }
  if (message?.type === "GET_LOGS") {
    Promise.all([
      flushDebugLogs().catch(() => {}),
      submissionReceiptWriteQueue.catch(() => {})
    ])
      .then(() => chrome.storage.local.get([
        DEBUG_LOG_KEY,
        SUBMISSION_RECEIPTS_KEY
      ]))
      .then((stored) => {
        const taskId = String(message.taskId || "");
        const parentId = String(message.parentId || "");
        const platform = String(message.platform || "").toLowerCase();
        const logs = (stored[DEBUG_LOG_KEY] || []).filter((entry) =>
          (!taskId || entry.taskId === taskId) &&
          (!parentId || entry.parentId === parentId) &&
          (!platform || entry.platform === platform)
        );
        const allReceipts = Array.isArray(stored[SUBMISSION_RECEIPTS_KEY])
          ? stored[SUBMISSION_RECEIPTS_KEY]
          : [];
        const receipts = allReceipts.filter((receipt) =>
          (!taskId || receipt.taskId === taskId) &&
          (!parentId || receipt.parentId === parentId) &&
          (!platform || receipt.platform === platform)
        );
        sendResponse({
          ok: true,
          extension: collectorRuntimeMetadata(),
          logs,
          receipts
        });
      });
    return true;
  }
  if (message?.type === "CLEAR_LOGS") {
    clearDebugLogs()
      .then(() => chrome.storage.local.set({
        [SUBMISSION_RECEIPTS_KEY]: []
      }))
      .then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message?.type === "GET_STATE") {
    chrome.storage.local.get(["collectorState", "collectorHistory"])
      .then(({ collectorState, collectorHistory }) => {
        sendResponse({
          ok: true,
          state: collectorState || null,
          tasks: collectorHistory || []
        });
    });
    return true;
  }
  if (message?.type !== "START_TASK") return false;
  chrome.action.setBadgeText({ text: "" }).catch(() => {});
  const task = message.task;
  const rawPlatforms = Array.isArray(task?.platform)
    ? task.platform
    : (Array.isArray(task?.platforms) ? task.platforms : [task?.platform]);
  const requestedPlatforms = [...new Set(rawPlatforms
    .map((value) => {
      const platform = String(value || "").toLowerCase();
      return platform === "qwen" ? "qianwen" : platform;
    })
    .filter(Boolean))];
  const unsupported = requestedPlatforms.filter((platform) =>
    !["doubao", "yuanbao", "kimi", "deepseek", "wenxin", "qianwen"].includes(platform)
  );
  if (!task || !requestedPlatforms.length || unsupported.length) {
    sendResponse({
      accepted: false,
      error: unsupported.length
        ? `暂不支持平台：${unsupported.join(", ")}`
        : "至少指定一个平台"
    });
    return false;
  }
  if (!String(task.question || "").trim()) {
    sendResponse({ accepted: false, error: "问题不能为空" });
    return false;
  }
  // All selected platforms enter the queue. Account limits are checked when
  // executing the task, so a backlog never silently drops a platform.
  const platforms = requestedPlatforms;
  const parentId = task.parentId || task.id || `web-${Date.now()}`;
  const groupPlatforms = resolveTaskGroupPlatforms(task.groupPlatforms, platforms);
  const tasks = platforms.map((platform) => ({
    ...task,
    id: platforms.length === 1
      ? (task.id || parentId)
      : `${parentId}:${platform}`,
    parentId,
    groupPlatforms,
    platform,
    forceQianwenProbe: Boolean(task.userInitiatedRetry && platform === "qianwen"),
    question: String(task.question).trim()
  }));
  const acceptedTasks = tasks.filter((item) => {
    const queueKey = taskQueueKey(item);
    if (pendingTaskKeys.has(queueKey)) {
      void collectorLog(item, "task.duplicate_ignored", {
        queueKey,
        reason: "same_parent_and_platform_already_pending"
      }, "warn");
      return false;
    }
    pendingTaskKeys.add(queueKey);
    return true;
  });
  acceptedTasks.forEach((item) => {
    void collectorLog(item, "task.accepted", {
      requestedPlatforms,
      admittedPlatforms: platforms,
      skippedPlatforms: [],
      executionSize: platforms.length,
      groupPlatforms,
      groupSize: groupPlatforms.length,
      queuedBehindSamePlatform: platformQueues.has(item.platform),
      batchId: item.batchId || null,
      batchIndex: Number(item.batchIndex || 0) || null,
      batchSize: Number(item.batchSize || 0) || null,
      runtime: collectorRuntimeMetadata()
    });
  });
  startupRecovery
    .catch(() => {})
    .then(() => enqueueQuestionGroup(acceptedTasks));
  sendResponse({
    accepted: true,
    taskId: parentId,
    taskIds: tasks.map((item) => item.id),
    platforms,
    requestedPlatforms,
    skippedPlatforms: [],
    warning: null,
    alreadyQueued: acceptedTasks.length === 0,
    ignoredTaskIds: tasks
      .filter((item) => !acceptedTasks.includes(item))
      .map((item) => item.id)
  });
  return false;
}

async function recoverInterruptedTasks() {
  const stored = await chrome.storage.local.get(["collectorHistory", "collectorState"]);
  const history = Array.isArray(stored.collectorHistory) ? stored.collectorHistory : [];
  const now = new Date().toISOString();
  let changed = false;
  const recoveredHistory = history.map((entry) => {
    if (!entry?.children) return entry;
    let entryChanged = false;
    const children = Object.fromEntries(Object.entries(entry.children).map(([platform, child]) => {
      if (!child?.verificationPending && !["running", "queued"].includes(child?.status)) {
        return [platform, child];
      }
      changed = true;
      entryChanged = true;
      if (child.verificationPending) return [platform, recoverInterruptedVerification(child, now)];
      const error = "插件后台已重新启动，上次采集任务已中断，请重试";
      return [platform, {
        ...child,
        status: "failed",
        message: "采集失败",
        error,
        result: child.result ? {
          ...child.result,
          status: "failed",
          errorMessage: error,
          finished_at: now
        } : null,
        updatedAt: now
      }];
    }));
    const platforms = resolveHistoryPlatforms({
      previousPlatforms: entry.platforms,
      childPlatforms: Object.keys(children)
    });
    const statuses = platforms.map((platform) => children[platform]?.status || "idle");
    const status = resolveGroupedTaskStatus(statuses);
    if (status !== entry.status) changed = true;
    return {
      ...entry,
      children,
      status,
      message: `${statuses.filter((status) =>
        status === "success" || status === "failed"
      ).length}/${platforms.length} 个平台已完成`,
      updatedAt: entryChanged ? now : entry.updatedAt
    };
  });
  const updates = {};
  if (changed) updates.collectorHistory = recoveredHistory;
  if (stored.collectorState?.verificationPending) {
    updates.collectorState = recoverInterruptedVerification(stored.collectorState, now);
  } else if (["running", "queued"].includes(stored.collectorState?.status)) {
    const error = "插件后台已重新启动，上次采集任务已中断，请重试";
    updates.collectorState = {
      ...stored.collectorState,
      status: "failed",
      message: "采集失败",
      error
    };
  }
  if (Object.keys(updates).length) await chrome.storage.local.set(updates);
}

function recoverInterruptedVerification(state, updatedAt) {
  const error = doubaoVerificationRetry("插件后台已重新启动，请检查豆包验证状态后重试");
  return {
    ...state,
    verificationPending: false,
    message: error.waitingMessage,
    error: error.message,
    updatedAt
  };
}

function enqueueQuestionGroup(tasks) {
  if (!tasks.length) return;
  const parentId = tasks[0].parentId || tasks[0].id;
  const queuedAt = Date.now();
  const queuedBehindCapacity = activeQuestionGroups.size >= MAX_ACTIVE_QUESTION_GROUPS ||
    pendingQuestionGroups.length > 0;
  const group = {
    parentId,
    tasks,
    queuedAt
  };
  pendingQuestionGroups.push(group);
  void collectorLog(tasks[0], "question_queue.queued", {
    parentId,
    platformCount: tasks.length,
    platforms: tasks.map((task) => task.platform),
    activeQuestionCount: activeQuestionGroups.size,
    queuedQuestionCount: pendingQuestionGroups.length,
    maxActiveQuestions: MAX_ACTIVE_QUESTION_GROUPS,
    queuedBehindCapacity
  });
  void upsertQueuedQuestionGroup(
    tasks,
    queuedBehindCapacity
      ? "排队中，等待问题调度名额"
      : "已进入问题调度队列"
  ).catch((error) => {
    void collectorLog(tasks[0], "question_queue.history_write_failed", {
      parentId,
      error: error instanceof Error ? error.message : String(error)
    }, "warn");
  });
  scheduleQuestionGroupPump();
}

function scheduleQuestionGroupPump() {
  if (questionGroupPumpScheduled) return;
  questionGroupPumpScheduled = true;
  queueMicrotask(() => {
    questionGroupPumpScheduled = false;
    pumpQuestionGroups();
  });
}

function pumpQuestionGroups() {
  while (activeQuestionGroups.size < MAX_ACTIVE_QUESTION_GROUPS &&
         pendingQuestionGroups.length > 0) {
    const group = pendingQuestionGroups.shift();
    if (!group) break;
    const startedAt = Date.now();
    activeQuestionGroups.set(group.parentId, {
      ...group,
      startedAt
    });
    void collectorLog(group.tasks[0], "question_queue.acquired", {
      parentId: group.parentId,
      waitedMs: startedAt - group.queuedAt,
      platformCount: group.tasks.length,
      activeQuestionCount: activeQuestionGroups.size,
      queuedQuestionCount: pendingQuestionGroups.length,
      maxActiveQuestions: MAX_ACTIVE_QUESTION_GROUPS
    });
    group.tasks.forEach((task) => enqueuePlatformTask(task, {
      persistQueuedState: false
    }));
    // 问题组只负责派发平台任务，不等待最慢平台完成。
    // 实际资源由全局浏览器操作槽位和各平台队列共同控制。
    activeQuestionGroups.delete(group.parentId);
    void collectorLog(group.tasks[0], "question_queue.released", {
      parentId: group.parentId,
      heldMs: Date.now() - startedAt,
      platformCount: group.tasks.length,
      activeQuestionCount: activeQuestionGroups.size,
      queuedQuestionCount: pendingQuestionGroups.length,
      maxActiveQuestions: MAX_ACTIVE_QUESTION_GROUPS,
      reason: "platform_tasks_dispatched"
    });
    // 继续派发等待中的问题组；平台队列和全局槽位负责实际背压。
    scheduleQuestionGroupPump();
  }
}

async function acquireBrowserOperationSlot(task) {
  if (activeBrowserOperations < MAX_ACTIVE_BROWSER_OPERATIONS) {
    activeBrowserOperations += 1;
    void collectorLog(task, "browser_operation.acquired", {
      activeBrowserOperations,
      maxActiveBrowserOperations: MAX_ACTIVE_BROWSER_OPERATIONS,
      waitedMs: 0
    });
    return () => releaseBrowserOperationSlot(task);
  }

  const queuedAt = Date.now();
  await new Promise((resolve) => {
    browserOperationWaiters.push({ task, queuedAt, resolve });
    void collectorLog(task, "browser_operation.queued", {
      activeBrowserOperations,
      maxActiveBrowserOperations: MAX_ACTIVE_BROWSER_OPERATIONS,
      queuedOperationCount: browserOperationWaiters.length
    });
  });
  return () => releaseBrowserOperationSlot(task);
}

function releaseBrowserOperationSlot(task) {
  const next = browserOperationWaiters.shift();
  if (next) {
    // 当前释放的槽位直接交给下一个等待任务，活跃计数保持不变。
    void collectorLog(next.task, "browser_operation.acquired", {
      activeBrowserOperations,
      maxActiveBrowserOperations: MAX_ACTIVE_BROWSER_OPERATIONS,
      waitedMs: Date.now() - next.queuedAt
    });
    next.resolve();
    return;
  }
  activeBrowserOperations = Math.max(0, activeBrowserOperations - 1);
  void collectorLog(task, "browser_operation.released", {
    activeBrowserOperations,
    maxActiveBrowserOperations: MAX_ACTIVE_BROWSER_OPERATIONS
  });
}

async function withBrowserOperationSlot(task, work) {
  const release = await acquireBrowserOperationSlot(task);
  try {
    return await work();
  } finally {
    release();
  }
}

function upsertQueuedQuestionGroup(tasks, message) {
  historyWriteQueue = historyWriteQueue
    .catch(() => {})
    .then(() => upsertQueuedQuestionGroupLocked(tasks, message));
  return historyWriteQueue;
}

async function upsertQueuedQuestionGroupLocked(tasks, message) {
  if (!tasks.length) return;
  const { collectorHistory = [] } = await chrome.storage.local.get("collectorHistory");
  const parentId = tasks[0].parentId || tasks[0].id;
  const matchingEntries = collectorHistory.filter((item) =>
    item.id === parentId || item.task?.id === parentId || item.task?.parentId === parentId
  );
  const previous = matchingEntries[0];
  const now = new Date().toISOString();
  const children = {
    ...(previous?.children || {})
  };
  for (const task of tasks) {
    children[task.platform] = {
      status: "queued",
      message,
      task: publicTask(task),
      result: null,
      error: null,
      updatedAt: now
    };
  }
  const platforms = resolveHistoryPlatforms({
    previousPlatforms: previous?.platforms,
    taskGroupPlatforms: tasks[0].groupPlatforms,
    childPlatforms: Object.keys(children),
    currentPlatform: tasks[0].platform
  });
  const childStates = platforms.map((platform) => children[platform]?.status || "idle");
  const completedCount = childStates.filter((status) =>
    status === "success" || status === "failed"
  ).length;
  const entry = {
    id: parentId,
    question: tasks[0].question || previous?.question || "",
    platforms,
    status: resolveGroupedTaskStatus(childStates),
    message: `${completedCount}/${platforms.length} 个平台已完成`,
    children,
    createdAt: previous?.createdAt || now,
    updatedAt: now
  };
  const next = retainTaskHistory([
    entry,
    ...collectorHistory.filter((item) =>
      item.id !== parentId && item.task?.id !== parentId && item.task?.parentId !== parentId
    )
  ]);
  await chrome.storage.local.set({ collectorHistory: next });
}

function enqueuePlatformTask(task, options = {}) {
  const queueKey = taskQueueKey(task);
  const previous = platformQueues.get(task.platform) || Promise.resolve();
  const queuedBehindSamePlatform = platformQueues.has(task.platform);
  void collectorLog(task, "task.queued", {
    queuedBehindSamePlatform,
    activePlatformRuns: [...activeRuns.values()].map((run) => run.task.platform)
  });
  if (options.persistQueuedState !== false) {
    const queuedState = {
      status: "queued",
      message: queuedBehindSamePlatform ? "排队中，等待该平台上一条任务完成" : "已进入采集队列",
      task: publicTask(task),
      result: null,
      error: null
    };
    void chrome.storage.local.set({ collectorState: queuedState });
    void upsertHistory(queuedState);
  }
  const queued = previous
    .catch(() => {})
    .then(async () => {
      void collectorLog(task, "task.started", {
        activePlatformRuns: [...activeRuns.values()].map((run) => run.task.platform)
      });
      if (task.platform === "deepseek") return runTask(task);
      // 在获取浏览器操作槽位前等待，避免一个千问冷却任务占住其它平台的槽位。
      if (task.platform === "qianwen" && !task.forceQianwenProbe) {
        await waitForQianwenSendWindow(task);
      }
      return withBrowserOperationSlot(task, () => runTask(task));
    })
    .catch((error) => finishFailed(task, error));
  platformQueues.set(task.platform, queued);
  queued.then(
    () => {
      if (platformQueues.get(task.platform) === queued) platformQueues.delete(task.platform);
      pendingTaskKeys.delete(queueKey);
    },
    () => {
      if (platformQueues.get(task.platform) === queued) platformQueues.delete(task.platform);
      pendingTaskKeys.delete(queueKey);
    }
  );
  return queued;
}

function taskQueueKey(task = {}) {
  return `${task.parentId || task.id || "unknown"}:${task.platform || "unknown"}`;
}

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  const run = activeRuns.get(source.tabId);
  if (!run) return;
  if (method === "Network.requestWillBeSent") {
    const url = params?.request?.url || "";
    const requestMethod = String(params?.request?.method || "").toUpperCase();
    const wenxinSearchQuery = run.task.platform === "wenxin" &&
      run.acceptCompletionEvents && requestMethod === "GET"
      ? extractWenxinSearchQueryFromUrl(url)
      : "";
    if (wenxinSearchQuery) {
      run.wenxinSearchQueries ||= [];
      if (!run.wenxinSearchQueries.includes(wenxinSearchQuery)) {
        run.wenxinSearchQueries.push(wenxinSearchQuery);
      }
      void collectorLog(run.task, "wenxin.search_request", {
        tabId: source.tabId,
        requestId: params.requestId,
        query: wenxinSearchQuery,
        observedQueryCount: run.wenxinSearchQueries.length
      });
    }
    const configuredCompletionUrl = isPlatformCompletionUrl(run.task.platform, url);
    const inspectPlatformPost = isSubmissionDiagnosticPlatform(run.task.platform) &&
      run.acceptCompletionEvents && requestMethod === "POST";
    if (!configuredCompletionUrl && !inspectPlatformPost) return;

    if (!run.acceptCompletionEvents) {
      if (configuredCompletionUrl && !run.preSubmitRequestLogged) {
        run.preSubmitRequestLogged = true;
        void collectorLog(run.task, "network.ignored_before_submit", {
          tabId: source.tabId,
          url: sanitizeLogUrl(url),
          method: requestMethod
        }, "warn");
      }
      return;
    }

    let postData = String(params?.request?.postData || "");
    if (!postData && params?.request?.hasPostData) {
      try {
        const requestBody = await command(source.tabId, "Network.getRequestPostData", {
          requestId: params.requestId
        });
        postData = String(requestBody?.postData || "");
      } catch (error) {
        void collectorLog(run.task, "network.request_body_unavailable", {
          tabId: source.tabId,
          url: sanitizeLogUrl(url),
          method: requestMethod,
          requestId: params.requestId,
          error: error instanceof Error ? error.message : String(error)
        }, "warn");
      }
    }
    const questionMatched = postData
      ? requestBodyContainsQuestion(postData, run.task.question)
      : false;
    const headers = params?.request?.headers || {};
    const contentTypeEntry = Object.entries(headers).find(([name]) =>
      String(name).toLowerCase() === "content-type"
    );
    const contentType = String(contentTypeEntry?.[1] || "");

    if (inspectPlatformPost) {
      run.observedPostCount = Number(run.observedPostCount || 0) + 1;
      if (questionMatched) {
        run.questionMatchedPostCount = Number(run.questionMatchedPostCount || 0) + 1;
      }
      const shouldLogObservedPost = run.observedPostCount === 1 ||
        run.observedPostCount % 25 === 0 ||
        questionMatched ||
        configuredCompletionUrl;
      if (shouldLogObservedPost) {
        void collectorLog(run.task, `${run.task.platform}.network_post_observed`, {
          tabId: source.tabId,
          url: sanitizeLogUrl(url),
          requestId: params.requestId,
          method: requestMethod,
          configuredCompletionUrl,
          hasPostData: Boolean(params?.request?.hasPostData || postData),
          postDataLength: postData.length,
          questionMatched,
          contentType,
          resourceType: params?.type || "",
          initiatorType: params?.initiator?.type || "",
          observedPostCount: run.observedPostCount,
          questionMatchedPostCount: run.questionMatchedPostCount,
          samplingRule: "first_each_25th_match_or_completion"
        });
      }
    }

    const matchedByQuestionFallback = isSubmissionDiagnosticPlatform(run.task.platform) &&
      requestMethod === "POST" && questionMatched &&
      isPlatformSiteUrl(run.task.platform, url);
    if (!configuredCompletionUrl && !matchedByQuestionFallback) return;
    const bindingSource = classifySubmissionRequest({
      platform: run.task.platform,
      url,
      method: requestMethod,
      contentType,
      configuredCompletionUrl,
      questionMatched
    });
    if (!bindingSource) {
      void collectorLog(run.task, "network.ignored_unbound_request", {
        tabId: source.tabId,
        url: sanitizeLogUrl(url),
        method: requestMethod,
        requestId: params.requestId,
        configuredCompletionUrl,
        contentType,
        postDataLength: postData.length,
        questionMatched
      }, "warn");
      return;
    }
    run.completionSeen = true;
    run.completionUrls.push(url);
    run.submissionRequestIds.add(params.requestId);
    run.submissionBindingSources.set(params.requestId, bindingSource);
    if (configuredCompletionUrl) run.yuanbaoPendingRequestIds?.add(params.requestId);
    void collectorLog(run.task, "network.request", {
      tabId: source.tabId,
      url: sanitizeLogUrl(url),
      requestCount: run.completionUrls.length,
      requestId: params.requestId,
      method: requestMethod,
      configuredCompletionUrl,
      bindingSource,
      postDataLength: postData.length,
      questionMatched
    });
  }
  if (method === "Network.responseReceived") {
    const url = params?.response?.url || "";
    const mimeType = String(params?.response?.mimeType || "").toLowerCase();
    if (run.task.platform === "yuanbao" && run.acceptCompletionEvents &&
        isYuanbaoHintUrl(url)) {
      run.auxiliaryResponseIds ||= new Set();
      run.auxiliaryResponseIds.add(params.requestId);
      void collectorLog(run.task, "network.auxiliary_response", {
        tabId: source.tabId,
        url: sanitizeLogUrl(url),
        requestId: params.requestId,
        kind: "yuanbao_hint"
      });
    }
    const boundSubmission = run.submissionRequestIds?.has(params.requestId);
    const configuredCompletionUrl = isPlatformCompletionUrl(run.task.platform, url);
    if (boundSubmission &&
        (configuredCompletionUrl || isSubmissionDiagnosticPlatform(run.task.platform))) {
      if (!run.acceptCompletionEvents) return;
      run.completionSeen = true;
      run.responseIds.add(params.requestId);
      if (mimeType === "text/event-stream") run.yuanbaoPendingRequestIds?.add(params.requestId);
      const status = Number(params?.response?.status || 0);
      void collectorLog(run.task, "network.response", {
        tabId: source.tabId,
        url: sanitizeLogUrl(url),
        mimeType,
        requestId: params.requestId,
        configuredCompletionUrl,
        bindingSource: run.submissionBindingSources?.get(params.requestId) || "unknown",
        status,
        statusText: params?.response?.statusText || ""
      });
      if (run.task.platform === "deepseek" && (status === 403 || status === 429)) {
        run.safetyBlock = {
          status,
          message: status === 429
            ? "DeepSeek 返回 429（请求过于频繁），已停止继续发送"
            : "DeepSeek 返回 403（账号或访问受限），已停止继续发送"
        };
        void pauseDeepSeekAfterRiskResponse(
          run.task,
          status,
          parseRetryAfterMs(params?.response?.headers)
        );
      }
      if (run.task.platform === "wenxin") {
        await startWenxinResponseStreaming(run, source.tabId, params.requestId);
      } else if (run.task.platform === "doubao") {
        await startDoubaoResponseStreaming(run, source.tabId, params.requestId);
      }
    }
  }
  if (method === "Network.dataReceived" &&
      run.task.platform === "wenxin" &&
      run.streamingRequestIds?.has(params.requestId) && params?.data) {
    const streamState = appendWenxinStreamChunk(run, params.requestId, params.data);
    if (streamState.endDetected) {
      void collectorLog(run.task, "network.stream_end_detected", {
        tabId: source.tabId,
        requestId: params.requestId,
        bodyLength: streamState.bodyLength,
        streamedByteCount: run.streamedByteCount,
        payloadCount: run.payloads.length,
        parse: parseWenxinStreamPayloads(run.payloads).diagnostics
      });
    }
  }
  if (method === "Network.dataReceived" &&
      run.task.platform === "doubao" &&
      run.streamingRequestIds?.has(params.requestId) && params?.data) {
    const streamState = appendDoubaoStreamChunk(run, params.requestId, params.data);
    if (streamState.endDetected) {
      void collectorLog(run.task, "network.stream_end_detected", {
        tabId: source.tabId,
        requestId: params.requestId,
        bodyLength: streamState.bodyLength,
        payloadCount: run.payloads.length
      });
    }
  }
  if (method === "Network.loadingFailed" &&
      run.yuanbaoPendingRequestIds?.delete(params.requestId)) {
    void collectorLog(run.task, "network.loading_failed", {
      tabId: source.tabId,
      requestId: params.requestId,
      error: params.errorText,
      canceled: Boolean(params.canceled)
    }, "warn");
  }
  if (method === "Network.loadingFinished" &&
      run.yuanbaoPendingRequestIds?.delete(params.requestId)) {
    run.yuanbaoResponseFinishedAt = Date.now();
  }
  if (method === "Network.loadingFinished" &&
      run.auxiliaryResponseIds?.has(params.requestId)) {
    try {
      const body = await command(source.tabId, "Network.getResponseBody", {
        requestId: params.requestId
      });
      if (body?.body) {
        const payload = body.base64Encoded ? decodeBase64(body.body) : body.body;
        run.auxiliaryPayloads ||= [];
        run.auxiliaryPayloads.push(payload);
        void collectorLog(run.task, "network.auxiliary_finished", {
          tabId: source.tabId,
          requestId: params.requestId,
          kind: "yuanbao_hint",
          bodyLength: payload.length
        });
      }
    } catch (error) {
      void collectorLog(run.task, "network.auxiliary_body_error", {
        tabId: source.tabId,
        requestId: params.requestId,
        error: error instanceof Error ? error.message : String(error)
      }, "warn");
    }
    return;
  }
  if (method === "Network.loadingFinished" && run.responseIds.has(params.requestId)) {
    run.responseFinished = true;
    if (run.task.platform === "wenxin") {
      flushWenxinStreamDecoder(run, params.requestId);
    } else if (run.task.platform === "doubao") {
      flushDoubaoStreamDecoder(run, params.requestId);
    }
    try {
      const body = await command(source.tabId, "Network.getResponseBody", {
        requestId: params.requestId
      });
      if (body?.body) {
        const payload = body.base64Encoded ? decodeBase64(body.body) : body.body;
        if (run.task.platform === "wenxin") {
          setWenxinStreamBody(run, params.requestId, payload);
        } else if (run.task.platform === "doubao" &&
            run.streamResponseBodies?.has(params.requestId)) {
          run.streamResponseBodies.set(params.requestId, payload);
          run.payloads = [...run.streamResponseBodies.values()];
        } else {
          run.payloads.push(payload);
        }
        run.streamEnded = run.task.platform === "kimi"
          ? hasKimiResponseEnd(payload)
          : (run.task.platform === "deepseek"
              ? hasDeepSeekResponseEnd(payload)
              : (run.task.platform === "wenxin"
                  ? hasWenxinResponseEnd(payload)
                  : (run.task.platform === "qianwen"
                      ? hasQianwenResponseEnd(payload)
                  : (run.task.platform === "doubao"
                      ? hasDoubaoResponseEnd(payload)
                      : hasSseEnd(payload)))));
        console.info("[collector] completion response finished", {
          tabId: source.tabId,
          streamEnded: run.streamEnded,
          bodyLength: payload.length
        });
        const responseParse = run.task.platform === "qianwen"
          ? parseQianwenPayloads(run.payloads).diagnostics
          : (run.task.platform === "wenxin"
              ? parseWenxinStreamPayloads(run.payloads).diagnostics
              : (run.task.platform === "kimi"
                  ? parseKimiPayloads(run.payloads).diagnostics
                  : null));
        void collectorLog(run.task, "network.finished", {
          tabId: source.tabId,
          streamEnded: run.streamEnded,
          bodyLength: payload.length,
          payloadCount: run.payloads.length,
          parse: responseParse
        });
      }
    } catch (error) {
      void collectorLog(run.task, "network.body_error", {
        tabId: source.tabId,
        requestId: params.requestId,
        error: error instanceof Error ? error.message : String(error)
      }, "warn");
      // 页面响应仍可由DOM兜底，不让单个body读取失败中止任务。
    }
  }
});

async function startWenxinResponseStreaming(run, tabId, requestId) {
  run.streamingRequestIds ||= new Set();
  run.streamResponseBodies ||= new Map();
  run.streamDecoders ||= new Map();
  try {
    const response = await command(tabId, "Network.streamResourceContent", { requestId });
    run.streamingRequestIds.add(requestId);
    const bufferedState = response?.bufferedData
      ? appendWenxinStreamChunk(run, requestId, response.bufferedData)
      : { bodyLength: 0, endDetected: false };
    void collectorLog(run.task, "network.streaming_started", {
      tabId,
      requestId,
      bufferedBodyLength: bufferedState.bodyLength,
      endDetectedInBuffer: bufferedState.endDetected
    });
    if (bufferedState.endDetected) {
      void collectorLog(run.task, "network.stream_end_detected", {
        tabId,
        requestId,
        source: "buffered_data",
        bodyLength: bufferedState.bodyLength,
        streamedByteCount: run.streamedByteCount,
        payloadCount: run.payloads.length,
        parse: parseWenxinStreamPayloads(run.payloads).diagnostics
      });
    }
  } catch (error) {
    void collectorLog(run.task, "network.streaming_unavailable", {
      tabId,
      requestId,
      error: error instanceof Error ? error.message : String(error)
    }, "warn");
  }
}

async function startDoubaoResponseStreaming(run, tabId, requestId) {
  run.streamingRequestIds ||= new Set();
  run.streamResponseBodies ||= new Map();
  run.streamDecoders ||= new Map();
  try {
    const response = await command(tabId, "Network.streamResourceContent", { requestId });
    run.streamingRequestIds.add(requestId);
    const bufferedState = response?.bufferedData
      ? appendDoubaoStreamChunk(run, requestId, response.bufferedData)
      : { bodyLength: 0, endDetected: false };
    void collectorLog(run.task, "network.streaming_started", {
      tabId, requestId,
      bufferedBodyLength: bufferedState.bodyLength,
      endDetectedInBuffer: bufferedState.endDetected
    });
  } catch (error) {
    void collectorLog(run.task, "network.streaming_unavailable", {
      tabId, requestId,
      error: error instanceof Error ? error.message : String(error)
    }, "warn");
  }
}

function appendDoubaoStreamChunk(run, requestId, encodedData) {
  let decoder = run.streamDecoders.get(requestId);
  if (!decoder) {
    decoder = new TextDecoder();
    run.streamDecoders.set(requestId, decoder);
  }
  const text = decoder.decode(decodeBase64Bytes(encodedData), { stream: true });
  return appendDoubaoStreamText(run, requestId, text);
}

function appendDoubaoStreamText(run, requestId, text) {
  const body = (run.streamResponseBodies.get(requestId) || "") + String(text || "");
  run.streamResponseBodies.set(requestId, body);
  run.payloads = [...run.streamResponseBodies.values()];
  const endDetected = !run.streamEnded && hasDoubaoResponseEnd(body);
  if (endDetected) run.streamEnded = true;
  return { bodyLength: body.length, endDetected };
}

function flushDoubaoStreamDecoder(run, requestId) {
  const decoder = run.streamDecoders?.get(requestId);
  if (!decoder) return;
  appendDoubaoStreamText(run, requestId, decoder.decode());
  run.streamDecoders.delete(requestId);
}

function appendWenxinStreamChunk(run, requestId, encodedData) {
  run.streamResponseBodies ||= new Map();
  run.streamDecoders ||= new Map();
  let decoder = run.streamDecoders.get(requestId);
  if (!decoder) {
    decoder = new TextDecoder();
    run.streamDecoders.set(requestId, decoder);
  }
  const bytes = decodeBase64Bytes(encodedData);
  run.streamedByteCount = Number(run.streamedByteCount || 0) + bytes.byteLength;
  const text = decoder.decode(bytes, { stream: true });
  return appendWenxinStreamText(run, requestId, text);
}

function appendWenxinStreamText(run, requestId, text) {
  run.streamResponseBodies ||= new Map();
  const previous = run.streamResponseBodies.get(requestId) || "";
  const body = previous + String(text || "");
  run.streamResponseBodies.set(requestId, body);
  run.payloads = [...run.streamResponseBodies.values()];
  const endDetected = !run.streamEnded && hasWenxinResponseEnd(body);
  if (endDetected) run.streamEnded = true;
  return { bodyLength: body.length, endDetected };
}

function setWenxinStreamBody(run, requestId, body) {
  run.streamResponseBodies ||= new Map();
  run.streamResponseBodies.set(requestId, String(body || ""));
  run.payloads = [...run.streamResponseBodies.values()];
}

function flushWenxinStreamDecoder(run, requestId) {
  const decoder = run.streamDecoders?.get(requestId);
  if (!decoder) return;
  appendWenxinStreamText(run, requestId, decoder.decode());
  run.streamDecoders.delete(requestId);
}

async function runTask(task) {
  if (task.platform === "yuanbao") return runYuanbaoTask(task);
  if (task.platform === "kimi") return runKimiTask(task);
  if (task.platform === "deepseek") return runDeepSeekTask(task);
  if (task.platform === "wenxin") return runWenxinTask(task);
  if (task.platform === "qianwen") return runQianwenTask(task);
  return runDoubaoTask(task);
}

async function runDoubaoTask(task) {
  console.info("[collector] task started", { taskId: task.id, question: task.question });
  let tab;
  let run;
  try {
    await submitDoubaoTask(task, async () => {
      if (run) return { tab, run };
      await setState("running", "正在寻找已登录的豆包标签页…", task);
      tab = await findAndAttachPlatformTab("doubao");
      task.tabId = tab.id;
      task.pageUrl = tab.url || "";
      void collectorLog(task, "tab.attached", {
        tabId: tab.id,
        windowId: tab.windowId,
        url: sanitizeLogUrl(tab.url)
      });
      console.info("[collector] target tab", {
        id: tab.id,
        windowId: tab.windowId,
        url: tab.url
      });
      run = {
        task,
        tabId: tab.id,
        windowId: tab.windowId,
        acceptCompletionEvents: false,
        completionSeen: false,
        completionUrls: [],
        responseIds: new Set(),
        auxiliaryResponseIds: new Set(),
        auxiliaryPayloads: [],
        payloads: [],
        responseFinished: false,
        streamEnded: false
      };
      activeRuns.set(tab.id, run);
      await command(tab.id, "Network.enable");
      await command(tab.id, "Runtime.enable");
      return { tab, run };
    });
    await setState("running", "豆包已收到问题，等待回答完成…", task);
    await withParallelResultQueue(
      task,
      () => waitForCompletion(tab.id, run)
    );
    await checkDoubaoVerification(run, "before_result_extraction");
    // 豆包会先渲染完成按钮，包含查询词和引用的 SSE 尾包可能稍后才结束。
    // 等待完整网络响应，避免页面已有“搜索 N 个关键词/参考 N 篇资料”却保存为空。
    await waitForDoubaoNetworkPayload(run, 10_000);
    if (run.completionSeen && run.payloads.length === 0) {
      void collectorLog(task, "doubao.network_body_pending", {
        tabId: tab.id,
        completionRequestCount: run.completionUrls.length,
        completionUrls: run.completionUrls.map(sanitizeLogUrl),
        responseIdCount: run.responseIds.size,
        responseFinished: run.responseFinished,
        streamEnded: run.streamEnded,
        payloadCount: run.payloads.length,
        submissionRequestIds: [...(run.submissionRequestIds || [])],
        responseIds: [...run.responseIds]
      }, "warn");
    }
    await sleep(500);

    const parsed = parseNetworkPayloads(run.payloads);
    const domContent = await extractDomMarkdownContent(tab.id, [
      "div.md-box-root",
      "[data-copy-telemetry='right_click_copy'] [data-streaming='false']",
      "[data-testid='message_text_content']",
      "article div[class*='markdown']",
      "div[class*='markdown']",
      "div[class*='message-content']"
    ]);
    const domAnswer = domContent.text || await extractDomAnswer(tab.id);
    const uiSearchText = await extractDoubaoUiSearchText(tab.id).catch((error) => {
      void collectorLog(task, "doubao.ui_query_fallback_failed", {
        tabId: tab.id,
        error: error instanceof Error ? error.message : String(error)
      }, "warn");
      return "";
    });
    const uiSearchQueries = extractDoubaoQueriesFromText(uiSearchText);
    const rawReferences = parsed.references.length
      ? parsed.references
      : await withBrowserInteraction(async () => {
          await activatePlatformTab(tab);
          return extractUiReferences(tab.id, task).catch((error) => {
            void collectorLog(task, "doubao.ui_reference_fallback_failed", {
              tabId: tab.id,
              error: error instanceof Error ? error.message : String(error)
            }, "warn");
            return [];
          });
        });
    const references = rawReferences.map((ref) => ({
      ...ref,
      title: safeReferenceTitle(ref.title, ref.url)
    }));
    const networkAnswer = repairUtf8Mojibake(parsed.answer);
    const networkClearlyLonger = isDoubaoNetworkAnswerClearlyLonger(
      networkAnswer, domContent.markdown || domAnswer
    );
    const useNetworkMarkdown = !looksMojibake(networkAnswer) &&
      (networkClearlyLonger ||
        isUsableNetworkMarkdown(networkAnswer, domAnswer, domContent.markdown));
    const markdownAnswer = useNetworkMarkdown
      ? networkAnswer
      : (domContent.markdown || domAnswer || networkAnswer);
    const plainAnswer = networkClearlyLonger && !looksMojibake(networkAnswer)
      ? networkAnswer : (domAnswer || networkAnswer);
    if (await checkDoubaoVerification(run, "before_result_save")) {
      throw doubaoVerificationRetry("验证弹窗在读取结果时中断了采集，请重试该任务");
    }
    if (!markdownAnswer || compact(markdownAnswer) === compact(task.question)) {
      throw new Error("豆包未返回可保存的回答");
    }
    const queryDiagnostics = repairQueryDiagnostics(parsed.queryDiagnostics);
    const networkSearchQueries = searchQueriesFromDiagnostics(queryDiagnostics, task.question);

    const result = {
      task_id: task.id,
      platform: "doubao",
      question: task.question,
      status: "success",
      result: {
        message: plainAnswer,
        messageMarkdown: markdownAnswer,
        thought: null,
        references,
        searchQueries: networkSearchQueries.length ? networkSearchQueries : uiSearchQueries
      },
      diagnostics: {
        query_diagnostics: queryDiagnostics,
        answer_source: useNetworkMarkdown ? "network_markdown" :
          (domContent.markdown ? "dom_markdown" : "dom_text_fallback"),
        dom_markdown_length: domContent.markdown.length,
        completion_request_count: run.completionUrls.length,
        payload_count: run.payloads.length,
        query_source: networkSearchQueries.length ? "network" :
          (uiSearchQueries.length ? "ui" : "none"),
        ui_search_queries: uiSearchQueries,
        reference_count: references.length,
        reference_source: parsed.references.length ? "network" :
          (references.length ? "ui" : "none"),
        tab_id: tab.id,
        page_url: (await chrome.tabs.get(tab.id)).url
      },
      finished_at: new Date().toISOString()
    };
    const successState = {
      status: "success",
      message: `采集完成：回答 ${markdownAnswer.length} 字，引用 ${references.length} 条`,
      task: publicTask(task),
      result
    };
    await chrome.storage.local.set({ collectorState: successState });
    await upsertHistory(successState);
    await completeSubmissionReceipt(task, result);
  } finally {
    if (tab?.id) {
      activeRuns.delete(tab.id);
      await detach(tab.id);
    }
  }
}

async function submitDoubaoTask(task, prepare) {
  let verificationInterruptedSubmission = false;
  while (true) {
    let current;
    try {
      await withSubmissionQueue(task, async () => {
        current = await prepare();
        const { tab, run } = current;
        try {
          await pauseDoubaoSubmissionIfRequired(tab.id);
          if (verificationInterruptedSubmission && run.acceptCompletionEvents) {
            await waitForPlatformRequest(tab, run);
            return;
          }
          await activatePlatformTab(tab);
          await ensureFreshDoubaoConversation(tab.id);
          await pauseDoubaoSubmissionIfRequired(tab.id);
          await ensureDoubaoChatMode(tab.id);
          await setState("running", "等待豆包输入框就绪…", task);
          await waitForInput(tab.id, 30_000);
          await pauseDoubaoSubmissionIfRequired(tab.id);
          await setState("running", "正在向豆包输入问题…", task);
          await typeQuestion(tab.id, task.question);
          const input = await readInputState(tab.id);
          if (!input?.focused || compact(input.text) !== compact(task.question)) {
            throw new Error(
              `问题未写入豆包底部输入框（焦点=${Boolean(input?.focused)}，` +
              `当前${input?.text?.length || 0}字，元素=${input?.selector || "unknown"}）`
            );
          }
          await setState("running", `问题已输入（${input.text.length}字），稍后发送…`, task);
          await sleep(randomBetween(1_000, 5_000));
          await withFocusedCollectorWindowForSubmission(tab, task, async () => {
            await ensurePlatformTabActiveForSubmission(tab, task);
            await pauseDoubaoSubmissionIfRequired(tab.id);
            beginSubmission(run);
            await clickSend(tab.id);
            await setState("running", "已操作发送按钮，正在确认豆包请求…", task);
            await waitForPlatformRequest(tab, run);
          });
        } catch (error) {
          if (error?.code === "DOUBAO_VERIFICATION_PENDING") throw error;
          await pauseDoubaoSubmissionIfRequired(tab.id);
          if (verificationInterruptedSubmission && run.acceptCompletionEvents) {
            throw doubaoVerificationRetry("人工验证已结束，未能确认原问题已发送，请检查豆包会话后重试");
          }
          throw error;
        }
      });
      return;
    } catch (error) {
      if (error?.code !== "DOUBAO_VERIFICATION_PENDING") throw error;
      // 等待期间保留豆包队列的位置，同时让出跨平台共用的输入锁。
      await waitForDoubaoVerificationClear(current.run, "submission", error.verification);
      verificationInterruptedSubmission = true;
    }
  }
}

async function runYuanbaoTask(task) {
  console.info("[collector] yuanbao task started", { taskId: task.id, question: task.question });
  let tab;
  let run;
  try {
    let submitState;
    await withSubmissionQueue(task, async () => {
      await setState("running", "正在准备元宝标签页…", task);
      tab = await findAndAttachPlatformTab("yuanbao");
      task.tabId = tab.id;
      task.pageUrl = tab.url || "";
      void collectorLog(task, "tab.attached", {
        tabId: tab.id,
        windowId: tab.windowId,
        url: sanitizeLogUrl(tab.url)
      });
      run = {
        task,
        tabId: tab.id,
        windowId: tab.windowId,
        acceptCompletionEvents: false,
        completionSeen: false,
        completionUrls: [],
        responseIds: new Set(),
        yuanbaoPendingRequestIds: new Set(),
        payloads: [],
        responseFinished: false,
        streamEnded: false
      };
      activeRuns.set(tab.id, run);
      await command(tab.id, "Network.enable");
      await command(tab.id, "Runtime.enable");
      await activatePlatformTab(tab);
      await ensureFreshYuanbaoConversation(tab.id);
      await setState("running", "等待元宝输入框就绪…", task);
      await waitForYuanbaoInput(tab.id, 30_000);
      await setState("running", "正在向元宝输入问题…", task);
      await typeYuanbaoQuestion(tab.id, task.question);
      const inputState = await readYuanbaoInputState(tab.id);
      if (!inputState?.focused || compact(inputState.text) !== compact(task.question)) {
        throw new Error(
          `元宝输入内容不一致（焦点=${Boolean(inputState?.focused)}，` +
          `期望${task.question.length}字，当前${inputState?.text?.length || 0}字）`
        );
      }
      await setState("running", `元宝问题已输入（${inputState.text.length}字），稍后发送…`, task);
      await sleep(randomBetween(1_000, 5_000));
      await withFocusedCollectorWindowForSubmission(tab, task, async () => {
        await ensurePlatformTabActiveForSubmission(tab, task);
        beginSubmission(run);
        submitState = await sendYuanbaoQuestion(tab.id);
        run.submitMethod = submitState?.method || "unknown";
        void collectorLog(task, "submit.triggered", {
          tabId: tab.id,
          ...submitState
        });
        await setState("running", "已向元宝提交，正在确认对话请求…", task);
        try {
          await waitForPlatformRequest(tab, run);
        } catch (error) {
          const inputState = await readYuanbaoInputState(tab.id).catch(() => null);
          const pageDiagnostics = await readYuanbaoSubmissionDiagnostics(tab.id)
            .catch((diagnosticError) => ({
              diagnosticError: diagnosticError instanceof Error
                ? diagnosticError.message
                : String(diagnosticError)
            }));
          const tabDiagnostics = await readBrowserTabDiagnostics(tab.id).catch(() => null);
          void collectorLog(task, "submit.not_confirmed", {
            tabId: tab.id,
            reason: error instanceof Error ? error.message : String(error),
            submitState: {
              method: submitState?.method || "unknown",
              buttonFound: Boolean(submitState?.buttonFound),
              buttonClass: submitState?.buttonClass || ""
            },
            inputFocused: Boolean(inputState?.focused),
            inputLength: inputState?.text?.length || 0,
            completionSeen: run.completionSeen,
            completionUrls: run.completionUrls.map(sanitizeLogUrl),
            observedPostCount: Number(run.observedPostCount || 0),
            questionMatchedPostCount: Number(run.questionMatchedPostCount || 0),
            enterFallbackAttempted: Boolean(run.enterFallbackAttempted),
            tab: tabDiagnostics,
            page: pageDiagnostics
          }, "error");
          throw new Error(
            `yuanbao 提交后未出现对话请求（方式=${submitState?.method || "unknown"}，` +
            `输入框仍有${inputState?.text?.length || 0}字）`
          );
        }
      });
    });
    await setState("running", "元宝已收到问题，等待回答完成…", task);
    await withParallelResultQueue(
      task,
      () => waitForYuanbaoCompletion(tab.id, run)
    );
    await waitForYuanbaoNetworkPayload(run, 4_000);
    await waitForYuanbaoHintPayload(run, 5_000);

    const parsed = parseYuanbaoPayloads([...run.payloads, ...run.auxiliaryPayloads]);
    const domContent = await extractDomMarkdownContent(tab.id, [YUANBAO_ANSWER_SELECTOR]);
    const domAnswer = domContent.text || await extractYuanbaoDomAnswer(tab.id);
    const networkAnswer = repairUtf8Mojibake(parsed.answer);
    const useNetworkMarkdown = isUsableNetworkMarkdown(
      networkAnswer, domAnswer, domContent.markdown
    );
    const markdownAnswer = normalizeYuanbaoContent(useNetworkMarkdown
      ? networkAnswer
      : (domContent.markdown || domAnswer || networkAnswer));
    const plainAnswer = normalizeYuanbaoContent(domAnswer || networkAnswer);
    const rawReferences = parsed.references.length
      ? parsed.references
      : await withBrowserInteraction(async () => {
          await activatePlatformTab(tab);
          return extractYuanbaoUiReferences(tab.id);
        });
    const references = rawReferences.map((ref) => ({
      ...ref,
      title: safeReferenceTitle(ref.title, ref.url)
    }));
    if (!markdownAnswer) throw new Error("元宝回答完成，但未提取到正文");
    if (isPlatformErrorAnswer(markdownAnswer)) {
      throw new Error(`元宝返回异常：${markdownAnswer.slice(0, 160)}`);
    }
    const queryDiagnostics = repairQueryDiagnostics(parsed.queryDiagnostics);
    const result = {
      task_id: task.id,
      parent_task_id: task.parentId,
      platform: "yuanbao",
      question: task.question,
      status: "success",
      result: {
        message: plainAnswer,
        messageMarkdown: markdownAnswer,
        thought: null,
        references,
        searchQueries: searchQueriesFromDiagnostics(queryDiagnostics, task.question)
      },
      diagnostics: {
        query_diagnostics: queryDiagnostics,
        answer_source: useNetworkMarkdown ? "network_markdown" :
          (domContent.markdown ? "dom_markdown" : "dom_text_fallback"),
        dom_markdown_length: domContent.markdown.length,
        network_answer_length: networkAnswer.length,
        completion_request_count: run.completionUrls.length,
        payload_count: run.payloads.length,
        auxiliary_payload_count: run.auxiliaryPayloads.length,
        reference_count: references.length,
        reference_source: parsed.references.length ? "network" :
          (references.length ? "ui" : "none"),
        tab_id: tab.id,
        page_url: (await chrome.tabs.get(tab.id)).url
      },
      finished_at: new Date().toISOString()
    };
    const successState = {
      status: "success",
      message: `元宝采集完成：回答 ${markdownAnswer.length} 字，引用 ${references.length} 条`,
      task: publicTask(task),
      result
    };
    await chrome.storage.local.set({ collectorState: successState });
    await upsertHistory(successState);
    await completeSubmissionReceipt(task, result);
  } finally {
    if (tab?.id) {
      activeRuns.delete(tab.id);
      await detach(tab.id);
    }
  }
}

async function runKimiTask(task) {
  console.info("[collector] kimi task started", { taskId: task.id, question: task.question });
  let tab;
  let run;
  try {
    let submitState;
    await withSubmissionQueue(task, async () => {
      await setState("running", "正在准备 Kimi 标签页…", task);
      tab = await findAndAttachPlatformTab("kimi");
      task.tabId = tab.id;
      task.pageUrl = tab.url || "";
      void collectorLog(task, "tab.attached", {
        tabId: tab.id,
        windowId: tab.windowId,
        url: sanitizeLogUrl(tab.url)
      });
      run = {
        task,
        tabId: tab.id,
        windowId: tab.windowId,
        acceptCompletionEvents: false,
        completionSeen: false,
        completionUrls: [],
        responseIds: new Set(),
        payloads: [],
        responseFinished: false,
        streamEnded: false
      };
      activeRuns.set(tab.id, run);
      await command(tab.id, "Network.enable");
      await command(tab.id, "Runtime.enable");
      await activatePlatformTab(tab);
      await dismissKimiStartupModal(tab.id);
      await ensureFreshKimiConversation(tab.id);
      await setState("running", "等待 Kimi 输入框就绪…", task);
      await waitForKimiInput(tab.id, 30_000);
      await setState("running", "正在向 Kimi 输入问题…", task);
      await typeKimiQuestion(tab.id, task.question);
      const inputState = await readKimiInputState(tab.id);
      if (!inputState?.focused || compact(inputState.text) !== compact(task.question)) {
        throw new Error(
          `问题未写入 Kimi 输入框（焦点=${Boolean(inputState?.focused)}，` +
          `当前${inputState?.text?.length || 0}字）`
        );
      }
      await setState("running", `Kimi 问题已输入（${inputState.text.length}字），稍后发送…`, task);
      await sleep(randomBetween(1_000, 5_000));
      await withFocusedCollectorWindowForSubmission(tab, task, async () => {
        await ensurePlatformTabActiveForSubmission(tab, task);
        beginSubmission(run);
        submitState = await sendKimiQuestion(tab.id);
        run.submitMethod = submitState?.method || "unknown";
        void collectorLog(task, "submit.triggered", {
          tabId: tab.id,
          ...submitState
        });
        await setState("running", "已向 Kimi 提交，正在确认对话请求…", task);
        try {
          await waitForPlatformRequest(tab, run);
        } catch (error) {
          await logPlatformSubmissionNotConfirmed(
            tab,
            run,
            submitState,
            error,
            readKimiInputState
          );
          throw error;
        }
      });
    });

    await setState("running", "Kimi 已收到问题，等待回答完成…", task);
    await withParallelResultQueue(
      task,
      () => waitForKimiCompletion(tab.id, run)
    );
    await waitForKimiNetworkPayload(run, 3_000);
    const parsed = parseKimiPayloads(run.payloads);
    const domContent = await extractDomMarkdownContent(tab.id, [
      ".chat-content-item-assistant .markdown-container",
      "[class*='chat-content-item-assistant'] [class*='markdown-container']",
      "[data-role='assistant'] .markdown-body",
      "[data-role='assistant'] .markdown"
    ]);
    const domAnswer = domContent.text || await extractKimiDomAnswer(tab.id);
    const networkAnswer = repairUtf8Mojibake(parsed.answer);
    const useNetworkMarkdown = isUsableNetworkMarkdown(
      networkAnswer, domAnswer, domContent.markdown
    );
    const markdownAnswer = useNetworkMarkdown
      ? networkAnswer
      : (domContent.markdown || domAnswer);
    const plainAnswer = domAnswer || networkAnswer;
    if (!markdownAnswer) throw new Error("Kimi 回答完成，但未提取到正文");
    if (isPlatformErrorAnswer(markdownAnswer)) {
      throw new Error(`Kimi 返回异常：${markdownAnswer.slice(0, 160)}`);
    }
    const rawReferences = parsed.references.length
      ? parsed.references
      : await withBrowserInteraction(async () => {
          await activatePlatformTab(tab);
          return extractKimiUiReferences(tab.id);
        });
    const references = rawReferences.map((reference) => ({
      ...reference,
      title: safeReferenceTitle(reference.title, reference.url)
    }));
    const queryDiagnostics = repairQueryDiagnostics(parsed.queryDiagnostics);

    const result = {
      task_id: task.id,
      parent_task_id: task.parentId,
      platform: "kimi",
      question: task.question,
      status: "success",
      result: {
        message: plainAnswer,
        messageMarkdown: markdownAnswer,
        thought: null,
        references,
        searchQueries: searchQueriesFromDiagnostics(queryDiagnostics, task.question)
      },
      diagnostics: {
        query_diagnostics: queryDiagnostics,
        answer_source: useNetworkMarkdown ? "network_markdown" :
          (domContent.markdown ? "dom_markdown" : "dom_text_fallback"),
        dom_markdown_length: domContent.markdown.length,
        dom_answer_length: domAnswer.length,
        network_answer_length: networkAnswer.length,
        network_diagnostics: parsed.diagnostics,
        completion_request_count: run.completionUrls.length,
        payload_count: run.payloads.length,
        reference_count: references.length,
        reference_source: parsed.references.length ? "network" :
          (references.length ? "ui" : "none"),
        tab_id: tab.id,
        page_url: (await chrome.tabs.get(tab.id)).url
      },
      finished_at: new Date().toISOString()
    };
    const successState = {
      status: "success",
      message: `Kimi 采集完成：回答 ${markdownAnswer.length} 字，引用 ${references.length} 条`,
      task: publicTask(task),
      result
    };
    await chrome.storage.local.set({ collectorState: successState });
    await upsertHistory(successState);
    await completeSubmissionReceipt(task, result);
  } finally {
    if (tab?.id) {
      activeRuns.delete(tab.id);
      await detach(tab.id);
    }
  }
}

async function runDeepSeekTask(task) {
  console.info("[collector] deepseek task started", { taskId: task.id, question: task.question });
  await setState("running", "正在准备 DeepSeek 标签页…", task);
  const tab = await findAndAttachPlatformTab("deepseek");
  task.tabId = tab.id;
  task.pageUrl = tab.url || "";
  void collectorLog(task, "tab.attached", {
    tabId: tab.id,
    windowId: tab.windowId,
    url: sanitizeLogUrl(tab.url)
  });
  const run = {
    task,
    tabId: tab.id,
    windowId: tab.windowId,
    acceptCompletionEvents: false,
    completionSeen: false,
    completionUrls: [],
    responseIds: new Set(),
    payloads: [],
    responseFinished: false,
    streamEnded: false
  };
  activeRuns.set(tab.id, run);
  let releaseBrowserSlot = null;

  try {
    await command(tab.id, "Network.enable");
    await command(tab.id, "Runtime.enable");
    let submitState;
    // 长时间限速等待放在 debugger 已连接之后，避免 MV3 Worker 在队列计时期间休眠。
    await waitForDeepSeekSendWindow(task);
    releaseBrowserSlot = await acquireBrowserOperationSlot(task);
    await withSubmissionQueue(task, async () => {
      await setState("running", "正在准备 DeepSeek 对话…", task);
      await activatePlatformTab(tab);
      await ensureFreshDeepSeekConversation(tab.id);
      await setState("running", "等待 DeepSeek 输入框就绪…", task);
      await waitForDeepSeekInput(tab.id, 30_000);
      await ensureDeepSeekWebSearch(tab.id);
      await setState("running", "正在向 DeepSeek 输入问题…", task);
      await typeDeepSeekQuestion(tab.id, task.question);
      const inputState = await readDeepSeekInputState(tab.id);
      if (!inputState?.focused || compact(inputState.text) !== compact(task.question)) {
        throw new Error(
          `问题未写入 DeepSeek 输入框（焦点=${Boolean(inputState?.focused)}，` +
          `当前${inputState?.text?.length || 0}字）`
        );
      }
      await setState("running", `DeepSeek 问题已输入（${inputState.text.length}字），稍后发送…`, task);
      await sleep(randomBetween(1_000, 5_000));
      await withFocusedCollectorWindowForSubmission(tab, task, async () => {
        await ensurePlatformTabActiveForSubmission(tab, task);
        beginSubmission(run);
        submitState = await sendDeepSeekQuestion(tab.id);
        run.submitMethod = submitState?.method || "unknown";
        void collectorLog(task, "submit.triggered", {
          tabId: tab.id,
          ...submitState
        });
        await setState("running", "已向 DeepSeek 提交，正在确认对话请求…", task);
        try {
          await waitForPlatformRequest(tab, run);
        } catch (error) {
          await logPlatformSubmissionNotConfirmed(
            tab,
            run,
            submitState,
            error,
            readDeepSeekInputState
          );
          throw error;
        }
        await recordDeepSeekSendAttempt(task);
      });
    });

    await setState("running", "DeepSeek 已收到问题，等待回答完成…", task);
    await withParallelResultQueue(
      task,
      () => waitForDeepSeekCompletion(tab.id, run)
    );
    await sleep(500);
    const parsed = parseDeepSeekPayloads(run.payloads);
    const domContent = await extractDomMarkdownContent(tab.id, ["div.ds-markdown"]);
    const domAnswer = domContent.text || await extractDeepSeekDomAnswer(tab.id);
    const networkAnswer = repairUtf8Mojibake(parsed.answer);
    const useNetworkMarkdown = isUsableNetworkMarkdown(
      networkAnswer, domAnswer, domContent.markdown
    );
    const markdownAnswer = useNetworkMarkdown
      ? networkAnswer
      : (domContent.markdown || domAnswer);
    const plainAnswer = domAnswer || networkAnswer;
    if (!markdownAnswer) throw new Error("DeepSeek 回答完成，但未提取到正文");
    if (isPlatformErrorAnswer(markdownAnswer)) {
      throw new Error(`DeepSeek 返回异常：${markdownAnswer.slice(0, 160)}`);
    }
    const rawReferences = parsed.references.length
      ? parsed.references
      : await withBrowserInteraction(async () => {
          await activatePlatformTab(tab);
          return extractDeepSeekUiReferences(tab.id);
        });
    const references = rawReferences.map((reference) => ({
      ...reference,
      title: safeReferenceTitle(reference.title, reference.url)
    }));
    const queryDiagnostics = repairQueryDiagnostics(parsed.queryDiagnostics);

    const result = {
      task_id: task.id,
      parent_task_id: task.parentId,
      platform: "deepseek",
      question: task.question,
      status: "success",
      result: {
        message: plainAnswer,
        messageMarkdown: markdownAnswer,
        thought: null,
        references,
        searchQueries: searchQueriesFromDiagnostics(queryDiagnostics, task.question)
      },
      diagnostics: {
        query_diagnostics: queryDiagnostics,
        answer_source: useNetworkMarkdown ? "network_markdown" :
          (domContent.markdown ? "dom_markdown" : "dom_text_fallback"),
        dom_markdown_length: domContent.markdown.length,
        dom_answer_length: domAnswer.length,
        network_answer_length: networkAnswer.length,
        completion_request_count: run.completionUrls.length,
        payload_count: run.payloads.length,
        reference_count: references.length,
        reference_source: parsed.references.length ? "network" :
          (references.length ? "ui" : "none"),
        tab_id: tab.id,
        page_url: (await chrome.tabs.get(tab.id)).url
      },
      finished_at: new Date().toISOString()
    };
    const successState = {
      status: "success",
      message: `DeepSeek 采集完成：回答 ${markdownAnswer.length} 字，引用 ${references.length} 条`,
      task: publicTask(task),
      result
    };
    await chrome.storage.local.set({ collectorState: successState });
    await upsertHistory(successState);
    await completeSubmissionReceipt(task, result);
  } finally {
    releaseBrowserSlot?.();
    activeRuns.delete(tab.id);
    await detach(tab.id);
  }
}

async function ensureFreshDeepSeekConversation(tabId) {
  const before = await readConversationSnapshot(tabId, "deepseek");
  await logConversationSnapshot(tabId, "deepseek", "conversation.before", before);
  if (isFreshConversationSnapshot(before)) {
    await logConversationSnapshot(tabId, "deepseek", "conversation.reset_verified", before);
    return;
  }

  const point = await evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, "").trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const target = [...document.querySelectorAll(
      "button,[role='button'],a,[aria-label],[title]"
    )].filter(visible).find(el =>
      /^(新对话|新建对话|newchat)$/i.test(normalize(
        el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title")
      ))
    );
    if (!target) return null;
    target.scrollIntoView({ block: "center", inline: "nearest" });
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (point) {
    void collectorLog(activeRuns.get(tabId)?.task, "conversation.reset_action", {
      tabId,
      platform: "deepseek",
      method: "new_chat_button"
    });
    await mouseClick(tabId, point.x, point.y);
    if (await waitForFreshConversation(tabId, "deepseek", before)) return;
  }
  await navigateToFreshConversation(tabId, "deepseek", DEEPSEEK_URL, before);
}

async function waitForDeepSeekInput(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await evaluate(tabId, `(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" &&
          s.visibility !== "hidden";
      };
      const candidates = [...document.querySelectorAll(
        "textarea[placeholder*='DeepSeek'],textarea,[contenteditable='true'],[role='textbox']"
      )].filter(visible);
      const input = candidates.find(el =>
        /给\\s*DeepSeek\\s*发送消息/i.test(el.getAttribute("placeholder") || "")
      ) || candidates.at(-1);
      const authRequired = /\\/sign_in(?:\\/|$|\\?)/.test(location.pathname) ||
        (!input && [...document.querySelectorAll("button")].some(el =>
          visible(el) && /^(登录|Log\\s*in|Sign\\s*in)$/i.test(
            String(el.innerText || el.textContent || "").trim()
          )
        ));
      const riskTexts = [...document.querySelectorAll(
        "[role='alert'],[role='dialog'],[aria-live='assertive'],[aria-live='polite']," +
        "[class*='toast'],[class*='Toast'],[class*='banner'],[class*='Banner']," +
        "[class*='notice'],[class*='Notice'],[class*='error'],[class*='Error']"
      )].filter(visible).map(el =>
        String(el.innerText || el.textContent || "").trim().slice(0, 600)
      ).filter(Boolean);
      const riskMessage = riskTexts.find(text =>
        /(?:账号|账户).{0,20}(?:已被封禁|已停用|受到限制|访问受限)|(?:请求|操作).{0,15}(?:过于频繁|频率过高)|too many requests|unusual activity|account.{0,20}(?:suspended|disabled|restricted)/i.test(text)
      ) || "";
      return {
        ready: Boolean(input),
        authRequired,
        riskMessage
      };
    })()`);
    if (state?.riskMessage) {
      const task = activeRuns.get(tabId)?.task;
      const frequent = /频繁|too many requests/i.test(state.riskMessage);
      await pauseDeepSeekAfterRiskResponse(task, frequent ? 429 : 403);
      void collectorLog(task, "platform.risk_page_detected", {
        tabId,
        message: state.riskMessage,
        classifiedAs: frequent ? 429 : 403
      }, "error");
      throw new Error(`DeepSeek 页面出现风控提示：${state.riskMessage}`);
    }
    if (state?.authRequired) {
      await notifyUserAttention(
        tabId,
        "DeepSeek 需要登录或验证",
        "请完成 DeepSeek 登录或验证，然后在插件中点击“登录后继续”。"
      );
      const error = new Error("DeepSeek 页面要求登录或验证");
      error.code = "WAITING_LOGIN";
      throw error;
    }
    if (state?.ready) return;
    await sleep(500);
  }
  throw new Error("未找到 DeepSeek 输入框");
}

async function deepSeekInputPoint(tabId) {
  return evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const candidates = [...document.querySelectorAll(
      "textarea[placeholder*='DeepSeek'],textarea,[contenteditable='true'],[role='textbox']"
    )].filter(visible);
    const el = candidates.find(node =>
      /给\\s*DeepSeek\\s*发送消息/i.test(node.getAttribute("placeholder") || "")
    ) || candidates.at(-1);
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "nearest" });
    el.focus();
    const r = el.getBoundingClientRect();
    return { x: r.left + Math.min(r.width / 2, 160), y: r.top + r.height / 2 };
  })()`);
}

async function ensureDeepSeekWebSearch(tabId) {
  const state = await evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, "").trim();
    const isSearchLabel = value => /^(智能搜索|Search)$/i.test(normalize(value));
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const label = [...document.querySelectorAll("button,[role='button'],a,div,span")]
      .filter(visible)
      .find(el => isSearchLabel(el.innerText || el.textContent));
    const target = label?.closest(
      ".ds-toggle-button,[aria-pressed],[aria-checked],button,[role='button'],a"
    );
    if (!target) return { found: false, enabled: false, point: null };
    const markup = String(target.className || "").toLowerCase();
    const pressed = target.getAttribute("aria-pressed");
    const enabled = markup.includes("ds-toggle-button--selected") || pressed === "true";
    const r = target.getBoundingClientRect();
    return {
      found: true,
      enabled,
      point: { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    };
  })()`);
  if (!state?.found) throw new Error("未找到 DeepSeek“智能搜索”开关");
  if (!state.enabled) {
    await mouseClick(tabId, state.point.x, state.point.y);
    await sleep(800);
    const enabled = await evaluate(tabId, `(() => {
      const normalize = value => String(value || "").replace(/\\s+/g, "").trim();
      const isSearchLabel = value => /^(智能搜索|Search)$/i.test(normalize(value));
      const label = [...document.querySelectorAll("button,[role='button'],a,div,span")]
        .find(el => isSearchLabel(el.innerText || el.textContent));
      const target = label?.closest(
        ".ds-toggle-button,[aria-pressed],[aria-checked],button,[role='button'],a"
      );
      if (!target) return false;
      return String(target.className || "").toLowerCase().includes("ds-toggle-button--selected") ||
        target.getAttribute("aria-pressed") === "true";
    })()`);
    if (!enabled) throw new Error("DeepSeek“智能搜索”未成功开启");
  }
}

async function typeDeepSeekQuestion(tabId, question) {
  const point = await deepSeekInputPoint(tabId);
  if (!point) throw new Error("输入时 DeepSeek 输入框已消失");
  await mouseClick(tabId, point.x, point.y);
  const platformInfo = await chrome.runtime.getPlatformInfo();
  const selectAllModifier = platformInfo.os === "mac" ? 4 : 2;
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key: "a", code: "KeyA", modifiers: selectAllModifier
  });
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key: "a", code: "KeyA", modifiers: selectAllModifier
  });
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key: "Backspace", code: "Backspace"
  });
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key: "Backspace", code: "Backspace"
  });
  await ensureQuestionInputCleared(tabId, readDeepSeekInputState, "DeepSeek");
  for (const char of question) {
    await command(tabId, "Input.insertText", { text: char });
    await sleep(randomBetween(45, 110));
  }
}

async function readDeepSeekInputState(tabId) {
  return evaluate(tabId, `(() => {
    const active = document.activeElement;
    const el = active?.matches?.("textarea,[contenteditable='true'],[role='textbox']")
      ? active
      : active?.closest?.("textarea,[contenteditable='true'],[role='textbox']");
    if (!el) return { text: "", focused: false };
    return {
      text: String(typeof el.value === "string" ? el.value : (el.innerText || el.textContent || "")),
      focused: true
    };
  })()`);
}

async function sendDeepSeekQuestion(tabId) {
  return sendDiagnosedPlatformQuestion(tabId, "deepseek");
}

async function waitForDeepSeekCompletion(tabId, run) {
  const deadline = Date.now() + TASK_TIMEOUT_MS;
  const startedAt = Date.now();
  let nextLogAt = 0;
  let lastAnswer = "";
  let stableRounds = 0;
  let lastState = null;
  while (Date.now() < deadline) {
    if (run.safetyBlock) throw new Error(run.safetyBlock.message);
    const state = await evaluate(tabId, `(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" &&
          s.visibility !== "hidden";
      };
      const roots = [...document.querySelectorAll("div.ds-markdown")].filter(visible);
      const answer = String(roots.at(-1)?.innerText || roots.at(-1)?.textContent || "").trim();
      const generating = [...document.querySelectorAll("button,[role='button']")]
        .some(el => visible(el) && /停止|停止生成|stop/i.test(
          el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || ""
        ));
      const finalActionsVisible = [...document.querySelectorAll(
        "button,[role='button'],[aria-label],[title]"
      )].filter(visible).some(el => /复制|copy|重新生成|regenerate|点赞|like|点踩|dislike/i.test(
        [
          el.innerText,
          el.textContent,
          el.getAttribute("aria-label"),
          el.getAttribute("title")
        ].filter(Boolean).join(" ")
      ));
      const referencesVisible = [...document.querySelectorAll(
        "button,[role='button'],span,div"
      )].filter(visible).some(el =>
        /^(?:\\d+\\s*个网页|\\d+\\s*web\\s*pages?)$/i.test(
          String(el.innerText || el.textContent || "").trim()
        )
      );
      return {
        answer,
        generating,
        finalUiVisible: finalActionsVisible || referencesVisible
      };
    })()`);
    lastState = state;
    if (state?.answer && state.answer === lastAnswer) stableRounds += 1;
    else stableRounds = 0;
    lastAnswer = state?.answer || lastAnswer;
    if (Date.now() >= nextLogAt) {
      nextLogAt = Date.now() + 10_000;
      void collectorLog(run.task, "completion.poll", {
        elapsedMs: Date.now() - startedAt,
        tabId,
        completionSeen: run.completionSeen,
        responseFinished: run.responseFinished,
        streamEnded: run.streamEnded,
        answerLength: lastAnswer.length,
        stableRounds,
        generating: Boolean(state?.generating),
        finalUiVisible: Boolean(state?.finalUiVisible)
      });
    }
    if (run.streamEnded && !state?.generating && lastAnswer.length >= 20 && stableRounds >= 1) {
      void collectorLog(run.task, "completion.accepted", {
        reason: "network_stream_end",
        answerLength: lastAnswer.length,
        stableRounds
      });
      return;
    }
    if (run.responseFinished && !state?.generating &&
        lastAnswer.length >= 20 && stableRounds >= 2) {
      void collectorLog(run.task, "completion.accepted", {
        reason: "network_response_finished",
        answerLength: lastAnswer.length,
        stableRounds
      });
      return;
    }
    if (state?.finalUiVisible && !state?.generating &&
        lastAnswer.length >= 20 && stableRounds >= 3) {
      void collectorLog(run.task, "completion.accepted", {
        reason: "final_ui",
        answerLength: lastAnswer.length,
        stableRounds
      });
      return;
    }
    // 对话请求被捕获但响应结束标记遗漏时，也允许完整正文长期稳定兜底。
    if (!state?.generating && lastAnswer.length >= 80 && stableRounds >= 12) {
      void collectorLog(run.task, "completion.accepted", {
        reason: "stable_dom_fallback",
        answerLength: lastAnswer.length,
        stableRounds
      });
      return;
    }
    await sleep(POLL_MS);
  }
  void collectorLog(run.task, "completion.timeout", {
    elapsedMs: Date.now() - startedAt,
    tabId,
    completionSeen: run.completionSeen,
    responseFinished: run.responseFinished,
    streamEnded: run.streamEnded,
    answerLength: lastAnswer.length,
    stableRounds,
    lastState: lastState ? {
      ...lastState,
      answer: undefined,
      answerStart: lastAnswer.slice(0, 120),
      answerEnd: lastAnswer.slice(-120)
    } : null
  }, "error");
  throw new Error("等待 DeepSeek 回答完成超时");
}

async function extractDeepSeekDomAnswer(tabId) {
  return evaluate(tabId, `(() => {
    const roots = [...document.querySelectorAll("div.ds-markdown")];
    return String(roots.at(-1)?.innerText || roots.at(-1)?.textContent || "").trim();
  })()`);
}

async function extractDeepSeekUiReferences(tabId) {
  const point = await evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const roots = [...document.querySelectorAll("div.ds-markdown")];
    const scope = roots.at(-1)?.parentElement?.parentElement || document.body;
    const target = [...scope.querySelectorAll("button,[role='button'],span,div")]
      .filter(visible)
      .find(el => /^(?:\\d+\\s*个网页|\\d+\\s*web\\s*pages?)$/i.test(
        String(el.innerText || el.textContent || "").trim()
      ));
    if (!target) return null;
    target.scrollIntoView({ block: "center", inline: "nearest" });
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (point) {
    await mouseClick(tabId, point.x, point.y);
    await sleep(800);
  }
  return evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
    const externalUrl = value => {
      try {
        const url = new URL(value, document.baseURI);
        return /^https?:$/.test(url.protocol) && !/(^|\\.)deepseek\\.com$/.test(url.hostname)
          ? url.href : "";
      } catch { return ""; }
    };
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const headings = [...document.querySelectorAll("[role='heading'],h1,h2,h3,h4,div")]
      .filter(visible)
      .filter(el => /^(搜索结果|Search results?)$/i.test(
        normalize(el.innerText || el.textContent)
      ));
    let root = headings.at(-1)?.parentElement;
    while (root && root !== document.body &&
           root.querySelectorAll("a[href]").length < 1) root = root.parentElement;
    if (!root) root = [...document.querySelectorAll("div.ds-markdown")].at(-1);
    const seen = new Set();
    return [...(root || document).querySelectorAll("a[href]")]
      .map(anchor => ({
        url: externalUrl(anchor.href),
        title: normalize(
          anchor.getAttribute("title") || anchor.getAttribute("aria-label") ||
          anchor.innerText || anchor.textContent
        )
      }))
      .filter(item => item.url && !seen.has(item.url) && seen.add(item.url))
      .map(item => ({ ...item, title: item.title || new URL(item.url).hostname }))
      .slice(0, 30);
  })()`);
}

async function runWenxinTask(task) {
  console.info("[collector] wenxin task started", { taskId: task.id, question: task.question });
  let tab;
  let run;
  try {
    await withSubmissionQueue(task, async () => {
      await setState("running", "正在准备文心一言标签页…", task);
      tab = await findAndAttachPlatformTab("wenxin");
      task.tabId = tab.id;
      task.pageUrl = tab.url || "";
      void collectorLog(task, "tab.attached", {
        tabId: tab.id,
        windowId: tab.windowId,
        url: sanitizeLogUrl(tab.url)
      });
      run = {
        task,
        tabId: tab.id,
        windowId: tab.windowId,
        acceptCompletionEvents: false,
        completionSeen: false,
        completionUrls: [],
        responseIds: new Set(),
        payloads: [],
        wenxinSearchQueries: [],
        responseFinished: false,
        streamEnded: false
      };
      activeRuns.set(tab.id, run);
      await command(tab.id, "Network.enable");
      await command(tab.id, "Runtime.enable");
      await activatePlatformTab(tab);
      await ensureFreshWenxinConversation(tab.id);
      await setState("running", "等待文心一言输入框就绪…", task);
      await waitForWenxinInput(tab.id, 30_000);
      await setState("running", "正在向文心一言输入问题…", task);
      await typeWenxinQuestion(tab.id, task.question);
      const inputState = await readWenxinInputState(tab.id);
      if (!inputState?.focused || compact(inputState.text) !== compact(task.question)) {
        throw new Error(
          `问题未写入文心一言输入框（焦点=${Boolean(inputState?.focused)}，` +
          `当前${inputState?.text?.length || 0}字）`
        );
      }
      await setState("running", `文心问题已输入（${inputState.text.length}字），稍后发送…`, task);
      await sleep(randomBetween(1_000, 5_000));
      await withFocusedCollectorWindowForSubmission(tab, task, async () => {
        await ensurePlatformTabActiveForSubmission(tab, task);
        beginSubmission(run);
        await sendWenxinQuestion(tab.id);
        await setState("running", "已向文心一言提交，正在确认对话请求…", task);
        await waitForPlatformRequest(tab, run);
      });
    });

    await setState("running", "文心一言已收到问题，等待回答完成…", task);
    await withParallelResultQueue(
      task,
      () => waitForWenxinCompletion(tab.id, run)
    );
    await waitForWenxinNetworkPayload(run, 10_000);
    const parsed = parseWenxinPayloads(run.payloads);
    // 先对照精确正文 DOM。网络流与 DOM 不一致时，等待 DOM 稳定；若网络正文明显更长，
    // 保留网络结果，避免页面只渲染出短片段或把 generator 字段误当成完整正文。
    const initialDomSnapshot = await readWenxinDomSnapshot(tab.id);
    const initialSelection = selectWenxinAnswer(
      parsed.answer,
      initialDomSnapshot?.answer,
      parsed.reliableAnswer
    );
    const domSnapshot = initialSelection.source === "network"
      ? initialDomSnapshot
      : await verifyWenxinFinalDomSnapshot(tab.id, run);
    const domAnswer = String(domSnapshot?.answer || "").trim();
    const domMarkdown = String(domSnapshot?.markdown || "").trim();
    const selection = selectWenxinAnswer(
      parsed.answer,
      domAnswer,
      parsed.reliableAnswer
    );
    const plainAnswer = repairUtf8Mojibake(selection.answer);
    const markdownAnswer = selection.source === "network"
      ? plainAnswer
      : (domMarkdown || plainAnswer);
    await collectorLog(task, "answer.extracted", {
      answerSource: selection.source,
      answerSelectionReason: selection.reason,
      answerLength: markdownAnswer.length,
      domAnswerLength: domAnswer.length,
      networkAnswerLength: parsed.answer.length,
      domBlockCount: domSnapshot?.blockCount || 0,
      domBlockLengths: domSnapshot?.blockLengths || [],
      domRootClass: domSnapshot?.rootClass || "",
      domUsedFallback: Boolean(domSnapshot?.usedFallback),
      networkAnswerReliable: parsed.reliableAnswer,
      networkStreamEnded: run.streamEnded,
      networkResponseFinished: run.responseFinished,
      streamedByteCount: run.streamedByteCount || 0,
      networkDiagnostics: parsed.diagnostics
    });
    if (!markdownAnswer) throw new Error("文心一言回答完成，但未提取到正文");
    if (isPlatformErrorAnswer(markdownAnswer)) {
      throw new Error(`文心一言返回异常：${markdownAnswer.slice(0, 160)}`);
    }
    const domReferences = await withBrowserInteraction(async () => {
      await activatePlatformTab(tab);
      return extractWenxinUiReferences(tab.id);
    });
    const rawReferences = domReferences.length ? domReferences : parsed.references;
    const references = rawReferences.map((reference) => ({
      ...reference,
      title: safeReferenceTitle(reference.title, reference.url)
    }));
    const queryDiagnostics = repairQueryDiagnostics(parsed.queryDiagnostics);
    const observedSearchRequestQueries = filterSearchQueries(
      run.wenxinSearchQueries,
      task.question
    );
    const formalSearchQueries = run.wenxinSearchQueries.length
      ? observedSearchRequestQueries
      : searchQueriesFromDiagnostics(queryDiagnostics, task.question);
    const querySource = run.wenxinSearchQueries.length
      ? "searchresult_request"
      : "stream_fallback";
    await collectorLog(task, "wenxin.query_diagnostics", {
      originalQuestion: task.question,
      formalSearchQueries,
      querySource,
      observedSearchRequestQueries: run.wenxinSearchQueries,
      candidates: queryDiagnostics?.query_candidates || [],
      observedRewriteQueries: queryDiagnostics?.observed_rewrite_queries || [],
      observedGlobalSearchQueries:
        queryDiagnostics?.observed_global_search_queries || [],
      recommendedQuestions: queryDiagnostics?.recommended_questions || []
    });

    const result = {
      task_id: task.id,
      parent_task_id: task.parentId,
      platform: "wenxin",
      question: task.question,
      status: "success",
      result: {
        message: plainAnswer,
        messageMarkdown: markdownAnswer,
        thought: null,
        references,
        searchQueries: formalSearchQueries
      },
      diagnostics: {
        query_diagnostics: {
          ...(queryDiagnostics || {}),
          observed_search_request_queries: run.wenxinSearchQueries,
          formal_search_queries: formalSearchQueries,
          query_source: querySource
        },
        answer_source: selection.source === "network" ? "network_markdown" :
          (domMarkdown ? "dom_markdown" : "dom_text_fallback"),
        answer_selection_source: selection.source,
        answer_selection_reason: selection.reason,
        dom_markdown_length: domMarkdown.length,
        dom_answer_length: domAnswer.length,
        network_answer_length: parsed.answer.length,
        network_answer_reliable: parsed.reliableAnswer,
        network_stream_ended: run.streamEnded,
        network_response_finished: run.responseFinished,
        streamed_byte_count: run.streamedByteCount || 0,
        network_diagnostics: parsed.diagnostics,
        dom_block_count: domSnapshot?.blockCount || 0,
        dom_block_lengths: domSnapshot?.blockLengths || [],
        dom_used_fallback: Boolean(domSnapshot?.usedFallback),
        completion_request_count: run.completionUrls.length,
        payload_count: run.payloads.length,
        reference_count: references.length,
        reference_source: domReferences.length ? "dom_reference_list" :
          (parsed.references.length ? "network" : "none"),
        tab_id: tab.id,
        page_url: (await chrome.tabs.get(tab.id)).url
      },
      finished_at: new Date().toISOString()
    };
    const successState = {
      status: "success",
      message: `文心一言采集完成：回答 ${markdownAnswer.length} 字，引用 ${references.length} 条`,
      task: publicTask(task),
      result
    };
    await chrome.storage.local.set({ collectorState: successState });
    await upsertHistory(successState);
    await completeSubmissionReceipt(task, result);
  } finally {
    if (tab?.id) {
      activeRuns.delete(tab.id);
      await detach(tab.id);
    }
  }
}

async function ensureFreshWenxinConversation(tabId) {
  const before = await readConversationSnapshot(tabId, "wenxin");
  await logConversationSnapshot(tabId, "wenxin", "conversation.before", before);
  if (isFreshConversationSnapshot(before)) {
    await logConversationSnapshot(tabId, "wenxin", "conversation.reset_verified", before);
    return;
  }

  const point = await evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const target = [...document.querySelectorAll(
      "nav button,nav a,aside button,aside a,header button,header a," +
      "[role='navigation'] button,[role='navigation'] a,button,[role='button'],a"
    )].filter(visible).find(el =>
      /^(?:开启)?新对话(?:\\s*(?:Ctrl|Control|Cmd|Command|⌘)\\s*K)?$/i.test(
        normalize(el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title"))
      )
    );
    if (!target) return null;
    target.scrollIntoView({ block: "center", inline: "nearest" });
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (point) {
    void collectorLog(activeRuns.get(tabId)?.task, "conversation.reset_action", {
      tabId,
      platform: "wenxin",
      method: "new_chat_button"
    });
    await mouseClick(tabId, point.x, point.y);
    if (await waitForFreshConversation(tabId, "wenxin", before)) return;
  }
  await navigateToFreshConversation(tabId, "wenxin", WENXIN_URL, before);
}

async function waitForWenxinInput(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await evaluate(tabId, `(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" &&
          s.visibility !== "hidden";
      };
      const input = [...document.querySelectorAll(
        "div[role='textbox'],textarea,[contenteditable='true']"
      )].find(visible);
      const pageText = String(document.body?.innerText || "");
      const authRequired = !input && /登录|扫码登录|手机登录|短信登录/.test(pageText);
      const verificationRequired = /验证码|安全验证|异常访问|请完成验证|人机验证/.test(pageText);
      return { ready: Boolean(input), authRequired: authRequired || verificationRequired };
    })()`);
    if (state?.authRequired) {
      await notifyUserAttention(
        tabId,
        "文心一言需要登录或验证",
        "请完成文心一言登录或安全验证，然后在插件中点击“登录后继续”。"
      );
      const error = new Error("文心一言页面要求登录或验证");
      error.code = "WAITING_LOGIN";
      throw error;
    }
    if (state?.ready) return;
    await sleep(500);
  }
  throw new Error("未找到文心一言输入框");
}

async function wenxinInputPoint(tabId) {
  return evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const el = [...document.querySelectorAll(
      "div[role='textbox'],textarea,[contenteditable='true']"
    )].find(visible);
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "nearest" });
    el.focus();
    const r = el.getBoundingClientRect();
    return { x: r.left + Math.min(r.width / 2, 160), y: r.top + r.height / 2 };
  })()`);
}

async function typeWenxinQuestion(tabId, question) {
  const point = await wenxinInputPoint(tabId);
  if (!point) throw new Error("输入时文心一言输入框已消失");
  await mouseClick(tabId, point.x, point.y);
  const platformInfo = await chrome.runtime.getPlatformInfo();
  const selectAllModifier = platformInfo.os === "mac" ? 4 : 2;
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key: "a", code: "KeyA", modifiers: selectAllModifier
  });
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key: "a", code: "KeyA", modifiers: selectAllModifier
  });
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key: "Backspace", code: "Backspace"
  });
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key: "Backspace", code: "Backspace"
  });
  await ensureQuestionInputCleared(tabId, readWenxinInputState, "文心一言");
  for (const char of question) {
    await command(tabId, "Input.insertText", { text: char });
    await sleep(randomBetween(45, 110));
  }
}

async function verifyWenxinFinalDomSnapshot(tabId, run) {
  const startedAt = Date.now();
  let snapshot = await readWenxinDomSnapshot(tabId);
  let previousAnswer = String(snapshot?.answer || "").trim();
  let stableRounds = 0;
  const observedLengths = [previousAnswer.length];
  while (Date.now() - startedAt < WENXIN_FINAL_VERIFY_TIMEOUT_MS &&
      stableRounds < WENXIN_FINAL_VERIFY_STABLE_ROUNDS) {
    await sleep(WENXIN_FINAL_VERIFY_INTERVAL_MS);
    const next = await readWenxinDomSnapshot(tabId);
    const nextAnswer = String(next?.answer || "").trim();
    observedLengths.push(nextAnswer.length);
    if (nextAnswer === previousAnswer) {
      stableRounds += 1;
    } else {
      stableRounds = 0;
      previousAnswer = nextAnswer;
    }
    if (nextAnswer.length >= String(snapshot?.answer || "").trim().length) {
      snapshot = next;
    }
  }
  await collectorLog(run.task, "answer.final_verification", {
    tabId,
    elapsedMs: Date.now() - startedAt,
    observedLengths,
    stableRounds,
    requiredStableRounds: WENXIN_FINAL_VERIFY_STABLE_ROUNDS,
    finalAnswerLength: String(snapshot?.answer || "").trim().length,
    networkPending: run.completionSeen && !run.responseFinished && !run.streamEnded
  });
  return snapshot;
}

async function waitForWenxinNetworkPayload(run, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !run.responseFinished) {
    await sleep(200);
  }
}

async function readWenxinInputState(tabId) {
  return evaluate(tabId, `(() => {
    const active = document.activeElement;
    const el = active?.matches?.("div[role='textbox'],textarea,[contenteditable='true']")
      ? active
      : active?.closest?.("div[role='textbox'],textarea,[contenteditable='true']");
    if (!el) return { text: "", focused: false };
    return {
      text: String(typeof el.value === "string" ? el.value : (el.innerText || el.textContent || "")),
      focused: true
    };
  })()`);
}

async function sendWenxinQuestion(tabId) {
  const point = await evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const target = [...document.querySelectorAll(
      "button,[role='button'],[aria-label],[title]"
    )].filter(visible).find(el => {
      const label = [
        el.innerText, el.textContent, el.getAttribute("aria-label"), el.getAttribute("title")
      ].filter(Boolean).join(" ");
      return !el.disabled && el.getAttribute("aria-disabled") !== "true" &&
        /发送|send/i.test(label);
    });
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (point) await mouseClick(tabId, point.x, point.y);
  else await pressEnter(tabId);
}

async function waitForWenxinCompletion(tabId, run) {
  const startedAt = Date.now();
  let lastPollStartedAt = startedAt;
  let activeElapsedMs = 0;
  let suspendedMs = 0;
  let postStreamStartedAtActiveMs = null;
  let nextLogAt = 0;
  let lastAnswer = "";
  let lastAnswerChangedAtActiveMs = 0;
  let stableRounds = 0;
  let lastState = null;
  while (true) {
    const pollStartedAt = Date.now();
    const pollGapMs = Math.max(0, pollStartedAt - lastPollStartedAt);
    const countedPollGapMs = Math.min(
      pollGapMs,
      WENXIN_MAX_COUNTED_POLL_GAP_MS
    );
    const excludedSuspendedMs = Math.max(0, pollGapMs - countedPollGapMs);
    activeElapsedMs += countedPollGapMs;
    suspendedMs += excludedSuspendedMs;
    lastPollStartedAt = pollStartedAt;
    if (excludedSuspendedMs > 0) {
      void collectorLog(run.task, "completion.poll_resumed", {
        tabId,
        pollGapMs,
        countedPollGapMs,
        excludedSuspendedMs,
        activeElapsedMs,
        suspendedMs,
        wallElapsedMs: pollStartedAt - startedAt
      }, "warn");
    }
    const state = await readWenxinDomSnapshot(tabId);
    const networkPending = run.completionSeen &&
      !run.responseFinished && !run.streamEnded;
    if ((run.responseFinished || run.streamEnded) &&
        postStreamStartedAtActiveMs === null) {
      postStreamStartedAtActiveMs = activeElapsedMs;
      void collectorLog(run.task, "completion.post_stream_grace_started", {
        tabId,
        activeElapsedMs,
        suspendedMs,
        wallElapsedMs: Date.now() - startedAt,
        postStreamGraceMs: WENXIN_POST_STREAM_GRACE_MS,
        responseFinished: run.responseFinished,
        streamEnded: run.streamEnded
      });
    }
    lastState = state;
    if (state?.answer && state.answer === lastAnswer) stableRounds += 1;
    else {
      stableRounds = 0;
      if (state?.answer) lastAnswerChangedAtActiveMs = activeElapsedMs;
    }
    lastAnswer = state?.answer || lastAnswer;
    const parsedStream = run.payloads.length
      ? parseWenxinStreamPayloads(run.payloads)
      : null;
    const answerQuietMs = activeElapsedMs - lastAnswerChangedAtActiveMs;
    const domQuietMs = postStreamStartedAtActiveMs === null
      ? 0
      : activeElapsedMs - Math.max(
          postStreamStartedAtActiveMs,
          lastAnswerChangedAtActiveMs
        );
    if (Date.now() >= nextLogAt) {
      nextLogAt = Date.now() + 10_000;
      void collectorLog(run.task, "completion.poll", {
        elapsedMs: Date.now() - startedAt,
        activeElapsedMs,
        suspendedMs,
        pollGapMs,
        tabId,
        completionSeen: run.completionSeen,
        responseFinished: run.responseFinished,
        streamEnded: run.streamEnded,
        networkPending,
        answerLength: lastAnswer.length,
        answerBlockCount: state?.blockCount || 0,
        answerBlockLengths: state?.blockLengths || [],
        answerUsedFallback: Boolean(state?.usedFallback),
        stableRounds,
        generating: Boolean(state?.generating),
        answerFinished: Boolean(state?.answerFinished),
        explicitComplete: Boolean(state?.explicitComplete),
        feedbackVisible: Boolean(state?.feedbackVisible),
        followupsVisible: Boolean(state?.followupsVisible),
        finalUiVisible: Boolean(state?.finalUiVisible),
        domQuietMs,
        answerQuietMs,
        qaStatus: state?.qaStatus || "",
        answerStatus: state?.answerStatus || "",
        networkAnswerLength: parsedStream?.answer.length || 0,
        networkAnswerReliable: Boolean(parsedStream?.reliableAnswer)
      });
    }
    if (parsedStream?.reliableAnswer) {
      void collectorLog(run.task, "completion.accepted", {
        reason: "network_complete_answer",
        answerLength: parsedStream.answer.length,
        stream: parsedStream.diagnostics
      });
      return;
    }
    if (run.streamEnded && !state?.generating && lastAnswer.length >= 20 &&
        domQuietMs >= WENXIN_DOM_QUIET_AFTER_STREAM_MS) {
      void collectorLog(run.task, "completion.accepted", {
        reason: "post_stream_dom_quiet",
        answerLength: lastAnswer.length,
        answerBlockCount: state?.blockCount || 0,
        answerBlockLengths: state?.blockLengths || [],
        stableRounds,
        domQuietMs,
        requiredQuietMs: WENXIN_DOM_QUIET_AFTER_STREAM_MS,
        stream: parsedStream?.diagnostics || null
      });
      return;
    }
    // COMPLETE 代表服务端生成状态，不保证页面逐字渲染已经追平。
    // 仅在正文长时间完全不再增长时才允许它作为网络流未关闭的最终兜底。
    if (state?.explicitComplete && !state?.generating &&
        lastAnswer.length >= 20 &&
        answerQuietMs >= WENXIN_DOM_QUIET_WITH_PENDING_STREAM_MS) {
      void collectorLog(run.task, "completion.accepted", {
        reason: "explicit_dom_long_quiet",
        answerLength: lastAnswer.length,
        answerBlockCount: state?.blockCount || 0,
        answerBlockLengths: state?.blockLengths || [],
        stableRounds,
        answerQuietMs,
        requiredQuietMs: WENXIN_DOM_QUIET_WITH_PENDING_STREAM_MS,
        networkPending,
        qaStatus: state?.qaStatus || "",
        answerStatus: state?.answerStatus || ""
      });
      return;
    }
    if (!run.streamEnded && !networkPending &&
        (state?.feedbackVisible || state?.followupsVisible) && !state?.generating &&
        lastAnswer.length >= 20 && stableRounds >= 3 &&
        answerQuietMs >= WENXIN_DOM_QUIET_AFTER_STREAM_MS) {
      void collectorLog(run.task, "completion.accepted", {
        reason: "feedback_or_followups",
        answerLength: lastAnswer.length,
        answerBlockCount: state?.blockCount || 0,
        answerBlockLengths: state?.blockLengths || [],
        stableRounds,
        answerQuietMs,
        requiredQuietMs: WENXIN_DOM_QUIET_AFTER_STREAM_MS
      });
      return;
    }
    if (!run.streamEnded && !networkPending && state?.answerFinished && !state?.generating &&
        lastAnswer.length >= 20 && stableRounds >= 4 &&
        answerQuietMs >= WENXIN_DOM_QUIET_AFTER_STREAM_MS) {
      void collectorLog(run.task, "completion.accepted", {
        reason: "answer_finished_dom",
        answerLength: lastAnswer.length,
        answerBlockCount: state?.blockCount || 0,
        answerBlockLengths: state?.blockLengths || [],
        stableRounds,
        answerQuietMs,
        requiredQuietMs: WENXIN_DOM_QUIET_AFTER_STREAM_MS
      });
      return;
    }
    if (!run.streamEnded && !networkPending &&
        state?.finalUiVisible && !state?.generating &&
        lastAnswer.length >= 20 && stableRounds >= 10 &&
        answerQuietMs >= WENXIN_DOM_QUIET_AFTER_STREAM_MS) {
      void collectorLog(run.task, "completion.accepted", {
        reason: "final_ui",
        answerLength: lastAnswer.length,
        answerBlockCount: state?.blockCount || 0,
        answerBlockLengths: state?.blockLengths || [],
        stableRounds,
        answerQuietMs,
        requiredQuietMs: WENXIN_DOM_QUIET_AFTER_STREAM_MS
      });
      return;
    }
    if (!run.streamEnded && !networkPending && !state?.generating &&
        lastAnswer.length >= 80 && stableRounds >= 15 &&
        answerQuietMs >= WENXIN_DOM_QUIET_WITH_PENDING_STREAM_MS) {
      void collectorLog(run.task, "completion.accepted", {
        reason: "stable_dom_fallback",
        answerLength: lastAnswer.length,
        answerBlockCount: state?.blockCount || 0,
        answerBlockLengths: state?.blockLengths || [],
        stableRounds,
        answerQuietMs,
        requiredQuietMs: WENXIN_DOM_QUIET_WITH_PENDING_STREAM_MS
      });
      return;
    }
    const activeTimeoutMs = postStreamStartedAtActiveMs === null
      ? WENXIN_TASK_TIMEOUT_MS
      : postStreamStartedAtActiveMs + WENXIN_POST_STREAM_GRACE_MS;
    if (activeElapsedMs >= activeTimeoutMs) break;
    await sleep(POLL_MS);
  }
  void collectorLog(run.task, "completion.timeout", {
    elapsedMs: Date.now() - startedAt,
    activeElapsedMs,
    suspendedMs,
    postStreamStartedAtActiveMs,
    postStreamGraceMs: WENXIN_POST_STREAM_GRACE_MS,
    tabId,
    completionSeen: run.completionSeen,
    responseFinished: run.responseFinished,
    streamEnded: run.streamEnded,
    answerLength: lastAnswer.length,
    stableRounds,
    lastState: lastState ? {
      ...lastState,
      answer: undefined,
      answerStart: lastAnswer.slice(0, 120),
      answerEnd: lastAnswer.slice(-120)
    } : null
  }, "error");
  throw new Error("等待文心一言回答完成超时");
}

async function extractWenxinDomAnswer(tabId) {
  const snapshot = await readWenxinDomSnapshot(tabId);
  return String(snapshot?.answer || "").trim();
}

async function readWenxinDomSnapshot(tabId) {
  return evaluate(tabId, `(() => {
    const toMarkdown = (${DOM_ELEMENT_TO_MARKDOWN_SOURCE});
    const normalize = value => String(value || "")
      .replace(/\\u00a0/g, " ")
      .replace(/[ \\t]+\\n/g, "\\n")
      .replace(/\\n{3,}/g, "\\n\\n")
      .trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const entries = [...document.querySelectorAll(".ai-entry")].filter(visible);
    const latestAnswerBox = [...document.querySelectorAll(
      ".last-answer-box,.answer-box,.conversation-flow-answer-container"
    )].filter(visible).at(-1);
    const root = entries.at(-1) || latestAnswerBox || document;
    let markdownNodes = [...root.querySelectorAll(
      ".ai-entry-block.ai-markdown .marklang"
    )];
    if (!markdownNodes.length) {
      markdownNodes = [...root.querySelectorAll(".marklang")];
    }
    const rawBlocks = markdownNodes
      .filter(visible)
      .map(el => normalize(el.innerText || el.textContent))
      .filter(text => text.length > 0);
    const blocks = rawBlocks.filter(
      (text, index) => index === 0 || text !== rawBlocks[index - 1]
    );
    const answers = [...root.querySelectorAll("#answer_text_id")].filter(visible);
    const markdownBlocks = markdownNodes
      .filter(visible)
      .map(el => toMarkdown(el))
      .filter((text, index, values) => text.length > 0 &&
        (index === 0 || text !== values[index - 1]));
    const fallbackNode = answers.at(-1);
    const fallbackAnswer = normalize(
      fallbackNode?.innerText || fallbackNode?.textContent || ""
    );
    const answer = blocks.length ? blocks.join("\\n\\n") : fallbackAnswer;
    const markdown = markdownBlocks.length
      ? markdownBlocks.join("\\n\\n")
      : toMarkdown(fallbackNode);
    const rootText = normalize(root.innerText || root.textContent || "");
    const qaContainer = root.closest?.(".chat-qa-container") ||
      latestAnswerBox?.closest?.(".chat-qa-container");
    const answerContainer = root.closest?.(".cs-answer-container") ||
      root.querySelector?.(".cs-answer-container");
    const qaStatus = String(qaContainer?.getAttribute("data-chat-status") || "")
      .trim().toUpperCase();
    const answerStatus = String(answerContainer?.getAttribute("data-status") || "")
      .trim().toUpperCase();
    const explicitComplete = qaStatus === "COMPLETE" || qaStatus === "COMPLETED" ||
      answerStatus === "COMPLETE" || answerStatus === "COMPLETED";
    const generating = /正在生成中|生成中|思考中|回答生成中|内容生成中|智能体回答中|回答中，请等待/.test(
      answer
    ) || [...document.querySelectorAll("button,[role='button'],a")]
      .filter(visible)
      .some(el => /^(停止生成|停止回答|停止输出)$/.test(
        normalize(el.innerText || el.textContent)
      ));
    const hasCopy = [...root.querySelectorAll(
      "div[class*='copy__'],button,[role='button'],[aria-label],[title]"
    )].filter(visible).some(el => /复制|copy/i.test(
      [
        el.innerText, el.textContent, el.getAttribute("aria-label"), el.getAttribute("title"),
        el.className
      ].filter(Boolean).join(" ")
    ));
    const hasReferenceMarker = /共参考\\s*\\d+\\s*篇资料|搜索[^\\s]{0,12}\\d+\\s*篇资料|参考\\s*\\d+/.test(
      rootText
    );
    const answerFinished = [...root.querySelectorAll("[class*='answer-finished']")]
      .filter(visible)
      .some(el => !el.closest(".ai-thinking-steps"));
    const feedbackVisible = [...root.querySelectorAll(
      ".answer-feedback-wrapper,[class*='answer-feedback']"
    )].filter(visible).length > 0;
    const followupsVisible = [...root.querySelectorAll(
      ".answer-ask-container,[class*='answer-ask-wrapper']"
    )].filter(visible).some(el => normalize(el.innerText || el.textContent).length >= 10);
    return {
      answer,
      markdown,
      blockCount: blocks.length,
      blockLengths: blocks.map(text => text.length),
      usedFallback: !blocks.length && Boolean(fallbackAnswer),
      rootClass: root === document ? "document" : String(root.className || ""),
      generating,
      answerFinished,
      explicitComplete,
      qaStatus,
      answerStatus,
      feedbackVisible,
      followupsVisible,
      finalUiVisible: answerFinished || hasCopy || hasReferenceMarker
    };
  })()`);
}

async function extractWenxinUiReferences(tabId) {
  const embeddedReferences = await readWenxinDomReferences(tabId);
  if (embeddedReferences.length) return embeddedReferences;

  const point = await evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const pattern = /(?:共参考\\s*\\d+\\s*篇资料|参考\\s*\\d+(?:\\s*个网页)?|搜索[^\\s]{0,12}\\d+\\s*篇资料)/;
    const target = [...document.querySelectorAll(
      "button,[role='button'],a,div,span"
    )].filter(visible).find(el => pattern.test(normalize(el.innerText || el.textContent)));
    if (!target) return null;
    const clickable = target.closest("button,[role='button'],a") || target;
    clickable.scrollIntoView({ block: "center", inline: "nearest" });
    const r = clickable.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (point) {
    await mouseClick(tabId, point.x, point.y);
    await sleep(1_000);
  }
  return readWenxinDomReferences(tabId);
}

async function readWenxinDomReferences(tabId) {
  return evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
    const externalUrl = value => {
      try {
        const url = new URL(value, document.baseURI);
        return /^https?:$/.test(url.protocol) &&
          !/^(?:chat\\.baidu|yiyan\\.baidu)\\.com$/.test(url.hostname) ? url.href : "";
      } catch { return ""; }
    };
    const seen = new Set();
    const roots = [...document.querySelectorAll(
      "ol[class*='reference-list'],ol[class*='_reference_'][data-show-ext]"
    )];
    const references = [];
    for (const root of roots) {
      for (const item of root.querySelectorAll(
        "li[data-long-press-ext-info],li[data-url],li[data-href]"
      )) {
        let metadata = {};
        try {
          metadata = JSON.parse(item.getAttribute("data-long-press-ext-info") || "{}");
        } catch {}
        const url = externalUrl(
          metadata.link || metadata.url ||
          item.getAttribute("data-url") || item.getAttribute("data-href")
        );
        if (!url || seen.has(url)) continue;
        seen.add(url);
        references.push({
          url,
          title: normalize(
            metadata.linkTitle || metadata.title ||
            item.querySelector("[class*='_text_']")?.textContent ||
            item.innerText || item.textContent
          ) || new URL(url).hostname
        });
      }
    }
    return references.slice(0, 50);
  })()`);
}

async function runQianwenTask(task) {
  console.info("[collector] qianwen task started", { taskId: task.id, question: task.question });
  let tab;
  let run;
  try {
    await withSubmissionQueue(task, async () => {
      await setState("running", "正在准备千问标签页…", task);
      tab = await findAndAttachPlatformTab("qianwen");
      task.tabId = tab.id;
      task.pageUrl = tab.url || "";
      void collectorLog(task, "tab.attached", {
        tabId: tab.id,
        windowId: tab.windowId,
        url: sanitizeLogUrl(tab.url)
      });
      run = {
        task,
        tabId: tab.id,
        windowId: tab.windowId,
        acceptCompletionEvents: false,
        completionSeen: false,
        completionUrls: [],
        responseIds: new Set(),
        payloads: [],
        responseFinished: false,
        streamEnded: false
      };
      activeRuns.set(tab.id, run);
      await command(tab.id, "Network.enable");
      await command(tab.id, "Runtime.enable");
      await activatePlatformTab(tab);
      await ensureFreshQianwenConversation(tab.id);
      await setState("running", "等待千问输入框就绪…", task);
      const readyInput = await waitForQianwenInput(tab.id, 30_000);
      void collectorLog(task, "qianwen.input_ready", {
        tabId: tab.id,
        selector: readyInput?.selector || "unknown"
      });
      await setState("running", "正在向千问输入问题…", task);
      await typeQianwenQuestion(tab.id, task.question);
      const inputState = await readQianwenInputState(tab.id);
      void collectorLog(task, "qianwen.input_typed", {
        tabId: tab.id,
        selector: inputState?.selector || "unknown",
        focused: Boolean(inputState?.focused),
        expectedLength: task.question.length,
        actualLength: inputState?.text?.length || 0,
        contentMatched: compact(inputState?.text) === compact(task.question)
      });
      if (!inputState?.focused || compact(inputState.text) !== compact(task.question)) {
        throw new Error(
          `问题未写入千问输入框（焦点=${Boolean(inputState?.focused)}，` +
          `当前${inputState?.text?.length || 0}字）`
        );
      }
      await setState("running", `千问问题已输入（${inputState.text.length}字），稍后发送…`, task);
      await sleep(randomBetween(1_000, 5_000));
      await withFocusedCollectorWindowForSubmission(tab, task, async () => {
        await ensurePlatformTabActiveForSubmission(tab, task);
        await recordQianwenSendAttempt(task);
        beginSubmission(run);
        const sendMethod = await sendQianwenQuestion(tab.id);
        void collectorLog(task, "qianwen.submit_action", {
          tabId: tab.id,
          method: sendMethod
        });
        await setState("running", "已向千问提交，正在确认对话请求…", task);
        await waitForPlatformRequest(tab, run);
      });
    });
    const conversationTab = await chrome.tabs.get(tab.id);
    task.pageUrl = conversationTab.url || task.pageUrl;

    await setState("running", "千问已收到问题，等待回答完成…", task);
    const completion = await withParallelResultQueue(
      task,
      () => waitForQianwenCompletion(tab.id, run)
    );
    await sleep(500);
    const parsed = parseQianwenPayloads(run.payloads);
    const domSnapshot = await extractQianwenDomSnapshot(tab.id);
    const domAnswer = String(domSnapshot?.answer || "").trim();
    const domMarkdown = String(domSnapshot?.markdown || "").trim();
    const safeDomAnswer =
      isQianwenAnswerContaminated(domAnswer) || isQianwenAnswerPrelude(domAnswer)
        ? "" : domAnswer;
    const safeDomMarkdown =
      isQianwenAnswerContaminated(domMarkdown) || isQianwenAnswerPrelude(domMarkdown)
        ? "" : domMarkdown;
    const safeNetworkAnswer =
      isQianwenAnswerContaminated(parsed.answer) || isQianwenAnswerPrelude(parsed.answer)
        ? "" : parsed.answer;
    if (domAnswer && !safeDomAnswer) {
      void collectorLog(task, "answer.dom_rejected", {
        reason: "qianwen_non_answer_content",
        answerLength: domAnswer.length,
        answerStart: domAnswer.slice(0, 160)
      }, "warn");
    }
    if (parsed.answer && !safeNetworkAnswer) {
      void collectorLog(task, "answer.network_rejected", {
        reason: "qianwen_non_answer_content",
        answerLength: parsed.answer.length,
        answerStart: parsed.answer.slice(0, 160)
      }, "warn");
    }
    const selection = selectQianwenFinalAnswer(
      safeNetworkAnswer, safeDomAnswer, safeDomMarkdown,
      parsed.diagnostics.selectedTrusted
    );
    const answer = selection.answer;
    const answerSource = selection.source;
    const markdownAnswer = selection.markdown;
    await collectorLog(task, "answer.selection", {
      selectedSource: answerSource,
      selectedAnswerLength: answer.length,
      qianwenRefusalResponse: isQianwenRefusalResponse(answer),
      networkAnswerLength: parsed.answer.length,
      networkAnswerRejected: Boolean(parsed.answer && !safeNetworkAnswer),
      domAnswerLength: domAnswer.length,
      domAnswerRejected: Boolean(domAnswer && !safeDomAnswer),
      domIsPrefixOfNetwork: Boolean(
        safeDomAnswer && safeNetworkAnswer && safeNetworkAnswer.startsWith(safeDomAnswer)
      ),
      networkAnswerStart: safeNetworkAnswer.slice(0, 120),
      networkAnswerEnd: safeNetworkAnswer.slice(-120),
      domAnswerStart: safeDomAnswer.slice(0, 120),
      domAnswerEnd: safeDomAnswer.slice(-120),
      completion,
      domSnapshot: {
        domCompleted: Boolean(domSnapshot?.domCompleted),
        candidateCount: Number(domSnapshot?.candidateCount || 0),
        assistantCandidateCount: Number(domSnapshot?.assistantCandidateCount || 0),
        selectedInAssistantMessage: Boolean(domSnapshot?.selectedInAssistantMessage),
        selectedInSideContent: Boolean(domSnapshot?.selectedInSideContent)
      },
      networkParse: parsed.diagnostics
    });
    if (!answer) throw new Error("千问回答完成，但未提取到正文");
    if (isQianwenRefusalResponse(answer)) {
      void collectorLog(task, "answer.rejected", {
        reason: "qianwen_refusal_response",
        answerLength: answer.length,
        answerSource
      }, "warn");
      await pauseQianwenAfterRefusal(task);
      throw new QianwenRefusalResponseError();
    }
    if (isPlatformErrorAnswer(answer)) {
      throw new Error(`千问返回异常：${answer.slice(0, 160)}`);
    }
    const domReferences = await withBrowserInteraction(async () => {
      await activatePlatformTab(tab);
      return extractQianwenUiReferences(tab.id);
    });
    const rawReferences = parsed.references.length ? parsed.references : domReferences;
    const references = rawReferences.map((reference) => ({
      ...reference,
      title: safeReferenceTitle(reference.title, reference.url)
    }));
    const queryDiagnostics = repairQueryDiagnostics(parsed.queryDiagnostics);
    const result = {
      task_id: task.id,
      parent_task_id: task.parentId,
      platform: "qianwen",
      question: task.question,
      status: "success",
      result: {
        message: answer,
        messageMarkdown: markdownAnswer,
        thought: null,
        references,
        searchQueries: searchQueriesFromDiagnostics(queryDiagnostics, task.question)
      },
      diagnostics: {
        query_diagnostics: queryDiagnostics,
        answer_source: answerSource === "network" ? "network_markdown" :
          (safeDomMarkdown ? "dom_markdown" : "dom_text_fallback"),
        dom_markdown_length: safeDomMarkdown.length,
        extension_version: chrome.runtime.getManifest().version,
        network_answer_length: parsed.answer.length,
        dom_answer_length: domAnswer.length,
        dom_answer_rejected: Boolean(domAnswer && !safeDomAnswer),
        network_answer_rejected: Boolean(parsed.answer && !safeNetworkAnswer),
        completion_reason: completion.reason,
        completion_request_count: run.completionUrls.length,
        payload_count: run.payloads.length,
        reference_count: references.length,
        reference_source: parsed.references.length ? "network" :
          (domReferences.length ? "ui" : "none"),
        tab_id: tab.id,
        page_url: (await chrome.tabs.get(tab.id)).url
      },
      finished_at: new Date().toISOString()
    };
    const successState = {
      status: "success",
      message: `千问采集完成：回答 ${answer.length} 字，引用 ${references.length} 条`,
      task: publicTask(task),
      result
    };
    await chrome.storage.local.set({ collectorState: successState });
    await upsertHistory(successState);
    await completeSubmissionReceipt(task, result);
  } finally {
    if (tab?.id) {
      activeRuns.delete(tab.id);
      await detach(tab.id);
    }
  }
}

async function ensureFreshQianwenConversation(tabId) {
  const before = await readConversationSnapshot(tabId, "qianwen");
  await logConversationSnapshot(tabId, "qianwen", "conversation.before", before);
  if (isFreshConversationSnapshot(before)) {
    await logConversationSnapshot(tabId, "qianwen", "conversation.reset_verified", before);
    return;
  }

  const point = await evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const matches = text => /^(?:新建会话(?:\\s*Ctrl\\s*K)?|新建对话|新对话|new\\s*chat)$/i
      .test(normalize(text));
    const target = [...document.querySelectorAll(
      "nav button,nav a,aside button,aside a,header button,header a," +
      "[role='navigation'] button,[role='navigation'] a,button,[role='button'],a"
    )].filter(visible).find(el => matches(
      el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title")
    ));
    if (!target) return null;
    target.scrollIntoView({ block: "center", inline: "nearest" });
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (point) {
    void collectorLog(activeRuns.get(tabId)?.task, "conversation.reset_action", {
      tabId,
      platform: "qianwen",
      method: "new_chat_button"
    });
    await mouseClick(tabId, point.x, point.y);
  } else {
    const platformInfo = await chrome.runtime.getPlatformInfo();
    const modifiers = platformInfo.os === "mac" ? 4 : 2;
    void collectorLog(activeRuns.get(tabId)?.task, "conversation.reset_action", {
      tabId,
      platform: "qianwen",
      method: "keyboard_shortcut"
    });
    await command(tabId, "Input.dispatchKeyEvent", {
      type: "keyDown", key: "k", code: "KeyK", modifiers
    });
    await command(tabId, "Input.dispatchKeyEvent", {
      type: "keyUp", key: "k", code: "KeyK", modifiers
    });
  }
  if (await waitForFreshConversation(tabId, "qianwen", before, 5_000)) return;
  await navigateToFreshConversation(tabId, "qianwen", QIANWEN_URL, before);
}

async function waitForQianwenInput(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await evaluate(tabId, `(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" &&
          s.visibility !== "hidden";
      };
      const input = [...document.querySelectorAll(
        "[data-slate-editor='true'][contenteditable='true'][role='textbox']," +
        "[class*='chatTextarea'] textarea,[class*='textareaWrap'] textarea," +
        "textarea,[contenteditable='true'],[role='textbox']"
      )].find(visible);
      const pageText = String(document.body?.innerText || "");
      const authRequired = !input && /登录|扫码|手机号|验证码|log\\s*in|sign\\s*in/i.test(pageText);
      const verificationRequired = /安全验证|人机验证|滑块|异常访问|captcha/i.test(pageText);
      return {
        ready: Boolean(input),
        authRequired: authRequired || verificationRequired,
        selector: input ? [
          input.tagName.toLowerCase(),
          input.id ? "#" + input.id : "",
          input.className ? "." + String(input.className).trim().replace(/\\s+/g, ".") : "",
          input.getAttribute("role") ? "[role='" + input.getAttribute("role") + "']" : ""
        ].join("").slice(0, 300) : ""
      };
    })()`);
    if (state?.authRequired) {
      await notifyUserAttention(
        tabId,
        "千问需要登录或验证",
        "请完成千问登录或安全验证，然后在插件中点击“登录后继续”。"
      );
      const error = new Error("千问页面要求登录或验证");
      error.code = "WAITING_LOGIN";
      throw error;
    }
    if (state?.ready) return state;
    await sleep(500);
  }
  throw new Error("未找到千问输入框");
}

async function qianwenInputPoint(tabId) {
  return evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const el = [...document.querySelectorAll(
      "[data-slate-editor='true'][contenteditable='true'][role='textbox']," +
      "[class*='chatTextarea'] textarea,[class*='textareaWrap'] textarea," +
      "textarea,[contenteditable='true'],[role='textbox']"
    )].find(visible);
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "nearest" });
    el.focus();
    const r = el.getBoundingClientRect();
    return { x: r.left + Math.min(r.width / 2, 160), y: r.top + r.height / 2 };
  })()`);
}

async function typeQianwenQuestion(tabId, question) {
  const point = await qianwenInputPoint(tabId);
  if (!point) throw new Error("输入时千问输入框已消失");
  await mouseClick(tabId, point.x, point.y);

  const selected = await evaluate(tabId, `(() => {
    const el = document.querySelector(
      "[data-slate-editor='true'][contenteditable='true'][role='textbox']"
    );
    if (!el) return false;
    el.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  })()`);
  if (!selected) throw new Error("千问输入框内容无法选中");

  const [firstChar = "", ...remainingChars] = [...question];
  if (firstChar) {
    await command(tabId, "Input.insertText", { text: firstChar });
  }
  for (const char of remainingChars) {
    await command(tabId, "Input.insertText", { text: char });
    await sleep(randomBetween(45, 110));
  }
  await sleep(150);
  const inputState = await readQianwenInputState(tabId);
  if (compact(inputState?.text) !== compact(question)) {
    throw new Error(
      `千问输入内容替换失败（期望${question.length}字，当前${inputState?.text?.length || 0}字）`
    );
  }
}

async function readQianwenInputState(tabId) {
  return evaluate(tabId, `(() => {
    const active = document.activeElement;
    const el = active?.matches?.(
      "[data-slate-editor='true'][contenteditable='true'][role='textbox'],textarea"
    ) ? active : active?.closest?.(
      "[data-slate-editor='true'][contenteditable='true'][role='textbox'],textarea"
    );
    if (!el) return { text: "", focused: false, selector: "" };
    let text = "";
    if (typeof el.value === "string") {
      text = el.value;
    } else {
      const clone = el.cloneNode(true);
      clone.querySelectorAll(
        "[data-slate-placeholder='true'],[data-slate-zero-width]"
      ).forEach(node => node.remove());
      text = clone.innerText || clone.textContent || "";
    }
    return {
      text: String(text).replace(/\\uFEFF/g, ""),
      focused: true,
      selector: [
        el.tagName.toLowerCase(),
        el.id ? "#" + el.id : "",
        el.className ? "." + String(el.className).trim().replace(/\\s+/g, ".") : "",
        el.getAttribute("role") ? "[role='" + el.getAttribute("role") + "']" : ""
      ].join("").slice(0, 300)
    };
  })()`);
}

async function sendQianwenQuestion(tabId) {
  const point = await evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const target = [...document.querySelectorAll(
      "[class*='send'],button[aria-label*='发送'],button[title*='发送']," +
      "button[aria-label*='Send'],button[title*='Send']"
    )].filter(visible).find(el => !el.disabled && el.getAttribute("aria-disabled") !== "true");
    if (!target) return null;
    const clickable = target.closest("button,[role='button']") || target;
    const r = clickable.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (point) {
    await mouseClick(tabId, point.x, point.y);
    return "send_button";
  }
  await pressEnter(tabId);
  return "enter_key_fallback";
}

async function waitForQianwenCompletion(tabId, run) {
  const deadline = Date.now() + TASK_TIMEOUT_MS;
  const startedAt = Date.now();
  let lastAnswer = "";
  let stableRounds = 0;
  let streamEndedObservedAt = 0;
  let lastLoggedSignature = "";
  let lastLoggedAt = 0;
  while (Date.now() < deadline) {
    const state = await evaluate(tabId, qianwenDomSnapshotScript());
    const uiState = await evaluate(tabId, `(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" &&
          s.visibility !== "hidden";
      };
      const generating = [...document.querySelectorAll("button,[role='button']")]
        .filter(visible).some(el => /停止|stop/i.test(
          el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || ""
        ));
      const finalUiVisible = [...document.querySelectorAll(
        "button,[role='button'],[aria-label],[title]"
      )].filter(visible).some(el => /复制|copy|重新生成|regenerate|点赞|like|点踩|dislike/i.test(
        [
          el.innerText, el.textContent, el.getAttribute("aria-label"), el.getAttribute("title")
        ].filter(Boolean).join(" ")
      ));
      return { generating, finalUiVisible };
    })()`);
    if (state?.answer && state.answer === lastAnswer) stableRounds += 1;
    else stableRounds = 0;
    lastAnswer = state?.answer || lastAnswer;
    const parsed = run.streamEnded ? parseQianwenPayloads(run.payloads) : null;
    if (run.streamEnded && !streamEndedObservedAt) streamEndedObservedAt = Date.now();
    const snapshotDetails = {
      elapsedMs: Date.now() - startedAt,
      streamEnded: run.streamEnded,
      responseFinished: run.responseFinished,
      payloadCount: run.payloads.length,
      generating: Boolean(uiState?.generating),
      finalUiVisible: Boolean(uiState?.finalUiVisible),
      domAnswerLength: lastAnswer.length,
      domCompleted: Boolean(state?.domCompleted),
      domCandidateCount: Number(state?.candidateCount || 0),
      domAssistantCandidateCount: Number(state?.assistantCandidateCount || 0),
      domSelectedInAssistantMessage: Boolean(state?.selectedInAssistantMessage),
      domSelectedInSideContent: Boolean(state?.selectedInSideContent),
      domMarkdownRootCount: Number(state?.markdownRootCount || 0),
      domVisibleMarkdownRootCount: Number(state?.visibleMarkdownRootCount || 0),
      stableRounds,
      networkAnswerLength: parsed?.answer.length || 0,
      networkAnswerCandidateCount: parsed?.diagnostics?.answerCandidateCount || 0,
      networkCompleteCandidateCount: parsed?.diagnostics?.completeCandidateCount || 0,
      networkTrustedAnswer: Boolean(parsed?.diagnostics?.selectedTrusted),
      networkSelectedPath: parsed?.diagnostics?.selectedPath || ""
    };
    const signature = JSON.stringify({
      ...snapshotDetails,
      elapsedMs: 0,
      stableRounds: Math.min(stableRounds, 3)
    });
    if (signature !== lastLoggedSignature || Date.now() - lastLoggedAt >= 10_000) {
      void collectorLog(run.task, "qianwen.completion_snapshot", snapshotDetails);
      lastLoggedSignature = signature;
      lastLoggedAt = Date.now();
    }
    if (state?.domCompleted && !uiState?.generating &&
        (uiState?.finalUiVisible || run.streamEnded) && lastAnswer.length >= 20) {
      return logQianwenCompletionDetected(run.task, "dom_completed", snapshotDetails);
    }
    if (!uiState?.generating && uiState?.finalUiVisible &&
        lastAnswer.length >= 20 && stableRounds >= 2) {
      return logQianwenCompletionDetected(run.task, "final_ui_dom_stable", snapshotDetails);
    }
    const networkAnswer = parsed?.answer || "";
    if (run.streamEnded && networkAnswer.length >= 20 &&
        parsed?.diagnostics?.selectedTrusted) {
      return logQianwenCompletionDetected(run.task, "network_stream_complete", snapshotDetails);
    }
    // 千问的完成 class 有时晚于流式接口结束，甚至不会被当前轮询观察到。
    // 网络流已经结束且正文连续多轮不再变化时，回答同样可以判定完成。
    if (run.streamEnded && lastAnswer.length >= 20 && stableRounds >= 3) {
      return logQianwenCompletionDetected(run.task, "network_complete_dom_stable", snapshotDetails);
    }
    if (streamEndedObservedAt &&
        Date.now() - streamEndedObservedAt >= QIANWEN_POST_STREAM_DOM_GRACE_MS) {
      throw new Error(
        `千问网络流已结束，但未找到完整回答（网络候选 ${networkAnswer.length} 字，` +
        `页面正文 ${lastAnswer.length} 字）`
      );
    }
    await sleep(POLL_MS);
  }
  throw new Error("等待千问回答完成超时");
}

async function logQianwenCompletionDetected(task, reason, details) {
  const result = { reason, ...details };
  await collectorLog(task, "qianwen.completion_detected", result);
  return result;
}

function qianwenDomSnapshotScript() {
  return `(() => {
    const toMarkdown = (${DOM_ELEMENT_TO_MARKDOWN_SOURCE});
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const textOf = el => {
      if (!el) return "";
      const clone = el.cloneNode(true);
      clone.querySelectorAll(
        "style,script,noscript,template,svg,canvas,iframe"
      ).forEach(node => node.remove());
      return String(clone.innerText || clone.textContent || "").trim();
    };
    const contaminated = value => {
      const text = String(value || "");
      if (/<style(?:\\s|>)/i.test(text) || /<\\/style>/i.test(text)) return true;
      const low = text.toLowerCase();
      const signals = [
        "--quark-style-", "box-sizing:border-box", "box-sizing: border-box",
        "position:absolute", "position: absolute", "padding-top:",
        ".video-item-", "var(--quark-"
      ];
      return signals.filter(signal => low.includes(signal)).length >= 3;
    };
    const inSideContent = el => Boolean(el.closest(
      "aside,[role='dialog'],[role='complementary']," +
      "[class*='article-detail'],[class*='articleDetail']," +
      "[class*='source-detail'],[class*='sourceDetail']," +
      "[class*='reference-detail'],[class*='referenceDetail']," +
      "[class*='side-panel'],[class*='sidePanel']," +
      "[class*='drawer'],[class*='modal']"
    ));
    const inAssistantMessage = el => Boolean(el.closest(
      "[data-message-author-role='assistant'],[data-message-role='assistant']," +
      "[data-role='assistant'],[class*='assistant-message']," +
      "[class*='assistantMessage'],[class*='answer-item'],[class*='answerItem']"
    ));
    const markdownRoots = [...new Set(document.querySelectorAll(
      ".qk-markdown-complete,.qk-markdown"
    ))];
    const visibleMarkdownRoots = markdownRoots.filter(visible);
    const fallbackRoots = markdownRoots.length ? [] : [...document.querySelectorAll(
      "[data-message-author-role='assistant'],[data-message-role='assistant']," +
      "[data-role='assistant']"
    )];
    // 后台窗口可能暂时没有布局尺寸，但回答节点已挂载到 DOM。
    const roots = [...markdownRoots, ...fallbackRoots];
    const candidates = roots
      .map((root, index) => ({
        root,
        index,
        answer: textOf(root),
        completed: root.classList.contains("qk-markdown-complete"),
        assistant: inAssistantMessage(root),
        sideContent: inSideContent(root)
      }))
      .filter(item => item.answer && !contaminated(item.answer));
    const assistantCandidates = candidates.filter(item => item.assistant);
    const mainCandidates = candidates.filter(item => !item.sideContent);
    const pool = assistantCandidates.length
      ? assistantCandidates
      : mainCandidates;
    const completed = pool.filter(item => item.completed);
    const selected = completed.at(-1) || pool.at(-1) || null;
    return {
      answer: selected?.answer || "",
      markdown: toMarkdown(selected?.root),
      domCompleted: Boolean(selected?.completed),
      candidateCount: candidates.length,
      markdownRootCount: markdownRoots.length,
      visibleMarkdownRootCount: visibleMarkdownRoots.length,
      assistantCandidateCount: assistantCandidates.length,
      selectedInAssistantMessage: Boolean(selected?.assistant),
      selectedInSideContent: Boolean(selected?.sideContent)
    };
  })()`;
}

async function extractQianwenDomSnapshot(tabId) {
  return evaluate(tabId, qianwenDomSnapshotScript());
}

async function extractQianwenUiReferences(tabId) {
  return evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
    const externalUrl = value => {
      try {
        const url = new URL(value, document.baseURI);
        return /^https?:$/.test(url.protocol) && !/(^|\\.)qianwen\\.com$/.test(url.hostname)
          ? url.href : "";
      } catch { return ""; }
    };
    const roots = [...document.querySelectorAll(
      "[data-message-author-role='assistant'],[class*='answerItem']," +
      "[class*='source'],[class*='reference'],[class*='citation']"
    )];
    const root = roots.at(-1);
    if (!root) return [];
    const seen = new Set();
    return [...root.querySelectorAll(
      "a[href],[data-url],[data-href],[data-link],[data-source-url]"
    )].map(el => {
      const url = externalUrl(
        el.href || el.getAttribute("data-url") || el.getAttribute("data-href") ||
        el.getAttribute("data-link") || el.getAttribute("data-source-url")
      );
      return {
        url,
        title: normalize(
          el.getAttribute("title") || el.getAttribute("aria-label") ||
          el.innerText || el.textContent
        )
      };
    }).filter(item => item.url && !seen.has(item.url) && seen.add(item.url))
      .map(item => ({ ...item, title: item.title || new URL(item.url).hostname }))
      .slice(0, 50);
  })()`);
}

async function findOrCreatePlatformTab(platform) {
  const collectorWindow = await ensureCollectorWindow();
  let existingId = platformTabs.get(platform);
  if (!existingId) {
    const patterns = platform === "yuanbao"
      ? ["https://yuanbao.tencent.com/*"]
      : (platform === "kimi"
          ? ["https://kimi.com/*", "https://www.kimi.com/*"]
          : (platform === "deepseek"
              ? ["https://chat.deepseek.com/*"]
              : (platform === "wenxin"
                  ? ["https://chat.baidu.com/*", "https://yiyan.baidu.com/*"]
                  : (platform === "qianwen"
                      ? ["https://qianwen.com/*", "https://www.qianwen.com/*"]
                      : ["https://doubao.com/*", "https://www.doubao.com/*"]))));
    const [existingTab] = await chrome.tabs.query({
      windowId: collectorWindow.id,
      url: patterns
    });
    if (existingTab?.id) {
      existingId = existingTab.id;
      platformTabs.set(platform, existingId);
    }
  }
  if (existingId) {
    try {
      const existing = await chrome.tabs.get(existingId);
      const expectedHost = platform === "yuanbao"
        ? "yuanbao.tencent.com"
        : (platform === "kimi"
            ? "kimi.com"
            : (platform === "deepseek"
                ? "chat.deepseek.com"
                : (platform === "wenxin"
                    ? "baidu.com"
                    : (platform === "qianwen" ? "qianwen.com" : "doubao.com"))));
      if (existing.windowId === collectorWindow.id &&
          (existing.url || "").includes(expectedHost)) {
        return existing;
      }
    } catch {
      platformTabs.delete(platform);
    }
  }
  const url = platform === "yuanbao"
    ? YUANBAO_URL
    : (platform === "kimi"
        ? KIMI_URL
        : (platform === "deepseek"
            ? DEEPSEEK_URL
            : (platform === "wenxin"
                ? WENXIN_URL
                : (platform === "qianwen" ? QIANWEN_URL : DOUBAO_URL))));
  const tab = await chrome.tabs.create({
    windowId: collectorWindow.id,
    url,
    active: false
  });
  await waitForTabComplete(tab.id, 30_000);
  platformTabs.set(platform, tab.id);
  return chrome.tabs.get(tab.id);
}

async function ensureCollectorWindow() {
  if (collectorWindowPromise) return collectorWindowPromise;
  collectorWindowPromise = (async () => {
    if (collectorWindowId == null) {
      const stored = await chrome.storage.session.get(COLLECTOR_WINDOW_KEY);
      collectorWindowId = Number(stored[COLLECTOR_WINDOW_KEY]) || null;
    }
    if (collectorWindowId != null) {
      try {
        return await chrome.windows.get(collectorWindowId, { populate: false });
      } catch {
        collectorWindowId = null;
        platformTabs.clear();
        await chrome.storage.session.remove(COLLECTOR_WINDOW_KEY);
      }
    }
    const collectorWindow = await chrome.windows.create({
      url: "about:blank",
      type: "normal",
      focused: false,
      width: 1200,
      height: 860
    });
    collectorWindowId = collectorWindow.id;
    await chrome.storage.session.set({
      [COLLECTOR_WINDOW_KEY]: collectorWindow.id
    });
    return collectorWindow;
  })();
  try {
    return await collectorWindowPromise;
  } finally {
    collectorWindowPromise = null;
  }
}

async function findAndAttachPlatformTab(platform) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const tab = await findOrCreatePlatformTab(platform);
      await attach(tab.id);
      return tab;
    } catch (error) {
      lastError = error;
      const message = String(error?.message || error || "");
      if (!/No tab with id|tab (?:was )?closed|Invalid tab/i.test(message)) throw error;
      platformTabs.delete(platform);
    }
  }
  throw lastError || new Error(`无法准备 ${platform} 标签页`);
}

async function activatePlatformTab(tab, forceFocus = false) {
  if (!tab?.id) return;
  // 平台必须是采集窗口中的活动页才能接受真实输入事件，但采集窗口默认不获取焦点，
  // 因而不会打断用户当前窗口中的输入。登录提醒和用户主动打开时才聚焦该窗口。
  await chrome.tabs.update(tab.id, { active: true });
  if (forceFocus && tab.windowId != null) {
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch {
      // 窗口关闭过程中由后续操作给出明确错误。
    }
  }
}

async function withFocusedCollectorWindowForSubmission(tab, task, work) {
  if (!tab?.id || tab.windowId == null) {
    throw new Error(`${task.platform} 提交前缺少目标窗口`);
  }
  const stored = await chrome.storage.local.get(COLLECTOR_SETTINGS_KEY);
  const backgroundSubmissionEnabled =
    stored[COLLECTOR_SETTINGS_KEY]?.backgroundSubmissionEnabled !== false;
  task.submissionMode = backgroundSubmissionEnabled ? "background" : "foreground";
  if (backgroundSubmissionEnabled) {
    const startedAt = Date.now();
    void collectorLog(task, "submission_window.background_mode_started", {
      tabId: tab.id,
      collectorWindowId: tab.windowId,
      mode: task.submissionMode
    });
    let focusEmulationEnabled = false;
    try {
      await chrome.tabs.update(tab.id, { active: true });
      try {
        await command(tab.id, "Emulation.setFocusEmulationEnabled", {
          enabled: true
        });
        focusEmulationEnabled = true;
      } catch (error) {
        void collectorLog(task, "submission_window.focus_emulation_unavailable", {
          tabId: tab.id,
          error: error instanceof Error ? error.message : String(error)
        }, "warn");
      }
      return await work();
    } finally {
      if (focusEmulationEnabled) {
        await command(tab.id, "Emulation.setFocusEmulationEnabled", {
          enabled: false
        }).catch(() => {});
      }
      void collectorLog(task, "submission_window.background_mode_completed", {
        tabId: tab.id,
        elapsedMs: Date.now() - startedAt,
        mode: task.submissionMode,
        foregroundFocusRequested: false
      });
    }
  }
  const previousWindow = await chrome.windows.getLastFocused().catch(() => null);
  const restoreWindowId = previousWindow?.id !== tab.windowId
    ? previousWindow?.id
    : null;
  const focusStartedAt = Date.now();
  void collectorLog(task, "submission_window.focus_requested", {
    tabId: tab.id,
    collectorWindowId: tab.windowId,
    previousWindowId: previousWindow?.id || null,
    willRestore: restoreWindowId != null
  });
  try {
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
    const deadline = Date.now() + 3_000;
    let diagnostics = null;
    while (Date.now() < deadline) {
      diagnostics = await readBrowserTabDiagnostics(tab.id).catch(() => null);
      const page = await evaluate(tab.id, `(() => ({
        visibilityState: document.visibilityState,
        documentHasFocus: document.hasFocus()
      }))()`).catch(() => null);
      if (diagnostics?.active && diagnostics?.window?.focused &&
          page?.visibilityState === "visible") {
        void collectorLog(task, "submission_window.focus_verified", {
          tabId: tab.id,
          elapsedMs: Date.now() - focusStartedAt,
          tab: diagnostics,
          page
        });
        return await work();
      }
      await sleep(100);
    }
    void collectorLog(task, "submission_window.focus_failed", {
      tabId: tab.id,
      elapsedMs: Date.now() - focusStartedAt,
      tab: diagnostics
    }, "error");
    throw new Error(`${task.platform} 提交前无法聚焦采集窗口`);
  } finally {
    if (restoreWindowId != null) {
      try {
        await chrome.windows.update(restoreWindowId, { focused: true });
        void collectorLog(task, "submission_window.restored", {
          tabId: tab.id,
          restoredWindowId: restoreWindowId,
          focusHeldMs: Date.now() - focusStartedAt
        });
      } catch (error) {
        void collectorLog(task, "submission_window.restore_failed", {
          tabId: tab.id,
          restoredWindowId: restoreWindowId,
          focusHeldMs: Date.now() - focusStartedAt,
          error: error instanceof Error ? error.message : String(error)
        }, "warn");
      }
    }
  }
}

async function ensurePlatformTabActiveForSubmission(tab, task) {
  const backgroundMode = task.submissionMode === "background";
  const readVisibility = () => evaluate(tab.id, `(() => ({
    visibilityState: document.visibilityState,
    documentHasFocus: document.hasFocus()
  }))()`);
  const beforeTab = await readBrowserTabDiagnostics(tab.id);
  const beforePage = await readVisibility().catch(() => null);
  if (!isSubmissionTabActive(beforeTab) ||
      (!backgroundMode && beforePage?.visibilityState !== "visible")) {
    void collectorLog(task, "tab.activation_lost", {
      phase: "before_submission",
      submissionMode: task.submissionMode,
      tab: beforeTab,
      page: beforePage
    }, "warn");
    await activatePlatformTab(await chrome.tabs.get(tab.id));
  }

  const deadline = Date.now() + 3_000;
  let verifiedTab = beforeTab;
  let verifiedPage = beforePage;
  while (Date.now() < deadline) {
    [verifiedTab, verifiedPage] = await Promise.all([
      readBrowserTabDiagnostics(tab.id),
      readVisibility().catch(() => null)
    ]);
    const modeReady = backgroundMode || (
      verifiedTab.window?.focused === true &&
      verifiedPage?.visibilityState === "visible"
    );
    if (isSubmissionTabActive(verifiedTab) && modeReady) {
      void collectorLog(task, "tab.activation_verified", {
        phase: "before_submission",
        submissionMode: task.submissionMode,
        recovered: !isSubmissionTabActive(beforeTab) ||
          (!backgroundMode && beforePage?.visibilityState !== "visible"),
        tab: verifiedTab,
        page: verifiedPage
      });
      return;
    }
    await sleep(100);
  }
  void collectorLog(task, "tab.activation_failed", {
    phase: "before_submission",
    submissionMode: task.submissionMode,
    tab: verifiedTab,
    page: verifiedPage
  }, "error");
  throw new Error(`${task.platform} 提交前无法激活目标标签页`);
}

async function readBrowserTabDiagnostics(tabId) {
  const tab = await chrome.tabs.get(tabId);
  let windowState = null;
  if (tab.windowId != null) {
    try {
      const browserWindow = await chrome.windows.get(tab.windowId);
      windowState = {
        id: browserWindow.id,
        focused: Boolean(browserWindow.focused),
        state: browserWindow.state || "",
        type: browserWindow.type || ""
      };
    } catch (error) {
      windowState = {
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }
  return {
    id: tab.id,
    windowId: tab.windowId,
    active: Boolean(tab.active),
    highlighted: Boolean(tab.highlighted),
    discarded: Boolean(tab.discarded),
    status: tab.status || "",
    url: sanitizeLogUrl(tab.url || ""),
    window: windowState
  };
}

async function activateTabById(tabId) {
  await activatePlatformTab(await chrome.tabs.get(tabId), true);
}

async function notifyUserAttention(tabId, title, message) {
  await chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
  await chrome.action.setBadgeText({ text: "!" });
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.windowId != null) {
      await chrome.windows.update(tab.windowId, { drawAttention: true });
    }
  } catch {
    // 标签页或窗口已关闭时仍保留系统通知。
  }
  const notificationId = `collector-attention-${tabId}-${Date.now()}`;
  await chrome.notifications.create(notificationId, {
    type: "basic",
    iconUrl: "icon.svg",
    title,
    message,
    priority: 2,
    requireInteraction: true
  });
  attentionTabs.set(notificationId, tabId);
  return notificationId;
}

async function waitForTabComplete(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete") return;
    await sleep(300);
  }
  throw new Error("豆包页面加载超时");
}

const CONVERSATION_MESSAGE_SELECTORS = {
  doubao: "[data-testid='message_text_content'],[data-copy-telemetry='right_click_copy'],button[data-testid='message_action_regenerate']",
  yuanbao: "div.hyc-content-md-done",
  kimi: ".chat-content-item-assistant,[class*='chat-content-item-assistant'],[data-role='assistant'],.chat-content-item-user,[class*='chat-content-item-user'],[data-role='user']",
  deepseek: "div.ds-markdown",
  wenxin: "#answer_text_id,.answer-box,.conversation-flow-answer-container,.chat-search-answer-generate-item",
  qianwen: ".qk-markdown,[class*='message-item'],[data-role='assistant']"
};

const CONVERSATION_INPUT_SELECTORS = {
  doubao: "#input-engine-container .tiptap.ProseMirror[contenteditable='true'],#input-engine-container [contenteditable='true'],textarea,[contenteditable='true'][role='textbox'],.chat-input-editor[contenteditable='true']",
  yuanbao: "div.chat-input-editor textarea,div.chat-input-editor [contenteditable]:not([contenteditable='false']),div.chat-input-editor [role='textbox'],textarea,[contenteditable]:not([contenteditable='false']),[role='textbox']",
  kimi: ".chat-input-editor[contenteditable='true'],[class*='chat-input-editor'][contenteditable='true'],[role='textbox'],textarea",
  deepseek: "textarea[placeholder*='DeepSeek'],textarea,[contenteditable='true'][role='textbox'],[contenteditable='true']",
  wenxin: "div[role='textbox'],textarea,[contenteditable='true']",
  qianwen: "[data-slate-editor='true'][contenteditable='true'][role='textbox'],textarea"
};

async function readConversationSnapshot(tabId, platform) {
  const selector = CONVERSATION_MESSAGE_SELECTORS[platform] || "";
  const inputSelector = CONVERSATION_INPUT_SELECTORS[platform] ||
    "textarea,[contenteditable='true'],[role='textbox']";
  return evaluate(tabId, `(() => {
    const platform = ${JSON.stringify(platform)};
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const nodes = ${JSON.stringify(selector)}
      ? [...document.querySelectorAll(${JSON.stringify(selector)})].filter(visible)
      : [];
    const pathname = location.pathname.replace(/\\/+$/, "") || "/";
    const pathParts = pathname.split("/").filter(Boolean);
    const inputs = [...document.querySelectorAll(${JSON.stringify(inputSelector)})]
      .filter(visible);
    const input = inputs.at(-1) || null;
    const authSurface = [...document.querySelectorAll(
      "[role='dialog'],[aria-modal='true'],[class*='login'],[class*='Login']," +
      "[class*='captcha'],button,a"
    )].filter(visible).find(el =>
      /登录|扫码|手机号|验证码|安全验证|人机验证|sign\\s*in|log\\s*in|wechat\\s*qr\\s*code|phone\\s*number/i
        .test(String(el.innerText || el.textContent || "").trim().slice(0, 500))
    );
    const readInputText = el => {
      if (!el) return "";
      if (typeof el.value === "string") return el.value;
      const clone = el.cloneNode(true);
      clone.querySelectorAll(
        "[data-slate-placeholder='true'],[data-slate-zero-width]"
      ).forEach(node => node.remove());
      return String(clone.innerText || clone.textContent || "").replace(/\\uFEFF/g, "");
    };
    const url = new URL(location.href);
    const parameterKeys = [
      "conversationId", "conversation_id", "chatId", "chat_id", "sessionId", "session_id"
    ];
    let conversationId = "";
    for (const key of parameterKeys) {
      if (url.searchParams.get(key)) {
        conversationId = url.searchParams.get(key);
        break;
      }
    }
    if (!conversationId) {
      if (["doubao", "kimi", "qianwen"].includes(platform) &&
          pathname.startsWith("/chat/") && pathParts.length > 1) {
        conversationId = pathParts.at(-1) || "";
      } else if (platform === "yuanbao" && pathname.startsWith("/chat/") &&
          pathParts.length >= 3) {
        conversationId = pathParts.at(-1) || "";
      } else if (platform === "deepseek") {
        conversationId = pathname.match(/\\/a\\/chat\\/s\\/([^/]+)/)?.[1] || "";
      } else if (platform === "wenxin" &&
          /^\\/(?:search|chat)\\//.test(pathname) && pathParts.length > 1) {
        conversationId = pathParts.at(-1) || "";
      }
    }
    const canonicalFreshRoute = (
      (platform === "doubao" && (pathname === "/chat" || pathname === "/")) ||
      (platform === "yuanbao" && (
        pathname === "/" ||
        (pathParts[0] === "chat" && pathParts.length === 2)
      )) ||
      (platform === "kimi" && pathname === "/") ||
      (platform === "deepseek" && pathname === "/") ||
      (platform === "wenxin" && pathname === "/" && !conversationId) ||
      (platform === "qianwen" && pathname === "/chat")
    );
    return {
      url: location.href,
      pathname,
      conversationId,
      canonicalFreshRoute,
      messageCount: nodes.length,
      textLength: nodes.reduce((total, el) =>
        total + String(el.innerText || el.textContent || "").trim().length, 0),
      inputFound: Boolean(input),
      inputText: readInputText(input),
      inputFocused: Boolean(input && (
        document.activeElement === input || input.contains(document.activeElement)
      )),
      authRequired: Boolean(!input && (
        /\\/(?:sign_in|login)(?:\\/|$)/i.test(pathname) || authSurface
      ))
    };
  })()`);
}

function isFreshConversationSnapshot(snapshot, before = null) {
  if (!snapshot || snapshot.messageCount !== 0 || !snapshot.inputFound ||
      compact(snapshot.inputText)) {
    return false;
  }
  if (snapshot.canonicalFreshRoute) return true;
  return Boolean(
    before?.conversationId && snapshot.conversationId &&
    snapshot.conversationId !== before.conversationId
  );
}

async function logConversationSnapshot(
  tabId,
  platform,
  event,
  snapshot,
  level = "info",
  extra = {}
) {
  const task = activeRuns.get(tabId)?.task;
  return collectorLog(task, event, {
    tabId,
    platform,
    url: sanitizeLogUrl(snapshot?.url || ""),
    pathname: snapshot?.pathname || "",
    conversationId: snapshot?.conversationId || "",
    messageCount: snapshot?.messageCount || 0,
    textLength: snapshot?.textLength || 0,
    inputFound: Boolean(snapshot?.inputFound),
    inputTextLength: compact(snapshot?.inputText).length,
    inputFocused: Boolean(snapshot?.inputFocused),
    authRequired: Boolean(snapshot?.authRequired),
    canonicalFreshRoute: Boolean(snapshot?.canonicalFreshRoute),
    ...extra
  }, level);
}

async function waitForFreshConversation(
  tabId,
  platform,
  before = null,
  timeoutMs = 8_000
) {
  const startedAt = Date.now();
  const deadline = Date.now() + timeoutMs;
  let lastSnapshot = null;
  let stableRounds = 0;
  let authRounds = 0;
  while (Date.now() < deadline) {
    lastSnapshot = await readConversationSnapshot(tabId, platform);
    if (lastSnapshot?.authRequired) {
      authRounds += 1;
      if (authRounds < 3) {
        await sleep(300);
        continue;
      }
      const label = {
        doubao: "豆包",
        yuanbao: "元宝",
        kimi: "Kimi",
        deepseek: "DeepSeek",
        wenxin: "文心一言",
        qianwen: "千问"
      }[platform] || platform;
      await notifyUserAttention(
        tabId,
        `${label} 需要登录或验证`,
        `请完成 ${label} 登录或验证，然后在插件中点击“登录后继续”。`
      );
      const error = new Error(`${label} 页面要求登录或验证`);
      error.code = "WAITING_LOGIN";
      throw error;
    }
    authRounds = 0;
    if (isFreshConversationSnapshot(lastSnapshot, before)) {
      stableRounds += 1;
      if (stableRounds >= FRESH_CONVERSATION_STABLE_ROUNDS) {
        await logConversationSnapshot(
          tabId,
          platform,
          "conversation.reset_verified",
          lastSnapshot,
          "info",
          {
            reason: "stable_empty_snapshot",
            stableRounds,
            requiredStableRounds: FRESH_CONVERSATION_STABLE_ROUNDS,
            elapsedMs: Date.now() - startedAt
          }
        );
        return lastSnapshot;
      }
    } else {
      stableRounds = 0;
    }
    await sleep(300);
  }
  if (isFreshConversationSnapshot(lastSnapshot, before)) {
    await logConversationSnapshot(
      tabId,
      platform,
      "conversation.reset_verified",
      lastSnapshot,
      "info",
      {
        reason: "timeout_final_snapshot",
        stableRounds,
        requiredStableRounds: FRESH_CONVERSATION_STABLE_ROUNDS,
        elapsedMs: Date.now() - startedAt
      }
    );
    return lastSnapshot;
  }
  await logConversationSnapshot(
    tabId,
    platform,
    "conversation.reset_failed",
    lastSnapshot,
    "error",
    {
      reason: "timeout_without_empty_snapshot",
      stableRounds,
      requiredStableRounds: FRESH_CONVERSATION_STABLE_ROUNDS,
      elapsedMs: Date.now() - startedAt
    }
  );
  return null;
}

async function navigateToFreshConversation(
  tabId,
  platform,
  url,
  before = null,
  timeoutMs = 8_000,
  logEvent = "conversation.reset_fallback"
) {
  const task = activeRuns.get(tabId)?.task;
  void collectorLog(task, logEvent, {
    tabId,
    platform,
    targetUrl: sanitizeLogUrl(url)
  }, logEvent === "conversation.reset_fallback" ? "warn" : "info");
  await chrome.tabs.update(tabId, { url });
  await waitForTabComplete(tabId, 30_000);
  await sleep(600);
  const snapshot = await waitForFreshConversation(tabId, platform, before, timeoutMs);
  if (!snapshot) {
    throw new Error(`${platform} 无法进入经过验证的空白新对话，为避免追问旧问题已停止`);
  }
  return snapshot;
}

async function ensureFreshDoubaoConversation(tabId) {
  const before = await readConversationSnapshot(tabId, "doubao");
  await logConversationSnapshot(tabId, "doubao", "conversation.before", before);
  if (isFreshConversationSnapshot(before)) {
    await logConversationSnapshot(tabId, "doubao", "conversation.reset_verified", before);
    return;
  }

  const point = await findDoubaoNewChatButton(tabId);
  void collectorLog(activeRuns.get(tabId)?.task, "conversation.reset_action", {
    tabId,
    platform: "doubao",
    method: point ? "new_chat_button" : "navigate_fallback"
  });
  if (point) {
    await mouseClick(tabId, point.x, point.y);
    if (await waitForFreshConversation(tabId, "doubao", before, 5_000)) return;
  }
  await pauseDoubaoSubmissionIfRequired(tabId);
  await navigateToFreshConversation(
    tabId,
    "doubao",
    DOUBAO_URL,
    before,
    DOUBAO_FRESH_CONVERSATION_TIMEOUT_MS
  );
}

async function ensureDoubaoChatMode(tabId) {
  const point = await evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const normalize = value => String(value || "").replace(/\\s+/g, "").trim();
    const labels = [...document.querySelectorAll("button,[role='button'],[role='tab'],div,span")]
      .filter(visible)
      .filter(el => normalize(el.innerText || el.textContent) === "对话");
    const target = labels.find(el => el.matches("button,[role='button'],[role='tab']")) || labels.at(-1);
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!point) {
    throw new Error("豆包未找到“对话”模式入口，为避免误发到工作模式已停止");
  }
  await mouseClick(tabId, point.x, point.y);
  await sleep(300);
}

async function findDoubaoNewChatButton(tabId) {
  return evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const normalize = value => String(value || "").replace(/\\s+/g, "").trim();
    const target = [...document.querySelectorAll("button,a,[role='button']")]
      .filter(visible)
      .find(el => normalize(el.innerText || el.textContent) === "新对话");
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
}

async function ensureFreshYuanbaoConversation(tabId) {
  const before = await readConversationSnapshot(tabId, "yuanbao");
  await logConversationSnapshot(tabId, "yuanbao", "conversation.before", before);
  // A search-conversation dialog can intercept the sidebar's new-chat button.
  // Reloading the canonical entry also clears a dialog on an otherwise empty page.
  await navigateToFreshConversation(
    tabId,
    "yuanbao",
    YUANBAO_URL,
    before,
    YUANBAO_FRESH_CONVERSATION_TIMEOUT_MS,
    "conversation.reset_navigation"
  );
}

async function waitForYuanbaoInput(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await evaluate(tabId, `(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
      };
      const wrapper = document.querySelector("div.chat-input-editor");
      const nested = wrapper?.matches("textarea,[contenteditable]:not([contenteditable='false']),[role='textbox']")
        ? wrapper
        : wrapper?.querySelector("textarea,[contenteditable]:not([contenteditable='false']),[role='textbox']");
      const input = visible(nested) ? nested : [...document.querySelectorAll(
        "textarea,[contenteditable]:not([contenteditable='false']),[role='textbox']"
      )].find(visible);
      const loginDialog = [...document.querySelectorAll(
        ".hyc-login__dialog,[class*='login__dialog'],[role='dialog']"
      )].find(el => visible(el) && /登录|手机号|验证码|微信|QQ/.test(el.innerText || ""));
      return {
        ready: Boolean(input),
        wrapperFound: Boolean(wrapper),
        editableTag: input?.tagName || "",
        editableClass: String(input?.className || ""),
        loginRequired: Boolean(loginDialog) ||
          (!input && /登录|手机号登录|验证码登录/.test(document.body.innerText.slice(0, 5000)))
      };
    })()`);
    if (state?.loginRequired) {
      await activateTabById(tabId);
      await notifyUserAttention(
        tabId,
        "元宝需要登录或验证",
        "已打开元宝页面，请完成登录或验证后重新执行任务。"
      );
      throw new Error("等待人工处理：元宝页面要求登录或验证，已打开对应标签页");
    }
    if (state?.ready) return;
    await sleep(500);
  }
  throw new Error("未找到元宝输入框 div.chat-input-editor");
}

async function typeYuanbaoQuestion(tabId, question) {
  const task = activeRuns.get(tabId)?.task;
  let focusEmulationEnabled = false;
  try {
    await command(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
    focusEmulationEnabled = true;
  } catch (error) {
    void collectorLog(task, "yuanbao.input_focus_emulation_unavailable", {
      tabId,
      error: error instanceof Error ? error.message : String(error)
    }, "warn");
  }
  try {
    const point = await evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    };
    const wrapper = document.querySelector("div.chat-input-editor");
    const nested = wrapper?.matches("textarea,[contenteditable]:not([contenteditable='false']),[role='textbox']")
      ? wrapper
      : wrapper?.querySelector("textarea,[contenteditable]:not([contenteditable='false']),[role='textbox']");
    const el = visible(nested) ? nested : [...document.querySelectorAll(
      "textarea,[contenteditable]:not([contenteditable='false']),[role='textbox']"
    )].find(visible);
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "nearest" });
    const activeBeforeFocus = document.activeElement;
    el.focus();
    const r = el.getBoundingClientRect();
    const x = r.left + Math.min(r.width / 2, 120);
    const y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {
      x,
      y,
      tag: el.tagName,
      className: String(el.className || ""),
      contenteditable: el.getAttribute("contenteditable"),
      documentHasFocus: document.hasFocus(),
      activeBeforeFocusTag: activeBeforeFocus?.tagName || "",
      activeBeforeFocusClass: String(activeBeforeFocus?.className || ""),
      activeAfterFocusTag: document.activeElement?.tagName || "",
      activeAfterFocusClass: String(document.activeElement?.className || ""),
      hitTag: hit?.tagName || "",
      hitClass: String(hit?.className || "")
    };
  })()`);
    if (!point) throw new Error("输入时元宝输入框已消失");
    await mouseClick(tabId, point.x, point.y);
    const focusState = await evaluate(tabId, `(() => {
    const active = document.activeElement;
    const editable = active?.matches?.("textarea,[contenteditable]:not([contenteditable='false']),[role='textbox']")
      ? active
      : active?.closest?.("[contenteditable]:not([contenteditable='false']),[role='textbox']");
    return {
      focused: Boolean(editable),
      documentHasFocus: document.hasFocus(),
      activeTag: active?.tagName || "",
      activeClass: String(active?.className || ""),
      editableClass: String(editable?.className || "")
    };
  })()`);
    void collectorLog(task, "yuanbao.input_focus_diagnostics", {
      tabId,
      focusEmulationEnabled,
      target: point,
      focusState
    }, focusState?.focused ? "info" : "error");
    if (!focusState?.focused) {
      throw new Error(
        `元宝真实编辑器未获得焦点（目标=${point.tag}.${point.className || "-"}，` +
        `active=${focusState?.activeTag || "none"}.${focusState?.activeClass || "-"}，` +
        `documentHasFocus=${Boolean(focusState?.documentHasFocus)}）`
      );
    }
    const platformInfo = await chrome.runtime.getPlatformInfo();
    const selectAllModifier = platformInfo.os === "mac" ? 4 : 2;
    await command(tabId, "Input.dispatchKeyEvent", {
      type: "keyDown", key: "a", code: "KeyA", modifiers: selectAllModifier
    });
    await command(tabId, "Input.dispatchKeyEvent", {
      type: "keyUp", key: "a", code: "KeyA", modifiers: selectAllModifier
    });
    await command(tabId, "Input.dispatchKeyEvent", {
      type: "keyDown", key: "Backspace", code: "Backspace"
    });
    await command(tabId, "Input.dispatchKeyEvent", {
      type: "keyUp", key: "Backspace", code: "Backspace"
    });
    await ensureQuestionInputCleared(tabId, readYuanbaoInputState, "元宝");
    for (const char of question) {
      await command(tabId, "Input.insertText", { text: char });
      await sleep(randomBetween(45, 110));
    }
  } finally {
    if (focusEmulationEnabled) {
      await command(tabId, "Emulation.setFocusEmulationEnabled", {
        enabled: false
      }).catch(() => {});
    }
  }
}

async function ensureQuestionInputCleared(tabId, readState, platformName) {
  await sleep(120);
  let state = await readState(tabId);
  if (!compact(state?.text)) return;
  await evaluate(tabId, `(() => {
    const active = document.activeElement;
    const el = active?.matches?.("textarea,[contenteditable]:not([contenteditable='false']),[role='textbox']")
      ? active
      : active?.closest?.("[contenteditable]:not([contenteditable='false']),[role='textbox']");
    if (!el) return false;
    el.focus();
    if (typeof el.value === "string") {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
      if (setter) setter.call(el, "");
      else el.value = "";
    } else {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      document.execCommand("delete", false);
      if ((el.innerText || el.textContent || "").trim()) el.replaceChildren();
    }
    el.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      inputType: "deleteContentBackward",
      data: null
    }));
    return true;
  })()`);
  await sleep(120);
  state = await readState(tabId);
  if (compact(state?.text)) {
    throw new Error(`${platformName}输入框清空失败，仍残留${state.text.length}字`);
  }
}

async function readYuanbaoInputState(tabId) {
  return evaluate(tabId, `(() => {
    const active = document.activeElement;
    const el = active?.matches?.("textarea,[contenteditable]:not([contenteditable='false']),[role='textbox']")
      ? active
      : active?.closest?.("[contenteditable]:not([contenteditable='false']),[role='textbox']");
    if (!el) return { text: "", focused: false };
    return {
      text: String(typeof el.value === "string" ? el.value : (el.innerText || el.textContent || "")),
      focused: true,
      tag: el.tagName,
      className: String(el.className || "")
    };
  })()`);
}

async function readPlatformSubmissionDiagnostics(tabId, platform) {
  const config = {
    yuanbao: {
      composerSelector:
        "div.chat-input-editor[contenteditable]:not([contenteditable='false'])," +
        "div.chat-input-editor[role='textbox'],div.chat-input-editor textarea," +
        "div.chat-input-editor [contenteditable]:not([contenteditable='false'])," +
        "div.chat-input-editor [role='textbox']",
      exactSendSelector: "#yuanbao-send-btn",
      sendSelector:
        "#yuanbao-send-btn,a[class*='send-btn'],button[class*='send-btn']," +
        "[aria-label*='发送'],[title*='发送']"
    },
    kimi: {
      composerSelector:
        ".chat-input-editor[contenteditable='true']," +
        "[class*='chat-input-editor'][contenteditable='true']," +
        "[role='textbox'],[contenteditable='true'],textarea",
      exactSendSelector: "",
      sendSelector:
        ".send-button-container,[class*='send-button']," +
        "button[aria-label*='发送'],button[title*='发送']," +
        "button[aria-label*='Send'],button[title*='Send']"
    },
    deepseek: {
      composerSelector: "textarea,[contenteditable='true'],[role='textbox']",
      exactSendSelector: "",
      sendSelector: "button"
    }
  }[platform];
  if (!config) throw new Error(`不支持的提交诊断平台: ${platform}`);
  return evaluate(tabId, `(() => {
    const platform = ${JSON.stringify(platform)};
    const config = ${JSON.stringify(config)};
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const safeClass = el => String(el?.className || "").slice(0, 300);
    const describeElement = el => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return {
        tag: el.tagName || "",
        id: el.id || "",
        className: safeClass(el),
        role: el.getAttribute("role") || "",
        ariaLabel: el.getAttribute("aria-label") || "",
        title: el.getAttribute("title") || "",
        ariaDisabled: el.getAttribute("aria-disabled") || "",
        disabled: Boolean(el.disabled),
        inert: Boolean(el.inert || el.closest("[inert]")),
        pointerEvents: s.pointerEvents || "",
        cursor: s.cursor || "",
        opacity: s.opacity || "",
        display: s.display || "",
        visibility: s.visibility || "",
        visible: visible(el),
        rect: {
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height)
        }
      };
    };
    const readText = el => {
      if (!el) return "";
      if (typeof el.value === "string") return el.value;
      return el.innerText || el.textContent || "";
    };
    const inputs = [...document.querySelectorAll(config.composerSelector)].filter(visible);
    const composer = inputs.at(-1) || null;
    const exact = config.exactSendSelector
      ? document.querySelector(config.exactSendSelector)
      : null;
    const matchesSendSignature = el => {
      const label = [
        el.innerText, el.textContent, el.getAttribute("aria-label"),
        el.getAttribute("title")
      ].filter(Boolean).join(" ");
      const html = String(el.innerHTML || "");
      const className = safeClass(el);
      if (platform === "deepseek") {
        return /发送|send/i.test(label) || /M8\\.3125|arrow-up|send/i.test(html) ||
          /send/i.test(className);
      }
      if (platform === "kimi") {
        return /发送|send/i.test(label) || /send-button/i.test(className);
      }
      return el === exact || /发送|send/i.test(label) || /send-btn/i.test(className);
    };
    const sendCandidates = [...new Set([
      exact,
      ...document.querySelectorAll(config.sendSelector)
    ].filter(Boolean))].filter(el => visible(el) && matchesSendSignature(el));
    const distanceToComposer = el => {
      if (!el || !composer) return Number.MAX_SAFE_INTEGER;
      const a = el.getBoundingClientRect();
      const b = composer.getBoundingClientRect();
      const ax = a.left + a.width / 2;
      const ay = a.top + a.height / 2;
      const bx = b.left + b.width / 2;
      const by = b.top + b.height / 2;
      return Math.round(Math.hypot(ax - bx, ay - by));
    };
    const candidateScore = el => {
      const label = [
        el.innerText, el.textContent, el.getAttribute("aria-label"),
        el.getAttribute("title")
      ].filter(Boolean).join(" ");
      const className = safeClass(el);
      let score = 0;
      if (el === exact) score += 300;
      if (el.tagName === "BUTTON") score += 80;
      if (/^(发送|send)$/i.test(label.replace(/\\s+/g, "").trim())) score += 160;
      else if (/发送|send/i.test(label)) score += 100;
      if (/send-(?:btn|button)|send_btn|sendButton/i.test(className)) score += 80;
      if (/container/i.test(className) && el.tagName !== "BUTTON") score -= 20;
      const distance = distanceToComposer(el);
      if (Number.isFinite(distance)) score += Math.max(0, 80 - Math.round(distance / 10));
      return score;
    };
    const describeCandidate = el => ({
      ...describeElement(el),
      text: String(el.innerText || el.textContent || "")
        .replace(/\\s+/g, " ").trim().slice(0, 160),
      html: String(el.innerHTML || "").replace(/\\s+/g, " ").trim().slice(0, 500),
      signatureMatched: matchesSendSignature(el),
      actionable: candidateIsActionable(el),
      candidateScore: candidateScore(el),
      distanceToComposer: distanceToComposer(el)
    });
    const candidateIsActionable = el => {
      if (!visible(el)) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      const top = document.elementFromPoint(
        r.left + r.width / 2,
        r.top + r.height / 2
      );
      const disabledAncestor = el.closest(
        "[aria-disabled='true'],[inert],fieldset[disabled]"
      );
      return !el.disabled && !/disabled/i.test(safeClass(el)) &&
        el.getAttribute("aria-disabled") !== "true" && !el.inert &&
        !disabledAncestor && s.pointerEvents !== "none" &&
        Boolean(top && (top === el || el.contains(top)));
    };
    const rankedCandidates = [...sendCandidates].sort((left, right) => {
      const actionableDelta = Number(candidateIsActionable(right)) -
        Number(candidateIsActionable(left));
      return actionableDelta || candidateScore(right) - candidateScore(left);
    });
    const nearbyButtons = [...document.querySelectorAll("button")]
      .filter(visible)
      .sort((left, right) => distanceToComposer(left) - distanceToComposer(right));
    const sendButton = rankedCandidates[0] || null;
    let point = null;
    let hitStack = [];
    let hitWithinButton = false;
    if (sendButton) {
      const r = sendButton.getBoundingClientRect();
      point = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      hitStack = document.elementsFromPoint(point.x, point.y).slice(0, 8)
        .map(describeElement);
      const top = document.elementFromPoint(point.x, point.y);
      hitWithinButton = Boolean(top && (top === sendButton || sendButton.contains(top)));
    }
    const button = describeElement(sendButton);
    if (button) {
      const classDisabled = /disabled/i.test(button.className);
      const disabledAncestor = sendButton.closest(
        "[aria-disabled='true'],[inert],fieldset[disabled]"
      );
      button.classDisabled = classDisabled;
      button.disabledAncestor = describeElement(disabledAncestor);
      button.hitWithinButton = hitWithinButton;
      button.point = point ? {
        x: Math.round(point.x),
        y: Math.round(point.y)
      } : null;
      button.actionable = button.visible && !button.disabled && !classDisabled &&
        button.ariaDisabled !== "true" && !button.inert && !disabledAncestor &&
        button.pointerEvents !== "none" && hitWithinButton;
      button.candidateScore = candidateScore(sendButton);
      button.distanceToComposer = distanceToComposer(sendButton);
    }
    const surfaceSelector = [
      "[role='alert']", "[role='status']", "[role='dialog']", "[aria-modal='true']",
      "[class*='toast']", "[class*='Toast']", "[class*='captcha']",
      "[class*='Captcha']", "[class*='login']", "[class*='Login']",
      "[class*='modal']", "[class*='Modal']", "[class*='dialog']",
      "[class*='Dialog']", "[class*='error']", "[class*='Error']"
    ].join(",");
    const surfaces = [...document.querySelectorAll(surfaceSelector)]
      .filter(el => {
        if (!visible(el)) return false;
        const role = el.getAttribute("role") || "";
        const className = safeClass(el);
        return role === "alert" || role === "status" || role === "dialog" ||
          el.getAttribute("aria-modal") === "true" ||
          /(?:^|[\\s_-])(?:toast|captcha|login|modal|dialog|error)(?:[\\s_-]|$)/i
            .test(className);
      })
      .map(el => ({
        ...describeElement(el),
        text: String(el.innerText || el.textContent || "")
          .replace(/\\s+/g, " ").trim().slice(0, 240)
      }))
      .filter(item => item.text || item.role === "dialog" || item.ariaDisabled === "true")
      .slice(0, 10);
    const active = document.activeElement;
    return {
      platform,
      url: location.origin + location.pathname,
      pathname: location.pathname,
      visibilityState: document.visibilityState,
      documentHasFocus: document.hasFocus(),
      activeElement: describeElement(active),
      composer: {
        ...describeElement(composer),
        textLength: String(readText(composer)).length,
        compactTextLength: String(readText(composer)).replace(/\\s+/g, "").length,
        focused: Boolean(composer && (
          active === composer || composer.contains(active)
        ))
      },
      sendButton: button,
      sendCandidateCount: sendCandidates.length,
      visibleButtonCount: nearbyButtons.length,
      sendCandidates: rankedCandidates.slice(0, 10).map(describeCandidate),
      nearbyButtons: nearbyButtons.slice(0, 12).map(describeCandidate),
      hitStack,
      blockingSurfaces: surfaces,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio
      }
    };
  })()`);
}

function readYuanbaoSubmissionDiagnostics(tabId) {
  return readPlatformSubmissionDiagnostics(tabId, "yuanbao");
}

async function sendDiagnosedPlatformQuestion(tabId, platform) {
  const label = {
    yuanbao: "元宝",
    kimi: "Kimi",
    deepseek: "DeepSeek"
  }[platform] || platform;
  const deadline = Date.now() + 5_000;
  let lastDiagnostics = null;
  while (Date.now() < deadline) {
    lastDiagnostics = await readPlatformSubmissionDiagnostics(tabId, platform);
    const button = lastDiagnostics?.sendButton;
    if (button?.actionable && button.point) {
      await mouseClick(tabId, button.point.x, button.point.y);
      await sleep(120);
      const afterClick = await readPlatformSubmissionDiagnostics(tabId, platform)
        .catch(() => null);
      return {
        method: "button",
        buttonFound: true,
        buttonClass: button.className,
        beforeClick: lastDiagnostics,
        afterClick
      };
    }
    await sleep(250);
  }
  const task = activeRuns.get(tabId)?.task;
  const expectedLength = compact(task?.question).length;
  const fallbackEligible = lastDiagnostics?.composer?.focused === true &&
    lastDiagnostics?.composer?.compactTextLength === expectedLength &&
    lastDiagnostics?.visibilityState === "visible" &&
    Array.isArray(lastDiagnostics?.blockingSurfaces) &&
    lastDiagnostics.blockingSurfaces.length === 0;
  void collectorLog(task, `${platform}.button_not_actionable`, {
    tabId,
    expectedLength,
    fallbackEligible,
    diagnostics: lastDiagnostics
  }, "warn");
  if (!fallbackEligible) {
    throw new Error(
      `${label}发送按钮不可操作，且页面不满足安全降级条件；已停止 Enter 发送以避免误触`
    );
  }
  await pressEnter(tabId);
  await sleep(120);
  return {
    method: "enter_fallback",
    buttonFound: Boolean(lastDiagnostics?.sendButton),
    beforeFallback: lastDiagnostics,
    afterFallback: await readPlatformSubmissionDiagnostics(tabId, platform).catch(() => null)
  };
}

function sendYuanbaoQuestion(tabId) {
  return sendDiagnosedPlatformQuestion(tabId, "yuanbao");
}

function beginSubmission(run) {
  run.acceptCompletionEvents = true;
  run.completionSeen = false;
  run.completionUrls = [];
  run.responseIds = new Set();
  run.auxiliaryResponseIds = new Set();
  run.auxiliaryPayloads = [];
  run.wenxinSearchQueries = [];
  run.submissionRequestIds = new Set();
  run.submissionBindingSources = new Map();
  run.payloads = [];
  run.responseFinished = false;
  run.streamEnded = false;
  run.streamingRequestIds = new Set();
  run.streamResponseBodies = new Map();
  run.streamDecoders = new Map();
  run.streamedByteCount = 0;
  run.safetyBlock = null;
  run.observedPostCount = 0;
  run.questionMatchedPostCount = 0;
  run.enterFallbackAttempted = false;
  run.submitMethod = "unknown";
  run.submitStartedAt = Date.now();
  const attemptId = `${run.task.id || "task"}:${run.task.platform}:${run.submitStartedAt}`;
  run.submissionReceipt = {
    attemptId,
    taskId: run.task.id,
    parentId: run.task.parentId || run.task.id,
    platform: run.task.platform,
    questionHash: stableQuestionHash(run.task.question),
    questionLength: compact(run.task.question).length,
    submissionMode: run.task.submissionMode || "foreground",
    tabId: run.tabId,
    status: "submitting",
    submittedAt: new Date(run.submitStartedAt).toISOString(),
    updatedAt: new Date(run.submitStartedAt).toISOString(),
    conversationId: "",
    chatUrl: run.task.pageUrl || "",
    requestIds: [],
    requestUrls: [],
    verificationSources: []
  };
  run.task.submissionReceipt = run.submissionReceipt;
  run.task.submissionAttemptId = attemptId;
  void persistSubmissionReceipt(run.submissionReceipt).catch((error) => {
    logSubmissionReceiptError(run.task, "create", error);
  });
  void collectorLog(run.task, "submission.receipt_created", {
    attemptId,
    tabId: run.tabId,
    submissionMode: run.submissionReceipt.submissionMode,
    questionHash: run.submissionReceipt.questionHash,
    questionLength: run.submissionReceipt.questionLength
  });
  void collectorLog(run.task, "submit.monitoring_started", {
    tabId: run.tabId,
    pageUrl: sanitizeLogUrl(run.task.pageUrl || "")
  });
}

function stableQuestionHash(value) {
  const text = compact(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function logSubmissionReceiptError(task, phase, error) {
  void collectorLog(task, "submission.receipt_write_failed", {
    phase,
    error: error instanceof Error ? error.message : String(error)
  }, "error");
}

function persistSubmissionReceipt(receipt) {
  if (!receipt?.attemptId) return Promise.resolve(null);
  const operation = submissionReceiptWriteQueue
    .catch(() => {})
    .then(async () => {
      const stored = await chrome.storage.local.get(SUBMISSION_RECEIPTS_KEY);
      const receipts = Array.isArray(stored[SUBMISSION_RECEIPTS_KEY])
        ? stored[SUBMISSION_RECEIPTS_KEY]
        : [];
      const next = [
        receipt,
        ...receipts.filter((item) => item?.attemptId !== receipt.attemptId)
      ].slice(0, MAX_SUBMISSION_RECEIPTS);
      await chrome.storage.local.set({ [SUBMISSION_RECEIPTS_KEY]: next });
      return receipt;
    });
  submissionReceiptWriteQueue = operation.then(() => {}, () => {});
  return operation;
}

async function observeSubmissionReceipt(task, run) {
  const tabId = task.tabId || run?.tabId || null;
  const [tab, snapshot, evidence] = await Promise.all([
    tabId ? chrome.tabs.get(tabId).catch(() => null) : null,
    tabId ? readConversationSnapshot(tabId, task.platform).catch(() => null) : null,
    tabId
      ? readSubmissionEvidence(tabId, task.platform, task.question).catch(() => null)
      : null
  ]);
  const requestIds = [...(run?.submissionRequestIds || [])];
  const requestUrls = [...(run?.completionUrls || [])].map(sanitizeLogUrl);
  const verificationSources = [];
  if (requestIds.length || run?.completionSeen) verificationSources.push("network_request");
  if (evidence?.questionBubbleFound) verificationSources.push("history_question");
  if (snapshot?.conversationId) verificationSources.push("conversation_id");
  return {
    tabId,
    chatUrl: tab?.url || task.pageUrl || "",
    conversationId: snapshot?.conversationId || "",
    requestIds,
    requestUrls,
    verificationSources,
    networkConfirmed: Boolean(requestIds.length || run?.completionSeen),
    historyQuestionFound: Boolean(evidence?.questionBubbleFound),
    composerTextLength: Number(evidence?.composerTextLength || 0),
    messageCount: Number(snapshot?.messageCount || 0),
    canonicalFreshRoute: Boolean(snapshot?.canonicalFreshRoute)
  };
}

async function updateSubmissionReceipt(task, run, status, extra = {}) {
  const current = run?.submissionReceipt || task.submissionReceipt;
  if (!current?.attemptId) return null;
  const receipt = {
    ...current,
    ...extra,
    status,
    updatedAt: new Date().toISOString()
  };
  if (run) run.submissionReceipt = receipt;
  task.submissionReceipt = receipt;
  task.submissionAttemptId = receipt.attemptId;
  task.remoteConversationId = receipt.conversationId || "";
  task.pageUrl = receipt.chatUrl || task.pageUrl || "";
  await persistSubmissionReceipt(receipt);
  return receipt;
}

async function confirmSubmissionReceipt(task) {
  const run = activeRuns.get(task.tabId);
  if (!run?.submissionReceipt) return null;
  const observation = await observeSubmissionReceipt(task, run);
  const receipt = await updateSubmissionReceipt(task, run, "submitted", observation);
  void collectorLog(task, "submission.receipt_confirmed", {
    attemptId: receipt.attemptId,
    conversationId: receipt.conversationId,
    chatUrl: sanitizeLogUrl(receipt.chatUrl),
    requestIds: receipt.requestIds,
    requestUrls: receipt.requestUrls,
    submissionMode: receipt.submissionMode,
    verificationSources: receipt.verificationSources,
    historyQuestionFound: receipt.historyQuestionFound
  });
  return receipt;
}

async function reconcileSubmissionReceipt(task, error, phase) {
  const run = activeRuns.get(task.tabId);
  const current = run?.submissionReceipt || task.submissionReceipt;
  if (!current?.attemptId) return null;
  const observation = await observeSubmissionReceipt(task, run);
  const historyConversationMatched = Boolean(
    observation.conversationId &&
    (!current.conversationId || observation.conversationId === current.conversationId)
  );
  const definitelyNotSubmitted = !observation.networkConfirmed &&
    !observation.historyQuestionFound &&
    !historyConversationMatched &&
    observation.composerTextLength === current.questionLength;
  const submitted = observation.networkConfirmed ||
    observation.historyQuestionFound ||
    historyConversationMatched;
  const reconciliation = submitted
    ? "submitted"
    : (definitelyNotSubmitted ? "not_submitted" : "unknown");
  const receipt = await updateSubmissionReceipt(
    task,
    run,
    submitted ? "submitted_result_failed" : `submission_${reconciliation}`,
    {
      ...observation,
      historyConversationMatched,
      reconciliation,
      failurePhase: phase,
      failure: error instanceof Error ? error.message : String(error)
    }
  );
  void collectorLog(task, "submission.receipt_reconciled", {
    attemptId: receipt.attemptId,
    phase,
    reconciliation,
    conversationId: receipt.conversationId,
    chatUrl: sanitizeLogUrl(receipt.chatUrl),
    verificationSources: receipt.verificationSources,
    networkConfirmed: receipt.networkConfirmed,
    historyQuestionFound: receipt.historyQuestionFound,
    historyConversationMatched: receipt.historyConversationMatched,
    composerTextLength: receipt.composerTextLength,
    expectedQuestionLength: receipt.questionLength,
    autoResubmitEligible: reconciliation === "not_submitted"
  }, reconciliation === "submitted" ? "warn" : "error");
  return receipt;
}

async function readHistoryResultSnapshot(task) {
  const tabId = task.tabId;
  if (!tabId) return null;
  let answer = "";
  let platformCompleted = false;
  if (task.platform === "yuanbao") {
    answer = await extractYuanbaoDomAnswer(tabId);
  } else if (task.platform === "kimi") {
    answer = await extractKimiDomAnswer(tabId);
  } else if (task.platform === "deepseek") {
    answer = await extractDeepSeekDomAnswer(tabId);
  } else if (task.platform === "wenxin") {
    answer = await extractWenxinDomAnswer(tabId);
  } else if (task.platform === "qianwen") {
    const snapshot = await extractQianwenDomSnapshot(tabId);
    answer = String(snapshot?.answer || "").trim();
    platformCompleted = Boolean(snapshot?.domCompleted);
  } else {
    answer = await extractDomAnswer(tabId);
  }
  const generating = await evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    return [...document.querySelectorAll("button,[role='button']")]
      .filter(visible)
      .some(el => /停止|停止回答|停止生成|stop\\s*(?:generating|response)?/i
        .test(String(
          el.innerText || el.textContent || el.getAttribute("aria-label") || ""
        ).trim()));
  })()`).catch(() => false);
  const evidence = await readSubmissionEvidence(
    tabId,
    task.platform,
    task.question
  ).catch(() => null);
  const conversation = await readConversationSnapshot(
    tabId,
    task.platform
  ).catch(() => null);
  const expectedConversationId = task.submissionReceipt?.conversationId || "";
  const conversationMatched = Boolean(
    conversation?.conversationId &&
    (!expectedConversationId || conversation.conversationId === expectedConversationId)
  );
  return {
    answer: String(answer || "").trim(),
    generating: Boolean(generating) ||
      (task.platform === "yuanbao" && isYuanbaoResponsePending(activeRuns.get(tabId))),
    platformCompleted,
    historyQuestionFound: Boolean(evidence?.questionBubbleFound),
    conversationId: conversation?.conversationId || "",
    conversationMatched
  };
}

async function recoverResultFromHistory(task) {
  let previousAnswer = "";
  let stableRounds = 0;
  let latest = null;
  for (let round = 0; round < 5; round += 1) {
    latest = await readHistoryResultSnapshot(task).catch(() => null);
    const answer = String(latest?.answer || "").trim();
    if (answer && !latest?.generating &&
        (latest?.historyQuestionFound || latest?.conversationMatched)) {
      stableRounds = answer === previousAnswer ? stableRounds + 1 : 1;
      previousAnswer = answer;
      if (latest?.platformCompleted || stableRounds >= 4) {
        return {
          recovered: true,
          answerLength: answer.length,
          conversationId: latest.conversationId,
          verificationSource: latest.platformCompleted
            ? "history_platform_completed"
            : "history_stable_answer"
        };
      }
    } else {
      stableRounds = 0;
      previousAnswer = answer;
    }
    await sleep(800);
  }
  return {
    recovered: false,
    answerLength: String(latest?.answer || "").trim().length,
    conversationId: latest?.conversationId || "",
    generating: Boolean(latest?.generating),
    historyQuestionFound: Boolean(latest?.historyQuestionFound),
    conversationMatched: Boolean(latest?.conversationMatched)
  };
}

async function withParallelResultQueue(task, waiter) {
  const receipt = task.submissionReceipt;
  const attemptId = receipt?.attemptId ||
    `${task.id || "task"}:${task.platform}:result-${Date.now()}`;
  const startedAt = Date.now();
  parallelResultRuns.set(attemptId, {
    taskId: task.id,
    platform: task.platform,
    startedAt
  });
  void collectorLog(task, "result_queue.started", {
    attemptId,
    conversationId: receipt?.conversationId || "",
    chatUrl: sanitizeLogUrl(receipt?.chatUrl || task.pageUrl || ""),
    activeResultCount: parallelResultRuns.size
  });
  try {
    const value = await waiter();
    const run = activeRuns.get(task.tabId);
    try {
      const observation = await observeSubmissionReceipt(task, run);
      await updateSubmissionReceipt(task, run, "answer_detected", {
        ...observation,
        resultDetectedAt: new Date().toISOString()
      });
    } catch (error) {
      logSubmissionReceiptError(task, "answer_detected", error);
    }
    void collectorLog(task, "result_queue.answer_detected", {
      attemptId,
      elapsedMs: Date.now() - startedAt,
      activeResultCount: parallelResultRuns.size
    });
    return value;
  } catch (error) {
    const receipt = await reconcileSubmissionReceipt(task, error, "parallel_result")
      .catch((receiptError) => {
        logSubmissionReceiptError(task, "parallel_reconcile", receiptError);
        return null;
      });
    // A challenge/login prompt is not a recoverable answer, even when its text
    // is stable and the request was accepted by the network.
    if (receipt?.reconciliation === "submitted" &&
        !["WAITING_LOGIN", "DOUBAO_STREAM_ERROR"].includes(error?.code)) {
      const recovery = await recoverResultFromHistory(task).catch((recoveryError) => {
        void collectorLog(task, "result_queue.history_recovery_error", {
          attemptId,
          error: recoveryError instanceof Error
            ? recoveryError.message
            : String(recoveryError)
        }, "warn");
        return null;
      });
      if (recovery?.recovered) {
        const run = activeRuns.get(task.tabId);
        await updateSubmissionReceipt(task, run, "answer_detected", {
          resultDetectedAt: new Date().toISOString(),
          historyRecovery: recovery
        }).catch((receiptError) => {
          logSubmissionReceiptError(task, "history_recovery", receiptError);
        });
        void collectorLog(task, "result_queue.recovered_from_history", {
          attemptId,
          elapsedMs: Date.now() - startedAt,
          ...recovery,
          activeResultCount: parallelResultRuns.size
        }, "warn");
        return {
          source: "history_recovery",
          ...recovery
        };
      }
      void collectorLog(task, "result_queue.history_not_ready", {
        attemptId,
        ...recovery
      }, "warn");
    }
    void collectorLog(task, "result_queue.failed", {
      attemptId,
      elapsedMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      activeResultCount: parallelResultRuns.size
    }, "error");
    parallelResultRuns.delete(attemptId);
    throw error;
  }
}

async function completeSubmissionReceipt(task, result) {
  const run = activeRuns.get(task.tabId);
  let receipt = null;
  try {
    receipt = await updateSubmissionReceipt(task, run, "completed", {
      completedAt: new Date().toISOString(),
      answerLength: result?.result?.message?.length || 0,
      referenceCount: result?.result?.references?.length || 0
    });
  } catch (error) {
    logSubmissionReceiptError(task, "complete", error);
    receipt = task.submissionReceipt || null;
  }
  if (receipt) {
    void collectorLog(task, "submission.receipt_completed", {
      attemptId: receipt.attemptId,
      conversationId: receipt.conversationId,
      answerLength: receipt.answerLength,
      referenceCount: receipt.referenceCount
    });
    const resultRun = parallelResultRuns.get(receipt.attemptId);
    parallelResultRuns.delete(receipt.attemptId);
    void collectorLog(task, "result_queue.completed", {
      attemptId: receipt.attemptId,
      elapsedMs: resultRun?.startedAt ? Date.now() - resultRun.startedAt : null,
      activeResultCount: parallelResultRuns.size
    });
  }
}

async function logPlatformSubmissionNotConfirmed(
  tab,
  run,
  submitState,
  error,
  readInputState
) {
  const inputState = await readInputState(tab.id).catch(() => null);
  const pageDiagnostics = await readPlatformSubmissionDiagnostics(
    tab.id,
    run.task.platform
  ).catch((diagnosticError) => ({
    diagnosticError: diagnosticError instanceof Error
      ? diagnosticError.message
      : String(diagnosticError)
  }));
  const tabDiagnostics = await readBrowserTabDiagnostics(tab.id).catch(() => null);
  await collectorLog(run.task, "submit.not_confirmed", {
    tabId: tab.id,
    reason: error instanceof Error ? error.message : String(error),
    submitState: {
      method: submitState?.method || "unknown",
      buttonFound: Boolean(submitState?.buttonFound),
      buttonClass: submitState?.buttonClass || ""
    },
    inputFocused: Boolean(inputState?.focused),
    inputLength: inputState?.text?.length || 0,
    completionSeen: run.completionSeen,
    completionUrls: run.completionUrls.map(sanitizeLogUrl),
    observedPostCount: Number(run.observedPostCount || 0),
    questionMatchedPostCount: Number(run.questionMatchedPostCount || 0),
    enterFallbackAttempted: Boolean(run.enterFallbackAttempted),
    tab: tabDiagnostics,
    page: pageDiagnostics
  }, "error");
}

function mutatePlatformSafety(mutator) {
  const operation = platformSafetyWriteQueue
    .catch(() => {})
    .then(async () => {
      const stored = await chrome.storage.local.get(PLATFORM_SAFETY_KEY);
      const state = stored[PLATFORM_SAFETY_KEY] || {};
      const result = mutator(state);
      await chrome.storage.local.set({ [PLATFORM_SAFETY_KEY]: state });
      return result;
    });
  platformSafetyWriteQueue = operation.then(() => {}, () => {});
  return operation;
}

async function waitForDeepSeekSendWindow(task) {
  while (true) {
    const deepSeekDailyLimit = await getDeepSeekDailyLimit();
    const outcome = await mutatePlatformSafety((state) => {
      const now = Date.now();
      const current = state.deepseek || {};
      const attempts = Array.isArray(current.attempts)
        ? current.attempts.filter((value) =>
            now - Number(value) < DEEPSEEK_DAILY_WINDOW_MS
          )
        : [];
      const hourlyAttempts = attempts.filter((value) =>
        now - Number(value) < DEEPSEEK_RATE_WINDOW_MS
      );
      state.deepseek = { ...current, attempts };
      if (current.manualPaused) {
        return {
          blocked: true,
          manualPaused: true,
          reason: current.pauseReason || "DeepSeek 已进入人工安全暂停"
        };
      }
      const pausedUntil = Number(current.pausedUntil || 0);
      if (pausedUntil > now) {
        return {
          blocked: true,
          pausedUntil,
          reason: current.pauseReason || "DeepSeek 安全熔断仍在生效"
        };
      }
      if (hourlyAttempts.length >= DEEPSEEK_MAX_SENDS_PER_HOUR) {
        return {
          waitMs: Math.max(
            1_000,
            Number(hourlyAttempts[0]) + DEEPSEEK_RATE_WINDOW_MS - now
          ),
          limitType: "hourly",
          reason: `DeepSeek 安全限额：1小时最多${DEEPSEEK_MAX_SENDS_PER_HOUR}条`
        };
      }
      if (attempts.length >= deepSeekDailyLimit) {
        return {
          blocked: true,
          pausedUntil: Number(attempts[0]) + DEEPSEEK_DAILY_WINDOW_MS,
          reason: `DeepSeek 安全限额：24小时最多${deepSeekDailyLimit}条`
        };
      }
      const waitMs = attempts.length >= DEEPSEEK_SLOWDOWN_AFTER_DAILY_SENDS
        ? Math.max(0, Number(current.nextAllowedAt || 0) - now)
        : 0;
      return waitMs > 0
        ? { waitMs }
        : {
            ready: true,
            hourlyCount: hourlyAttempts.length,
            dailyCount: attempts.length
          };
    });

    if (outcome.blocked) {
      if (outcome.manualPaused) {
        void collectorLog(task, "rate_limit.blocked", {
          platform: "deepseek",
          reason: outcome.reason,
          manualPaused: true
        }, "error");
        throw new Error(`${outcome.reason}；请确认账号恢复后再手动解除暂停`);
      }
      const remainingMinutes = Math.max(
        1,
        Math.ceil((outcome.pausedUntil - Date.now()) / 60_000)
      );
      void collectorLog(task, "rate_limit.blocked", {
        platform: "deepseek",
        reason: outcome.reason,
        retryAfterMinutes: remainingMinutes
      }, "error");
      throw new Error(`${outcome.reason}，请约${remainingMinutes}分钟后重试；其余平台不受影响`);
    }
    if (outcome.waitMs > 0) {
      void collectorLog(task, "rate_limit.wait", {
        platform: "deepseek",
        waitMs: outcome.waitMs,
        limitType: outcome.limitType || "interval",
        reason: outcome.reason || "DeepSeek 随机安全发送间隔",
        minIntervalMs: DEEPSEEK_MIN_SEND_INTERVAL_MS,
        maxIntervalMs: DEEPSEEK_MAX_SEND_INTERVAL_MS,
        slowdownAfterDailySends: DEEPSEEK_SLOWDOWN_AFTER_DAILY_SENDS
      }, "warn");
      await setState(
        "queued",
        `DeepSeek 安全排队中，约${Math.ceil(outcome.waitMs / 1000)}秒后继续…`,
        task
      );
      await sleep(outcome.waitMs);
      continue;
    }
    void collectorLog(task, "rate_limit.ready", {
      platform: "deepseek",
      hourlyCount: outcome.hourlyCount,
      dailyCount: outcome.dailyCount,
      maxPerHour: DEEPSEEK_MAX_SENDS_PER_HOUR,
      maxPerDay: deepSeekDailyLimit,
      slowdownAfterDailySends: DEEPSEEK_SLOWDOWN_AFTER_DAILY_SENDS
    });
    return;
  }
}

async function recordDeepSeekSendAttempt(task) {
  const deepSeekDailyLimit = await getDeepSeekDailyLimit();
  const outcome = await mutatePlatformSafety((state) => {
    const now = Date.now();
    const current = state.deepseek || {};
    const attempts = Array.isArray(current.attempts)
      ? current.attempts.filter((value) =>
          now - Number(value) < DEEPSEEK_DAILY_WINDOW_MS
        )
      : [];
    const hourlyAttempts = attempts.filter((value) =>
      now - Number(value) < DEEPSEEK_RATE_WINDOW_MS
    );
    if (current.manualPaused) {
      return {
        blocked: true,
        reason: current.pauseReason || "DeepSeek 已进入人工安全暂停"
      };
    }
    if (Number(current.pausedUntil || 0) > now) {
      return {
        blocked: true,
        reason: current.pauseReason || "DeepSeek 安全熔断仍在生效"
      };
    }
    if (attempts.length >= DEEPSEEK_SLOWDOWN_AFTER_DAILY_SENDS &&
        Number(current.nextAllowedAt || 0) > now) {
      return {
        blocked: true,
        reason: "DeepSeek 随机安全发送间隔尚未结束"
      };
    }
    if (hourlyAttempts.length >= DEEPSEEK_MAX_SENDS_PER_HOUR ||
        attempts.length >= deepSeekDailyLimit) {
      return {
        blocked: true,
        reason: hourlyAttempts.length >= DEEPSEEK_MAX_SENDS_PER_HOUR
          ? `DeepSeek 安全限额：1小时最多${DEEPSEEK_MAX_SENDS_PER_HOUR}条`
          : `DeepSeek 安全限额：24小时最多${deepSeekDailyLimit}条`
      };
    }
    attempts.push(now);
    const delayMs = attempts.length >= DEEPSEEK_SLOWDOWN_AFTER_DAILY_SENDS
      ? randomBetween(
          DEEPSEEK_MIN_SEND_INTERVAL_MS,
          DEEPSEEK_MAX_SEND_INTERVAL_MS
        )
      : 0;
    state.deepseek = {
      ...current,
      attempts,
      lastSentAt: now,
      nextAllowedAt: now + delayMs,
      pausedUntil: 0,
      pauseReason: null
    };
    return {
      recorded: true,
      delayMs,
      hourlyCount: attempts.filter((value) =>
        now - Number(value) < DEEPSEEK_RATE_WINDOW_MS
      ).length,
      dailyCount: attempts.length
    };
  });
  if (outcome.blocked) {
    void collectorLog(task, "rate_limit.send_blocked", {
      platform: "deepseek",
      reason: outcome.reason
    }, "error");
    throw new Error(`${outcome.reason}；本题未发送`);
  }
  void collectorLog(task, "rate_limit.send_recorded", {
    platform: "deepseek",
    delayMs: outcome.delayMs,
    hourlyCount: outcome.hourlyCount,
    dailyCount: outcome.dailyCount,
    maxPerHour: DEEPSEEK_MAX_SENDS_PER_HOUR,
    maxPerDay: deepSeekDailyLimit,
    slowdownAfterDailySends: DEEPSEEK_SLOWDOWN_AFTER_DAILY_SENDS
  });
  return outcome;
}

function pauseDeepSeekAfterRiskResponse(task, status, retryAfterMs = 0) {
  return mutatePlatformSafety((state) => {
    const now = Date.now();
    const current = state.deepseek || {};
    const durationMs = status === 429
      ? Math.max(DEEPSEEK_RATE_LIMIT_PAUSE_MS, Number(retryAfterMs || 0))
      : 0;
    state.deepseek = {
      ...current,
      manualPaused: status === 403 ? true : Boolean(current.manualPaused),
      pausedUntil: status === 403
        ? Number(current.pausedUntil || 0)
        : Math.max(Number(current.pausedUntil || 0), now + durationMs),
      pauseReason: status === 403
        ? "DeepSeek 返回403，账号或访问可能受限，已进入人工暂停"
        : "DeepSeek 返回429，请求频率受到限制",
      lastHttpStatus: status,
      lastRiskAt: now,
      retryAfterMs: status === 429 ? durationMs : null
    };
    return state.deepseek;
  });
}

function qianwenCooldownError(remainingMs) {
  const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  const error = new Error(
    `千问账号处于拒答保护冷却中，请约${remainingMinutes}分钟后重试；本题未发送到平台`
  );
  error.code = "QIANWEN_REFUSAL_COOLDOWN";
  return error;
}

async function waitForQianwenSendWindow(task) {
  while (true) {
    const outcome = await mutatePlatformSafety((state) => {
      const now = Date.now();
      const current = state.qianwen || {};
      const pausedUntil = Number(current.pausedUntil || 0);
      if (pausedUntil > now) return { blocked: true, pausedUntil, reason: current.pauseReason };
      const nextAllowedAt = Number(current.nextAllowedAt || 0);
      if (nextAllowedAt > now) return { waitMs: nextAllowedAt - now };
      return { ready: true, lastSentAt: Number(current.lastSentAt || 0) };
    });
    if (outcome.blocked) {
      const remainingMs = outcome.pausedUntil - Date.now();
      void collectorLog(task, "rate_limit.blocked", {
        platform: "qianwen",
        reason: outcome.reason || "千问拒答保护冷却中",
        retryAfterMs: remainingMs
      }, "warn");
      throw qianwenCooldownError(remainingMs);
    }
    if (outcome.waitMs > 0) {
      void collectorLog(task, "rate_limit.wait", {
        platform: "qianwen",
        waitMs: outcome.waitMs,
        minIntervalMs: QIANWEN_MIN_SEND_INTERVAL_MS,
        reason: "千问安全发送间隔"
      }, "warn");
      await setState("queued", `千问安全排队中，约${Math.ceil(outcome.waitMs / 1000)}秒后继续…`, task);
      await sleep(outcome.waitMs);
      continue;
    }
    void collectorLog(task, "rate_limit.ready", {
      platform: "qianwen",
      lastSentAt: outcome.lastSentAt || null,
      minIntervalMs: QIANWEN_MIN_SEND_INTERVAL_MS
    });
    return;
  }
}

async function recordQianwenSendAttempt(task) {
  const outcome = await mutatePlatformSafety((state) => {
    const now = Date.now();
    const current = state.qianwen || {};
    if (!task.forceQianwenProbe && Number(current.pausedUntil || 0) > now) {
      return { blocked: true, pausedUntil: Number(current.pausedUntil) };
    }
    state.qianwen = {
      ...current,
      lastSentAt: now,
      nextAllowedAt: now + QIANWEN_MIN_SEND_INTERVAL_MS,
      ...(task.forceQianwenProbe ? {
        pausedUntil: 0,
        pauseReason: null,
        resumedAt: now
      } : {})
    };
    return { recorded: true, nextAllowedAt: state.qianwen.nextAllowedAt };
  });
  if (outcome.blocked) throw qianwenCooldownError(outcome.pausedUntil - Date.now());
  void collectorLog(task, "rate_limit.send_recorded", {
    platform: "qianwen",
    minIntervalMs: QIANWEN_MIN_SEND_INTERVAL_MS,
    nextAllowedAt: outcome.nextAllowedAt,
    bypassedCooldownForUserRetry: Boolean(task.forceQianwenProbe)
  });
}

function pauseQianwenAfterRefusal(task) {
  return mutatePlatformSafety((state) => {
    const now = Date.now();
    const current = state.qianwen || {};
    const pausedUntil = Math.max(Number(current.pausedUntil || 0), now + QIANWEN_REFUSAL_COOLDOWN_MS);
    state.qianwen = {
      ...current,
      pausedUntil,
      pauseReason: "千问返回固定拒答，可能触发限流或风控",
      lastRefusalAt: now
    };
    return state.qianwen;
  }).then((safety) => {
    void collectorLog(task, "rate_limit.cooldown_started", {
      platform: "qianwen",
      cooldownMs: Math.max(0, Number(safety.pausedUntil || 0) - Date.now()),
      reason: safety.pauseReason
    }, "warn");
    return safety;
  });
}

async function waitForPlatformRequest(tab, run) {
  const startedAt = Date.now();
  const deadline = Date.now() + 15_000;
  const diagnosticOffsets = isSubmissionDiagnosticPlatform(run.task.platform)
    ? [800, 2_500, 6_000, 11_000]
    : [];
  let diagnosticIndex = 0;
  while (Date.now() < deadline) {
    if (run.task.platform === "doubao") await pauseDoubaoSubmissionIfRequired(tab.id);
    if (run.safetyBlock) {
      throw new Error(run.safetyBlock.message);
    }
    if (run.completionSeen) {
      void collectorLog(run.task, "submit.confirmed", {
        elapsedMs: Date.now() - startedAt,
        tabId: run.tabId,
        requestCount: run.completionUrls.length,
        source: "bound_network_request"
      });
      return;
    }
    const elapsedMs = Date.now() - startedAt;
    if (diagnosticIndex < diagnosticOffsets.length &&
        elapsedMs >= diagnosticOffsets[diagnosticIndex]) {
      diagnosticIndex += 1;
      const [evidence, pageDiagnostics, tabDiagnostics] = await Promise.all([
        readSubmissionEvidence(tab.id, run.task.platform, run.task.question)
          .catch(() => null),
        readPlatformSubmissionDiagnostics(tab.id, run.task.platform).catch((error) => ({
          diagnosticError: error instanceof Error ? error.message : String(error)
        })),
        readBrowserTabDiagnostics(tab.id).catch(() => null)
      ]);
      void collectorLog(run.task, `${run.task.platform}.submit_confirmation_snapshot`, {
        elapsedMs: Date.now() - startedAt,
        tabId: run.tabId,
        completionSeen: run.completionSeen,
        completionUrls: run.completionUrls.map(sanitizeLogUrl),
        observedPostCount: Number(run.observedPostCount || 0),
        questionMatchedPostCount: Number(run.questionMatchedPostCount || 0),
        enterFallbackAttempted: Boolean(run.enterFallbackAttempted),
        evidence,
        tab: tabDiagnostics,
        page: pageDiagnostics
      }, evidence?.questionBubbleFound ? "warn" : "info");
      if (evidence?.questionBubbleFound) {
        void collectorLog(run.task, "submit.confirmed", {
          elapsedMs: Date.now() - startedAt,
          tabId: run.tabId,
          requestCount: run.completionUrls.length,
          source: "exact_user_question_bubble_during_wait",
          composerFound: evidence.composerFound,
          composerTextLength: evidence.composerTextLength
        }, "warn");
        return;
      }
      const expectedLength = compact(run.task.question).length;
      const safeEnterFallback = !run.enterFallbackAttempted &&
        run.submitMethod === "button" && elapsedMs >= 6_000 &&
        !run.completionSeen && Number(run.observedPostCount || 0) === 0 &&
        !evidence?.questionBubbleFound &&
        evidence?.composerTextLength === expectedLength &&
        pageDiagnostics?.composer?.focused === true &&
        pageDiagnostics?.composer?.compactTextLength === expectedLength &&
        pageDiagnostics?.visibilityState === "visible" &&
        Array.isArray(pageDiagnostics?.blockingSurfaces) &&
        pageDiagnostics.blockingSurfaces.length === 0 &&
        tabDiagnostics?.active === true;
      if (safeEnterFallback) {
        run.enterFallbackAttempted = true;
        void collectorLog(run.task, `${run.task.platform}.submit_enter_fallback`, {
          elapsedMs: Date.now() - startedAt,
          tabId: run.tabId,
          reason: "button_click_left_exact_draft_without_request_or_blocker",
          expectedLength,
          observedPostCount: Number(run.observedPostCount || 0),
          questionMatchedPostCount: Number(run.questionMatchedPostCount || 0),
          evidence,
          tab: tabDiagnostics,
          page: pageDiagnostics
        }, "warn");
        await pressEnter(tab.id);
        await sleep(150);
        const afterFallback = await readPlatformSubmissionDiagnostics(
          tab.id,
          run.task.platform
        )
          .catch(() => null);
        void collectorLog(
          run.task,
          `${run.task.platform}.submit_enter_fallback_dispatched`,
          {
            elapsedMs: Date.now() - startedAt,
            tabId: run.tabId,
            page: afterFallback
          },
          "warn"
        );
      }
    }
    await sleep(400);
  }

  const evidence = await readSubmissionEvidence(
    tab.id,
    run.task.platform,
    run.task.question
  ).catch(() => null);
  if (evidence?.questionBubbleFound) {
    void collectorLog(run.task, "submit.confirmed", {
      elapsedMs: Date.now() - startedAt,
      tabId: run.tabId,
      requestCount: run.completionUrls.length,
      source: "exact_user_question_bubble",
      composerFound: evidence.composerFound,
      composerTextLength: evidence.composerTextLength
    }, "warn");
    return;
  }
  const tabDiagnostics = await readBrowserTabDiagnostics(tab.id).catch(() => null);
  const platformDiagnostics = isSubmissionDiagnosticPlatform(run.task.platform)
    ? await readPlatformSubmissionDiagnostics(tab.id, run.task.platform).catch((error) => ({
        diagnosticError: error instanceof Error ? error.message : String(error)
      }))
    : null;
  void collectorLog(run.task, "submit.timeout", {
    elapsedMs: Date.now() - startedAt,
    tabId: run.tabId,
    completionSeen: run.completionSeen,
    activeSerialQueueWaiters: serialBrowserWaiting,
    retryCount: 0,
    composerFound: Boolean(evidence?.composerFound),
    composerFocused: Boolean(evidence?.composerFocused),
    composerTextLength: evidence?.composerTextLength || 0,
    questionBubbleFound: Boolean(evidence?.questionBubbleFound),
    completionUrls: run.completionUrls.map(sanitizeLogUrl),
    observedPostCount: Number(run.observedPostCount || 0),
    questionMatchedPostCount: Number(run.questionMatchedPostCount || 0),
    enterFallbackAttempted: Boolean(run.enterFallbackAttempted),
    tab: tabDiagnostics,
    page: platformDiagnostics
  }, "error");
  throw new Error(
    `${run.task.platform} 提交未被确认；为避免重复发送，插件没有自动重试`
  );
}

function readSubmissionEvidence(tabId, platform, question) {
  const composerSelector = CONVERSATION_INPUT_SELECTORS[platform] ||
    "textarea,[contenteditable='true'],[role='textbox']";
  const userSelector = {
    doubao: "[data-testid='message_text_content']",
    yuanbao: "[class*='human'],[class*='user-message'],[class*='message-user']",
    kimi: ".chat-content-item-user,[class*='chat-content-item-user'],[data-role='user']",
    deepseek: "[class*='message'][class*='user'],[data-role='user']",
    wenxin: "[class*='user-message'],[class*='message-user'],[data-role='user']",
    qianwen: "[class*='message'][class*='user'],[data-role='user']"
  }[platform] || "[data-role='user']";
  return evaluate(tabId, `(() => {
    const expected = ${JSON.stringify(compact(question))};
    const normalize = value => String(value || "").replace(/\\s+/g, "").trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const readText = el => {
      if (!el) return "";
      if (typeof el.value === "string") return el.value;
      const clone = el.cloneNode(true);
      clone.querySelectorAll(
        "[data-slate-placeholder='true'],[data-slate-zero-width]"
      ).forEach(node => node.remove());
      return clone.innerText || clone.textContent || "";
    };
    const composers = [...document.querySelectorAll(${JSON.stringify(composerSelector)})]
      .filter(visible);
    const composer = composers.at(-1) || null;
    const knownUserNodes = [...document.querySelectorAll(${JSON.stringify(userSelector)})]
      .filter(visible);
    const exactKnownUserNode = knownUserNodes.some(el => {
      if (composer?.contains(el) || el.contains(composer)) return false;
      const roleContainer = el.closest(
        "[data-role='user'],[data-testid*='user' i],[data-test-id*='user' i]," +
        "[class*='message-user' i],[class*='user-message' i]," +
        "[class*='human' i],[class*='question' i],[class*='query' i]"
      );
      const meta = normalize([
        el.getAttribute("data-role"),
        el.getAttribute("data-testid"),
        el.getAttribute("data-test-id"),
        el.getAttribute("class"),
        el.getAttribute("aria-label"),
        el.getAttribute("role"),
        roleContainer?.getAttribute("data-role"),
        roleContainer?.getAttribute("data-testid"),
        roleContainer?.getAttribute("data-test-id"),
        roleContainer?.getAttribute("class"),
        roleContainer?.getAttribute("aria-label"),
        roleContainer?.getAttribute("role")
      ].filter(Boolean).join(" "));
      const strictRole = /user|human|question|query|message-user|用户|我问/i.test(meta);
      return strictRole && normalize(readText(el)) === expected;
    });
    return {
      composerFound: Boolean(composer),
      composerFocused: Boolean(composer && (
        document.activeElement === composer || composer.contains(document.activeElement)
      )),
      composerTextLength: normalize(readText(composer)).length,
      questionBubbleFound: exactKnownUserNode
    };
  })()`);
}

function isYuanbaoResponsePending(run) {
  return Boolean(run?.yuanbaoPendingRequestIds?.size ||
    (run?.yuanbaoResponseFinishedAt &&
      Date.now() - run.yuanbaoResponseFinishedAt < YUANBAO_POST_STREAM_DOM_GRACE_MS));
}

async function waitForYuanbaoCompletion(tabId, run) {
  const deadline = Date.now() + TASK_TIMEOUT_MS;
  let lastAnswer = "";
  let stableRounds = 0;
  let interactionRounds = 0;
  let clickFailures = 0;
  let awaitingFollowup = false;
  let interactionBaseline = "";
  let followupSettling = false;
  while (Date.now() < deadline) {
    if (run.streamEnded && !run.yuanbaoPreludeLogged) {
      run.yuanbaoPreludeLogged = true;
      const networkAnswer = parseYuanbaoPayloads(run.payloads).answer;
      const hasNetworkAnswer = compact(networkAnswer).length >= 20;
      void collectorLog(run.task, hasNetworkAnswer
        ? "completion.stream_settling"
        : "completion.prelude_ignored", {
        tabId,
        reason: hasNetworkAnswer
          ? "wait_for_final_dom_or_interaction"
          : "stream_ended_without_usable_answer",
        payloadCount: run.payloads.length,
        payloadLengths: run.payloads.map((payload) => payload.length),
        networkAnswerLength: networkAnswer.length,
        completionRequestCount: run.completionUrls.length,
        completionUrls: run.completionUrls.map(sanitizeLogUrl)
      }, "warn");
    }
    const state = await evaluate(tabId, `(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
      };
      const generating = [...document.querySelectorAll("button")]
        .some(el => visible(el) && /停止|停止回答/.test(el.textContent || ""));
      const answers = [...document.querySelectorAll(${JSON.stringify(YUANBAO_ANSWER_SELECTOR)})]
        .filter(visible);
      const answer = (answers[answers.length - 1]?.innerText || "").trim();
      const latestAnswer = answers[answers.length - 1];
      let actionScope = latestAnswer;
      let copyReady = false;
      for (let depth = 0; actionScope && depth < 7; depth += 1) {
        copyReady = [...actionScope.querySelectorAll(
          "[aria-label='复制'],[aria-label*='复制选项'],span.yb-icon.icon-yb-ic_copy_2504"
        )].some(visible);
        if (copyReady) break;
        actionScope = actionScope.parentElement;
      }
      const elements = [...document.querySelectorAll("button,[role='button'],a,div,span")]
        .filter(visible)
        .filter(el => /跳过\\s*所有/i.test(String(el.innerText || el.textContent || "").replace(/\\s+/g, " ")))
        .sort((left, right) => String(left.innerText || left.textContent || "").length - String(right.innerText || right.textContent || "").length);
      const skip = elements[0];
      let card = skip;
      for (let depth = 0; skip && card?.parentElement && depth < 10; depth += 1) {
        const parent = card.parentElement;
        if (/\\b\\d{1,2}\\s*\\/\\s*\\d{1,2}\\b/.test(String(parent.innerText || parent.textContent || "").replace(/\\s+/g, " "))) { card = parent; break; }
        card = parent;
      }
      const cardText = skip ? String(card.innerText || card.textContent || "").trim() : "";
      return { generating, answer, copyReady, interactiveCardText: cardText };
    })()`);
    const interaction = yuanbaoInteractiveCardDetails(state?.interactiveCardText || "");
    if (interaction) {
      if (interactionRounds >= 8) throw new Error("元宝澄清选项超过自动跳过上限，未保存不完整回复");
      void collectorLog(run.task, "interactive_card_detected", {
        tabId, step: interaction.step, interactionRound: interactionRounds + 1,
        cardText: interaction.text
      });
      const skipped = await evaluate(tabId, `(() => {
        const visible = el => {
          if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
        };
        const text = el => String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
        const candidates = [...document.querySelectorAll("button,[role='button'],a,div,span")]
          .filter(visible).filter(el => /跳过\\s*所有/i.test(text(el))).sort((a, b) => text(a).length - text(b).length);
        const target = candidates[0]; if (!target) return false;
        (target.closest("button,[role='button'],a") || target).click(); return true;
      })()`);
      if (!skipped) {
        clickFailures += 1;
        if (clickFailures >= 3) throw new Error("元宝澄清选项无法自动跳过，未保存不完整回复");
        await sleep(POLL_MS); continue;
      }
      interactionRounds += 1; clickFailures = 0; awaitingFollowup = true;
      interactionBaseline = state?.answer || ""; followupSettling = false;
      lastAnswer = ""; stableRounds = 0;
      void collectorLog(run.task, "interactive_card_skipped", {
        tabId, step: interaction.step, interactionRound: interactionRounds,
        defaultAction: "skip_all"
      });
      await sleep(POLL_MS); continue;
    }
    if (awaitingFollowup && state?.answer && state.answer !== interactionBaseline) {
      awaitingFollowup = false; followupSettling = true; lastAnswer = ""; stableRounds = 0;
      void collectorLog(run.task, "interactive_card_followup_started", {
        tabId, interactionRounds, answerLength: state.answer.length
      });
    }
    if (state?.answer && state.answer === lastAnswer) stableRounds += 1;
    else stableRounds = 0;
    lastAnswer = state?.answer || "";
    if (followupSettling && stableRounds >= 4) {
      followupSettling = false;
      void collectorLog(run.task, "interactive_card_followup_settled", { tabId, interactionRounds, answerLength: lastAnswer.length });
    }
    if (!awaitingFollowup && !followupSettling && !isYuanbaoResponsePending(run) &&
        !state?.generating && lastAnswer &&
        ((state?.copyReady && stableRounds >= 1) || stableRounds >= 4)) {
      void collectorLog(run.task, "completion.dom_ready", {
        tabId,
        answerLength: lastAnswer.length,
        copyReady: Boolean(state.copyReady),
        stableRounds,
        responseFinished: run.responseFinished,
        streamEnded: run.streamEnded
      });
      return;
    }
    await sleep(POLL_MS);
  }
  throw new Error("等待元宝回答完成超时");
}

async function waitForYuanbaoNetworkPayload(run, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (run.payloads.length > 0 || run.responseFinished) return;
    await sleep(200);
  }
}

async function waitForYuanbaoHintPayload(run, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (run.auxiliaryPayloads?.length > 0) return;
    await sleep(200);
  }
}

async function extractYuanbaoDomAnswer(tabId) {
  return evaluate(tabId, `(() => {
    const nodes = [...document.querySelectorAll(${JSON.stringify(YUANBAO_ANSWER_SELECTOR)})].filter(el => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    });
    return (nodes[nodes.length - 1]?.innerText || "").trim();
  })()`);
}

async function extractYuanbaoUiReferences(tabId) {
  const triggerDeadline = Date.now() + 8_000;
  let trigger = null;
  while (Date.now() < triggerDeadline && !trigger) {
    trigger = await evaluate(tabId, `(() => {
      const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" &&
          s.visibility !== "hidden" && s.opacity !== "0";
      };
      const clickable = el => el?.closest?.(
        "button,[role='button'],a,#search-guide-tool,[data-toolbar-type='citation']"
      ) || el;
      const direct = [
        ...document.querySelectorAll(
          "#search-guide-tool,[data-toolbar-type='citation']," +
          ".ToolbarSearchGuid_searchGuidTool__M81L2"
        )
      ].filter(visible).at(-1);
      const labelled = [...document.querySelectorAll("button,[role='button'],a,span,div")]
        .filter(visible)
        .filter(el => {
          const text = normalize(el.innerText || el.textContent);
          return /^(?:引用来源|参考来源|Sources?)(?:\\s*[（(]?\\s*\\d+\\s*[）)]?)?$/i.test(text);
        })
        .sort((a, b) => {
          const ar = a.getBoundingClientRect();
          const br = b.getBoundingClientRect();
          return br.top - ar.top || a.childElementCount - b.childElementCount;
        })[0];
      const sourceClass = [
        ...document.querySelectorAll("span.ToolbarSearchGuid_source__XMsID")
      ].filter(visible).at(-1);
      const el = clickable(direct || labelled || sourceClass);
      if (!visible(el)) return null;
      el.scrollIntoView({ block: "center", inline: "nearest" });
      const r = el.getBoundingClientRect();
      return {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        text: normalize(el.innerText || el.textContent)
      };
    })()`);
    if (!trigger) await sleep(200);
  }
  if (trigger) {
    console.info("[collector] yuanbao reference trigger", trigger);
    await mouseClick(tabId, trigger.x, trigger.y);
    const deadline = Date.now() + 8_000;
    let lastCount = -1;
    let stableRounds = 0;
    while (Date.now() < deadline) {
      const panel = await readYuanbaoReferencePanelState(tabId);
      if (panel?.count > 0 && panel.count === lastCount) stableRounds += 1;
      else stableRounds = 0;
      lastCount = panel?.count ?? -1;
      if (panel?.count > 0 &&
          ((panel.expected > 0 && panel.count >= panel.expected) || stableRounds >= 3)) {
        break;
      }
      await sleep(150);
    }
  }
  return evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
    const externalUrl = value => {
      if (!value) return "";
      try {
        const url = new URL(value, document.baseURI);
        if (!/^https?:$/.test(url.protocol) || url.hostname.endsWith("yuanbao.tencent.com")) return "";
        return url.href;
      } catch { return ""; }
    };
    const seen = new Set();
    const references = [];
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const headings = [...document.querySelectorAll("h1,h2,h3,h4,div,span")]
      .filter(visible)
      .filter(el => /^(?:引用来源|参考来源|Reference Source)(?:\\s*[（(]?\\s*\\d+\\s*[）)]?)?$/i
        .test(normalize(el.innerText || el.textContent)));
    const heading = headings.at(-1);
    let panel = document.querySelector(".agent-dialogue-references");
    if (!visible(panel) && heading) {
      let current = heading.parentElement;
      while (current && current !== document.body) {
        const r = current.getBoundingClientRect();
        const candidates = current.querySelectorAll(
          "[dt-ext6],[data-url],a[href],li,[class*='item'],[class*='card']"
        ).length;
        if (visible(current) && r.width >= 260 && candidates >= 2) {
          panel = current;
          break;
        }
        current = current.parentElement;
      }
    }
    const list = panel?.querySelector("ul.agent-dialogue-references__list") ||
      document.querySelector("ul.agent-dialogue-references__list");
    const root = list || panel;
    const items = root ? [...root.querySelectorAll(
      "li.agent-dialogue-references__item,li,[class*='ref_card']," +
      "[dt-ext6],[data-url],[class*='reference'][class*='item']"
    )].filter(visible) : [];
    for (const item of items) {
      const card = item.querySelector(".hyc-common-markdown__ref_card");
      const link = item.querySelector("a[href]");
      const url = externalUrl(item.getAttribute("dt-ext6")) ||
        externalUrl(card?.getAttribute("data-url")) ||
        externalUrl(item.getAttribute("data-url")) ||
        externalUrl(link?.href);
      if (!url || seen.has(url)) continue;
      const source = normalize(
        item.getAttribute("dt-ext3") ||
        item.querySelector(".hyc-common-markdown__ref_card-foot__source_txt")?.textContent
      );
      const title = normalize(
        item.querySelector(".hyc-common-markdown__ref_card-title")?.textContent ||
        item.querySelector("[class*='title']")?.textContent
      );
      const desc = normalize(
        item.querySelector(".hyc-common-markdown__ref_card-desc")?.textContent ||
        item.querySelector("[class*='desc'],[class*='summary']")?.textContent
      );
      seen.add(url);
      references.push({ url, title: title || source || desc || url });
    }
    return references.slice(0, 30);
  })()`);
}

async function readYuanbaoReferencePanelState(tabId) {
  return evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const heading = [...document.querySelectorAll(
      ".agent-dialogue-references__header-txt,h1,h2,h3,h4,div,span"
    )].filter(visible).find(el =>
      /^(?:引用来源|参考来源|Reference Source)(?:\\s*[（(]?\\s*\\d+\\s*[）)]?)?$/i
        .test(normalize(el.innerText || el.textContent))
    );
    const match = normalize(heading?.innerText || heading?.textContent)
      .match(/[（(]?\\s*(\\d+)\\s*[）)]?\\s*$/);
    const expected = match ? Number(match[1]) : -1;
    const oldList = document.querySelector("ul.agent-dialogue-references__list");
    if (visible(oldList)) {
      return {
        open: true,
        expected,
        count: oldList.querySelectorAll(
          ":scope > li,:scope [class*='item'],:scope [dt-ext6],:scope [data-url]"
        ).length
      };
    }
    if (!heading) return { open: false, expected: -1, count: 0 };
    let current = heading.parentElement;
    while (current && current !== document.body) {
      const count = current.querySelectorAll(
        "[dt-ext6],[data-url],a[href],li,[class*='item'],[class*='card']"
      ).length;
      const r = current.getBoundingClientRect();
      if (visible(current) && r.width >= 260 && count >= 2) {
        return { open: true, expected, count };
      }
      current = current.parentElement;
    }
    return { open: true, expected, count: 0 };
  })()`);
}

async function dismissKimiStartupModal(tabId) {
  const point = await evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const target = [...document.querySelectorAll("button,[role='button']")]
      .filter(visible)
      .find(el => /^(稍后再说|以后再说|下次再说|暂不体验)$/
        .test(String(el.innerText || el.textContent || "").trim()));
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (point) {
    await mouseClick(tabId, point.x, point.y);
    await sleep(300);
  }
}

async function ensureFreshKimiConversation(tabId) {
  const before = await readConversationSnapshot(tabId, "kimi");
  await logConversationSnapshot(tabId, "kimi", "conversation.before", before);
  if (isFreshConversationSnapshot(before)) {
    await logConversationSnapshot(tabId, "kimi", "conversation.reset_verified", before);
    return;
  }

  const point = await evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, "").trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const matches = text => /^(?:新建(?:会话|对话)|新对话|newchat)(?:(?:ctrl|control|cmd|command|⌘|⌃)?k)?$/i
      .test(normalize(text));
    const direct = document.querySelector(
      "a.new-chat-btn,a[aria-label='New Chat'],a[title='New Chat']"
    );
    const target = (visible(direct) ? direct : null) || [...document.querySelectorAll(
      "nav button,nav a,aside button,aside a,header button,header a," +
      "[role='navigation'] button,[role='navigation'] a," +
      "nav [role='button'],aside [role='button'],[role='navigation'] [role='button']"
    )].filter(visible).find(el => matches(
      el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title")
    ));
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (point) {
    void collectorLog(activeRuns.get(tabId)?.task, "conversation.reset_action", {
      tabId,
      platform: "kimi",
      method: "new_chat_button"
    });
    await mouseClick(tabId, point.x, point.y);
  } else {
    const platformInfo = await chrome.runtime.getPlatformInfo();
    const modifiers = platformInfo.os === "mac" ? 4 : 2;
    void collectorLog(activeRuns.get(tabId)?.task, "conversation.reset_action", {
      tabId,
      platform: "kimi",
      method: "keyboard_shortcut"
    });
    await command(tabId, "Input.dispatchKeyEvent", {
      type: "keyDown", key: "k", code: "KeyK", modifiers
    });
    await command(tabId, "Input.dispatchKeyEvent", {
      type: "keyUp", key: "k", code: "KeyK", modifiers
    });
  }
  await dismissKimiStartupModal(tabId);
  if (await waitForFreshConversation(tabId, "kimi", before, 5_000)) return;

  void collectorLog(activeRuns.get(tabId)?.task, "conversation.reset_fallback", {
    tabId,
    platform: "kimi",
    reason: "new_chat_action_did_not_clear_transcript"
  }, "warn");
  await chrome.tabs.update(tabId, { url: KIMI_URL });
  await waitForTabComplete(tabId, 30_000);
  await sleep(800);
  await dismissKimiStartupModal(tabId);
  if (!(await waitForFreshConversation(tabId, "kimi", before))) {
    throw new Error("Kimi 无法进入新对话");
  }
}

async function waitForKimiInput(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await evaluate(tabId, `(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" &&
          s.visibility !== "hidden";
      };
      const input = [...document.querySelectorAll(
        ".chat-input-editor[contenteditable='true']," +
        "[class*='chat-input-editor'][contenteditable='true']," +
        "[role='textbox'],[contenteditable='true'],textarea"
      )].find(visible);
      const blocking = [...document.querySelectorAll(
        "[role='dialog'],[aria-modal='true'],[class*='login'],[class*='Login']," +
        "[class*='modal'],[class*='Modal'],[class*='dialog'],[class*='Dialog']," +
        "[class*='captcha']"
      )].find(el => visible(el) &&
        /登录|扫码|手机|验证码|安全验证|滑块|sign\\s*in|log\\s*in|wechat\\s*qr\\s*code|phone\\s*number|verification\\s*code/i
          .test(el.innerText || ""));
      return { ready: Boolean(input), authRequired: Boolean(blocking) };
    })()`);
    if (state?.authRequired) {
      await notifyUserAttention(
        tabId,
        "Kimi 需要登录或验证",
        "请完成 Kimi 登录或验证，然后在插件中点击“登录后继续”。"
      );
      const error = new Error("Kimi 页面要求登录或验证");
      error.code = "WAITING_LOGIN";
      throw error;
    }
    if (state?.ready) return;
    await sleep(500);
  }
  throw new Error("未找到 Kimi 输入框");
}

async function kimiInputPoint(tabId) {
  return evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const el = [...document.querySelectorAll(
      ".chat-input-editor[contenteditable='true']," +
      "[class*='chat-input-editor'][contenteditable='true']," +
      "[role='textbox'],[contenteditable='true'],textarea"
    )].find(visible);
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "nearest" });
    el.focus();
    const r = el.getBoundingClientRect();
    return {
      x: r.left + Math.min(r.width / 2, 160),
      y: r.top + r.height / 2,
      tag: el.tagName,
      className: String(el.className || "")
    };
  })()`);
}

async function typeKimiQuestion(tabId, question) {
  const point = await kimiInputPoint(tabId);
  if (!point) throw new Error("输入时 Kimi 输入框已消失");
  await mouseClick(tabId, point.x, point.y);
  const platformInfo = await chrome.runtime.getPlatformInfo();
  const selectAllModifier = platformInfo.os === "mac" ? 4 : 2;
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key: "a", code: "KeyA", modifiers: selectAllModifier
  });
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key: "a", code: "KeyA", modifiers: selectAllModifier
  });
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key: "Backspace", code: "Backspace"
  });
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key: "Backspace", code: "Backspace"
  });
  await ensureQuestionInputCleared(tabId, readKimiInputState, "Kimi");
  for (const char of question) {
    await command(tabId, "Input.insertText", { text: char });
    await sleep(randomBetween(45, 110));
  }
}

async function readKimiInputState(tabId) {
  return evaluate(tabId, `(() => {
    const active = document.activeElement;
    const el = active?.matches?.(
      ".chat-input-editor[contenteditable='true']," +
      "[class*='chat-input-editor'][contenteditable='true']," +
      "[role='textbox'],[contenteditable='true'],textarea"
    ) ? active : active?.closest?.(
      "[role='textbox'],[contenteditable='true'],textarea"
    );
    if (!el) return { text: "", focused: false };
    return {
      text: String(typeof el.value === "string" ? el.value : (el.innerText || el.textContent || "")),
      focused: true
    };
  })()`);
}

async function sendKimiQuestion(tabId) {
  return sendDiagnosedPlatformQuestion(tabId, "kimi");
}

async function waitForKimiCompletion(tabId, run) {
  const deadline = Date.now() + KIMI_TASK_TIMEOUT_MS;
  let lastAnswer = "";
  let stableRounds = 0;
  let streamEndObserved = false;
  while (Date.now() < deadline) {
    const state = await evaluate(tabId, `(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" &&
          s.visibility !== "hidden";
      };
      const generating = [...document.querySelectorAll("button,[role='button']")]
        .some(el => visible(el) && /停止|停止生成|Stop/i.test(
          el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || ""
        ));
      const roots = [...document.querySelectorAll(
        ".chat-content-item-assistant,[class*='chat-content-item-assistant'],[data-role='assistant']"
      )].filter(visible);
      const root = roots.at(-1);
      const contentCandidates = root ? [...root.querySelectorAll(
        ".markdown-container,[class*='markdown-container']," +
        ".markdown-body,[class*='markdown-body'],.markdown"
      )].filter(visible) : [];
      const content = contentCandidates
        .map(el => ({
          el,
          text: String(el.innerText || el.textContent || "").trim()
        }))
        .sort((left, right) => right.text.length - left.text.length)[0] ||
        (root ? {
          el: root,
          text: String(root.innerText || root.textContent || "").trim()
        } : null);
      const finalUiVisible = root && [...root.querySelectorAll(
        "button,[role='button'],a,[aria-label],[title],[class*='reference']," +
        ".segment-assistant-actions svg[name='Copy']," +
        ".segment-assistant-actions svg[name='Refresh']," +
        ".segment-assistant-actions .ref-action"
      )].filter(visible).some(el => /^(?:references?|引用|来源|复制|copy|重新生成|regenerate)(?:\\s|$)/i.test(
        String(
          el.innerText || el.textContent ||
          el.getAttribute("aria-label") || el.getAttribute("title") ||
          el.getAttribute("name") || ""
        ).trim()
      ));
      return {
        generating,
        answer: content?.text || "",
        finalUiVisible,
        progressLike: /用户问的是.*(?:需要|先).*(?:搜索|查找)|让我先搜索|正在搜索|正在查找/i
          .test(content?.text || "")
      };
    })()`);
    if (run.streamEnded && !streamEndObserved) {
      streamEndObserved = true;
      lastAnswer = "";
      stableRounds = 0;
    }
    if (state?.answer && state.answer === lastAnswer) stableRounds += 1;
    else stableRounds = 0;
    lastAnswer = state?.answer || lastAnswer;
    if (run.streamEnded && !state?.generating && !state?.progressLike &&
        lastAnswer.length >= 80 && stableRounds >= 1) {
      return;
    }
    if (state?.finalUiVisible && !state?.generating && !state?.progressLike &&
        lastAnswer.length >= 80 && stableRounds >= 4) {
      return;
    }
    // 没捕获到对话接口时，允许完整正文稳定作为最后兜底。
    if (!run.completionSeen && !state?.generating &&
        lastAnswer.length >= 80 && stableRounds >= 6) {
      return;
    }
    await sleep(POLL_MS);
  }
  throw new Error("等待 Kimi 回答完成超时");
}

async function waitForKimiNetworkPayload(run, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (run.payloads.length > 0 || run.responseFinished) return;
    await sleep(200);
  }
}

async function extractKimiDomAnswer(tabId) {
  return evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const roots = [...document.querySelectorAll(
      ".chat-content-item-assistant,[class*='chat-content-item-assistant'],[data-role='assistant']"
    )].filter(visible);
    const root = roots.at(-1);
    const contentCandidates = root ? [...root.querySelectorAll(
      ".markdown-container,[class*='markdown-container']," +
      ".markdown-body,[class*='markdown-body'],.markdown"
    )].filter(visible) : [];
    const content = contentCandidates
      .map(el => normalize(el.innerText || el.textContent || ""))
      .sort((left, right) => right.length - left.length)[0];
    return content || normalize(root?.innerText || root?.textContent || "");
  })()`);
}

async function extractKimiUiReferences(tabId) {
  const inline = await readKimiVisibleReferences(tabId, true);
  if (inline.length) return inline;
  const openedPanel = await readKimiVisibleReferences(tabId, false);
  if (openedPanel.length) return openedPanel;
  const trigger = await evaluate(tabId, `(() => {
    const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const pattern = /(?:^(?:引用|来源|参考资料|参考链接|references?|sources?)(?:\\s*[（(]?\\d+[）)]?)?$)|(?:(?:search\\b|搜索)[\\s\\S]{0,120}?\\d+\\s*(?:results?|条结果))/i;
    const scopes = [...document.querySelectorAll(
      ".chat-content-item-assistant,[class*='chat-content-item-assistant']," +
      "[data-role='assistant'],article"
    )].filter(visible);
    const scope = scopes.at(-1) || document.body;
    const candidates = [...scope.querySelectorAll(
      "button,[role='button'],div[role='button'],span[role='button']"
    )].filter(visible);
    const target = candidates.reverse().find(el => pattern.test(normalize(
      el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title")
    )));
    if (!target) return null;
    target.scrollIntoView({ block: "center", inline: "nearest" });
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!trigger) return [];
  await mouseClick(tabId, trigger.x, trigger.y);
  const deadline = Date.now() + 6_000;
  let lastCount = -1;
  let stableRounds = 0;
  while (Date.now() < deadline) {
    const references = await readKimiVisibleReferences(tabId, false);
    if (references.length > 0 && references.length === lastCount) stableRounds += 1;
    else stableRounds = 0;
    lastCount = references.length;
    if (references.length > 0 && stableRounds >= 3) return references;
    await sleep(150);
  }
  return readKimiVisibleReferences(tabId, false);
}

async function readKimiVisibleReferences(tabId, inlineOnly) {
  return evaluate(tabId, `((inlineOnly) => {
    const normalize = value => String(value || "").replace(/\\s+/g, " ").trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    const externalUrl = value => {
      if (!value) return "";
      try {
        const url = new URL(value, document.baseURI);
        if (!/^https?:$/.test(url.protocol) ||
            /(^|\\.)kimi\\.com$|(^|\\.)moonshot\\.cn$/.test(url.hostname)) return "";
        return url.href;
      } catch { return ""; }
    };
    const urlFrom = el => externalUrl(el.href) ||
      externalUrl(el.getAttribute("data-source-url")) ||
      externalUrl(el.getAttribute("data-url")) ||
      externalUrl(el.getAttribute("data-href")) ||
      externalUrl(el.getAttribute("data-link"));
    let root = null;
    if (inlineOnly) {
      root = [...document.querySelectorAll(
        ".chat-content-item-assistant,[class*='chat-content-item-assistant'],[data-role='assistant']"
      )].filter(visible).at(-1);
    } else {
      const headingPattern = /^(?:(?:来源|参考资料|参考链接|引用|sources?|references?)(?:\\s*[（(]?\\d+[）)]?)?|(?:search|搜索)\\s*\\d+(?:\\s*(?:results?|条结果))?)$/i;
      const headings = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6,header,div,span")]
        .filter(visible)
        .filter(el => headingPattern.test(normalize(el.innerText || el.textContent)));
      const heading = headings.at(-1);
      let current = heading?.parentElement;
      while (current && current !== document.body) {
        const marker = [
          current.id || "",
          current.className || "",
          current.getAttribute("role") || ""
        ].join(" ");
        const links = current.querySelectorAll(
          "a[href],[data-url],[data-href],[data-link],[data-source-url]"
        ).length;
        if (visible(current) && links > 0 &&
            (/reference|citation|source|drawer|panel|dialog|complementary/i.test(marker) ||
             links >= 2)) {
          root = current;
          break;
        }
        current = current.parentElement;
      }
    }
    if (!root) return [];
    const seen = new Set();
    const references = [];
    for (const node of root.querySelectorAll(
      "a[href],[data-url],[data-href],[data-link],[data-source-url]"
    )) {
      if (!visible(node)) continue;
      const url = urlFrom(node);
      if (!url || seen.has(url)) continue;
      const card = node.closest(
        "li,article,[role='listitem'],[class*='card'],[class*='reference']," +
        "[class*='citation'],[class*='source']"
      ) || node;
      const title = normalize(
        card.querySelector?.("[class*='title']")?.textContent ||
        node.innerText || node.textContent || node.getAttribute("aria-label") ||
        node.getAttribute("title") || card.textContent || url
      );
      seen.add(url);
      references.push({ url, title: title || url });
    }
    return references.slice(0, 30);
  })(${JSON.stringify(inlineOnly)})`);
}

async function attach(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (error) {
    if (!String(error).includes("already attached")) throw error;
  }
}

async function detach(tabId) {
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // 标签页关闭或已断开时忽略。
  }
}

function command(tabId, method, params = {}) {
  return withTimeout(
    chrome.debugger.sendCommand({ tabId }, method, params),
    10_000,
    `CDP ${method} 超时`
  );
}

async function evaluate(tabId, expression, returnByValue = true) {
  const response = await command(tabId, "Runtime.evaluate", {
    expression,
    returnByValue,
    awaitPromise: true
  });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.text || "页面脚本执行失败");
  }
  return response.result?.value;
}

async function extractDomMarkdownContent(tabId, selectors) {
  const selectorList = JSON.stringify(selectors);
  return evaluate(tabId, `(() => {
    const toMarkdown = (${DOM_ELEMENT_TO_MARKDOWN_SOURCE});
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
        s.visibility !== "hidden";
    };
    for (const selector of ${selectorList}) {
      const nodes = [...document.querySelectorAll(selector)].filter(visible);
      const node = nodes.at(-1);
      if (!node) continue;
      const text = String(node.innerText || node.textContent || "").trim();
      const markdown = toMarkdown(node);
      if (text || markdown) return { text, markdown, selector };
    }
    return { text: "", markdown: "", selector: "" };
  })()`);
}

async function waitForInput(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await pauseDoubaoSubmissionIfRequired(tabId);
    const state = await evaluate(tabId, `(() => {
      const selectors = [
        "[placeholder*='发消息']",
        "div[role='textbox']",
        ".chat-input-editor",
        "textarea",
        "[contenteditable='true']"
      ];
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
      };
      const input = selectors.map(s => [...document.querySelectorAll(s)].find(visible)).find(Boolean);
      return {
        ready: Boolean(input),
        loginRequired: !input && /登录|扫码登录|手机号登录|短信登录/.test(document.body.innerText.slice(0, 5000))
      };
    })()`);
    if (state?.loginRequired) throw new Error("豆包尚未登录，请先在标签页完成登录");
    if (state?.ready) return;
    await sleep(500);
  }
  throw new Error("未找到豆包输入框");
}

async function inputCenter(tabId) {
  return evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    };
    const send = document.querySelector("#flow-end-msg-send");
    const candidates = [...document.querySelectorAll(
      "[placeholder*='发消息'],.chat-input-editor,textarea,div[role='textbox'],[contenteditable='true']"
    )].filter(visible);
    const sendRect = visible(send) ? send.getBoundingClientRect() : null;
    const scored = candidates.map(el => {
      const r = el.getBoundingClientRect();
      const placeholder = el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || "";
      let score = r.top;
      if (/发消息/.test(placeholder)) score += 100000;
      if (el.matches(".chat-input-editor,div[role='textbox'],textarea")) score += 10000;
      if (sendRect && Math.abs((r.top + r.bottom) / 2 - (sendRect.top + sendRect.bottom) / 2) < 180) {
        score += 50000;
      }
      return { el, score };
    }).sort((a, b) => b.score - a.score);
    const el = scored[0]?.el;
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "nearest" });
    el.focus();
    const r = el.getBoundingClientRect();
    return {
      x: r.left + Math.min(r.width / 2, 120),
      y: r.top + r.height / 2,
      selector: el.id ? "#" + el.id :
        (el.getAttribute("placeholder") ? "[placeholder='" + el.getAttribute("placeholder") + "']" :
          el.tagName.toLowerCase() + (el.className ? "." + String(el.className).trim().split(/\\s+/).slice(0, 2).join(".") : ""))
    };
  })()`);
}

async function typeQuestion(tabId, question) {
  const point = await inputCenter(tabId);
  if (!point) throw new Error("输入时豆包输入框已消失");
  await mouseClick(tabId, point.x, point.y);
  const focused = await evaluate(tabId, `(() => {
    const el = document.activeElement;
    return Boolean(el && (
      el.matches?.("textarea,[contenteditable='true'],[role='textbox'],.chat-input-editor") ||
      el.closest?.("[contenteditable='true'],[role='textbox'],.chat-input-editor")
    ));
  })()`);
  if (!focused) throw new Error(`豆包输入框未获得焦点（目标=${point.selector}）`);
  const platformInfo = await chrome.runtime.getPlatformInfo();
  const selectAllModifier = platformInfo.os === "mac" ? 4 : 2;
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key: "a", code: "KeyA", modifiers: selectAllModifier
  });
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key: "a", code: "KeyA", modifiers: selectAllModifier
  });
  await ensureQuestionInputCleared(tabId, readInputState, "豆包");
  for (const char of question) {
    await command(tabId, "Input.insertText", { text: char });
    await sleep(randomBetween(45, 110));
  }
  await sleep(randomBetween(500, 900));
}

async function readInputState(tabId) {
  return evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    };
    const active = document.activeElement;
    const el = active?.matches?.("textarea,[contenteditable='true'],[role='textbox'],.chat-input-editor")
      ? active
      : active?.closest?.("[contenteditable='true'],[role='textbox'],.chat-input-editor");
    if (!visible(el)) return { text: "", focused: false, selector: "none" };
    return {
      text: String(typeof el.value === "string" ? el.value : (el.innerText || el.textContent || "")),
      focused: true,
      selector: el.id ? "#" + el.id :
        (el.getAttribute("placeholder") ? "[placeholder='" + el.getAttribute("placeholder") + "']" :
          el.tagName.toLowerCase() + (el.className ? "." + String(el.className).trim().split(/\\s+/).slice(0, 2).join(".") : ""))
    };
  })()`);
}

async function sendButtonCenter(tabId) {
  return evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" &&
             s.visibility !== "hidden" && el.getAttribute("aria-disabled") !== "true";
    };
    const exact = document.querySelector("#flow-end-msg-send");
    const el = visible(exact) ? exact : null;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      disabled: el.disabled || el.getAttribute("aria-disabled") === "true"
    };
  })()`);
}

async function clickSend(tabId) {
  const point = await sendButtonCenter(tabId);
  if (!point) throw new Error("未找到豆包发送按钮 #flow-end-msg-send");
  if (point.disabled) throw new Error("豆包发送按钮仍处于禁用状态，问题可能没有正确写入");
  await mouseClick(tabId, point.x, point.y);
}

async function mouseClick(tabId, x, y) {
  await command(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed", x, y, button: "left", clickCount: 1
  });
  await command(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased", x, y, button: "left", clickCount: 1
  });
}

async function pressEnter(tabId) {
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13
  });
  await command(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13
  });
}

function doubaoVerificationRetry(message) {
  const error = new Error("等待人工验证：" + message);
  error.code = "WAITING_LOGIN";
  error.waitingMessage = "豆包采集已暂停，请检查验证状态后重试";
  return error;
}

async function readDoubaoVerificationState(tabId) {
  try {
    return await evaluate(tabId, "(" + scanDoubaoVerificationPage.toString() + ")()");
  } catch (error) {
    if (/execution context was destroyed|cannot find context|cannot find default execution context/i.test(error.message)) {
      return null;
    }
    throw error;
  }
}

async function pauseDoubaoSubmissionIfRequired(tabId) {
  const verification = await readDoubaoVerificationState(tabId);
  if (!verification?.required) return;
  throw Object.assign(new Error("豆包正在显示验证码"), {
    code: "DOUBAO_VERIFICATION_PENDING",
    verification
  });
}

async function waitForDoubaoVerificationClear(run, phase, ui) {
  const { tabId, task } = run;
  const startedAt = Date.now();
  void collectorLog(task, "doubao.verification_required", { tabId, phase, ui }, "warn");
  await setState("waiting_login", "等待人工验证：请在豆包标签页完成验证码，随后继续采集", task, {
    verificationPending: true
  });
  await activateTabById(tabId).catch(() => {});
  const notificationId = await notifyUserAttention(
    tabId, "豆包需要完成验证码", "请在豆包标签页手动完成验证，插件随后继续处理队列。"
  ).catch(() => null);
  try {
    // Keep the platform queue parked while the dialog is open, regardless of
    // the answer deadline. A transient navigation must not count as clearance.
    let clearRounds = 0;
    while (clearRounds < 2) {
      await sleep(POLL_MS);
      const state = await readDoubaoVerificationState(tabId);
      clearRounds = state?.ready && !state.required ? clearRounds + 1 : 0;
    }
  } catch (error) {
    void collectorLog(task, "doubao.verification_interrupted", { tabId, phase, error: error.message }, "warn");
    throw doubaoVerificationRetry("豆包验证页面已关闭或断开，请检查后重试");
  } finally {
    if (notificationId) {
      attentionTabs.delete(notificationId);
      await chrome.notifications.clear(notificationId).catch(() => {});
      if (!attentionTabs.size) await chrome.action.setBadgeText({ text: "" }).catch(() => {});
    }
  }
  const elapsedMs = Date.now() - startedAt;
  if (run.acceptCompletionEvents) run.verificationClearedAfterSend = true;
  void collectorLog(task, "doubao.verification_cleared", { tabId, phase, elapsedMs });
  await setState("running", "豆包验证弹窗已关闭，正在继续采集…", task);
  return elapsedMs;
}

async function checkDoubaoVerification(run, phase) {
  let ui = await readDoubaoVerificationState(run.tabId);
  let rejection = getDoubaoVerificationSignal(run.payloads);
  let streamFailed = hasDoubaoStreamError(run.payloads.at(-1));
  if (!ui?.required && (rejection || streamFailed)) {
    // A Doubao request can report STREAM_ERROR before the challenge renders.
    const until = Date.now() + DOUBAO_VERIFICATION_OVERLAY_GRACE_MS;
    while (!ui?.required && (rejection || streamFailed) && Date.now() < until) {
      await sleep(200);
      ui = await readDoubaoVerificationState(run.tabId);
      rejection = getDoubaoVerificationSignal(run.payloads);
      streamFailed = hasDoubaoStreamError(run.payloads.at(-1));
    }
  }
  let waitedMs = 0;
  if (ui?.required) {
    waitedMs = await waitForDoubaoVerificationClear(run, phase, ui);
    rejection = getDoubaoVerificationSignal(run.payloads);
    streamFailed = hasDoubaoStreamError(run.payloads.at(-1));
  }
  if (rejection) {
    void collectorLog(run.task, "doubao.verification_request_rejected", {
      tabId: run.tabId, phase, payloadSignal: rejection
    }, "warn");
    if (!waitedMs) {
      await notifyUserAttention(
        run.tabId, "豆包请求需要验证", "请在豆包标签页检查验证状态，完成验证后重试该任务。"
      ).catch(() => {});
    }
    throw doubaoVerificationRetry("本次豆包请求被验证拦截，请确认已完成验证后重试");
  }
  if (streamFailed) {
    if (waitedMs) throw doubaoVerificationRetry("验证前的豆包回答已中断，请重试该任务");
    throw Object.assign(new Error("豆包回答流已中断，请重试"), { code: "DOUBAO_STREAM_ERROR" });
  }
  return waitedMs;
}

async function waitForCompletion(tabId, run) {
  let deadline = Date.now() + TASK_TIMEOUT_MS;
  let lastAnswer = "";
  let stableRounds = 0;
  let nextLogAt = 0;

  while (Date.now() < deadline) {
    const waitedMs = await checkDoubaoVerification(run, "waiting_for_answer");
    if (waitedMs) {
      deadline += waitedMs;
      lastAnswer = "";
      stableRounds = 0;
    }
    const state = await evaluate(tabId, `(() => {
      const visible = el => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
      };
      const generating = [...document.querySelectorAll("button,[role='button']")]
        .some(el => visible(el) && /停止生成|停止回答|stop\\s+generating|stop\\s+responding/i.test(el.textContent || ""));
      const copyButtons = [...document.querySelectorAll(
        "button[data-testid='message_action_copy']"
      )].filter(visible);
      const actionReady = copyButtons.length > 0;
      const selectors = [
        "div.md-box-root",
        "[data-copy-telemetry='right_click_copy'] [data-streaming='false']",
        "[data-testid='message_text_content']",
        "div[class*='markdown']",
        "article div[class*='markdown']",
        "div[class*='message-content']"
      ];
      let answer = "";
      for (const selector of selectors) {
        const nodes = [...document.querySelectorAll(selector)].filter(visible);
        if (nodes.length) {
          answer = (nodes[nodes.length - 1].innerText || "").trim();
          if (answer) break;
        }
      }
      if (!answer && actionReady) {
        let node = copyButtons[copyButtons.length - 1];
        for (let depth = 0; node && depth < 8; depth += 1, node = node.parentElement) {
          const text = (node.innerText || "").trim();
          if (text.length >= 20 && text.length <= 12000) {
            answer = text;
            break;
          }
        }
      }
      return { generating, actionReady, answer };
    })()`);

    if (state?.answer && state.answer === lastAnswer) stableRounds += 1;
    else stableRounds = 0;
    lastAnswer = state?.answer || lastAnswer;
    const networkAnswerLength = run.payloads.length
      ? parseNetworkPayloads(run.payloads).answer.length : 0;
    if (Date.now() >= nextLogAt) {
      nextLogAt = Date.now() + 10_000;
      void collectorLog(run.task, "completion.poll", {
        tabId, answerLength: lastAnswer.length, stableRounds,
        networkAnswerLength, responseFinished: run.responseFinished,
        streamEnded: run.streamEnded, generating: state?.generating,
        actionReady: state?.actionReady
      });
    }
    if (!state?.generating && isDoubaoCompletionReady({
      streamEnded: run.streamEnded,
      responseFinished: run.responseFinished,
      networkAnswerLength,
      domAnswerLength: lastAnswer.length,
      stableRounds
    })) {
      void collectorLog(run.task, "completion.accepted", {
        reason: networkAnswerLength >= 20 && run.streamEnded
          ? "network_stream_end" : "network_finished_dom_stable",
        answerLength: lastAnswer.length, networkAnswerLength, stableRounds
      });
      return;
    }
    await sleep(POLL_MS);
  }
  void collectorLog(run.task, "completion.timeout", {
    tabId, answerLength: lastAnswer.length, stableRounds,
    responseFinished: run.responseFinished, streamEnded: run.streamEnded,
    payloadCount: run.payloads.length
  }, "error");
  if (run.verificationClearedAfterSend) {
    throw doubaoVerificationRetry("验证后未收到完整回答，请检查豆包会话后重试");
  }
  throw new Error("等待豆包完整回答超时");
}

async function extractDomAnswer(tabId) {
  return evaluate(tabId, `(() => {
    const visible = el => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    };
    const selectors = [
      "[data-copy-telemetry='right_click_copy'] [data-streaming='false']",
      "[data-testid='message_text_content']",
      "div[class*='markdown']",
      "article div[class*='markdown']",
      "div[class*='message-content']"
    ];
    for (const selector of selectors) {
      const nodes = [...document.querySelectorAll(selector)].filter(visible);
      const text = (nodes[nodes.length - 1]?.innerText || "").trim();
      if (text) return text;
    }
    const copyButtons = [...document.querySelectorAll(
      "button[data-testid='message_action_copy']"
    )].filter(visible);
    let node = copyButtons[copyButtons.length - 1];
    for (let depth = 0; node && depth < 8; depth += 1, node = node.parentElement) {
      const text = (node.innerText || "").trim();
      if (text.length >= 20 && text.length <= 12000) return text;
    }
    return "";
  })()`);
}

async function waitForDoubaoNetworkPayload(run, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // loadingFinished 会先于 getResponseBody 完成；必须等 body 真正写入 payloads。
    if ((run.responseFinished || run.streamEnded) && run.payloads.length > 0) return;
    await sleep(200);
  }
}

async function extractDoubaoUiSearchText(tabId) {
  return evaluate(tabId, `(() => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    };
    const summaryPattern = /搜索\\s*\\d+\\s*个关键词[^\\n]{0,40}?参考\\s*\\d+\\s*篇资料/;
    const nodes = [...document.querySelectorAll("div,section,article,button,[role='button'],span")]
      .filter(el => visible(el) && summaryPattern.test((el.innerText || el.textContent || "").trim()));
    let node = nodes.sort((a, b) =>
      (a.innerText || a.textContent || "").length - (b.innerText || b.textContent || "").length
    )[0];
    if (!node) return "";
    let best = (node.innerText || node.textContent || "").trim();
    for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
      const text = (node.innerText || node.textContent || "").trim();
      if (text.length > 5000) break;
      if (summaryPattern.test(text)) best = text;
      if ((text.match(/[“"]/g) || []).length >= 2) break;
    }
    return best;
  })()`);
}

async function extractUiReferences(tabId, task) {
  const triggerScan = await evaluate(tabId, `(() => {
    const visible = el => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    };
    const candidates = [...document.querySelectorAll("button,[role='button'],span,div")]
      .filter(el => visible(el) && /参考\\s*\\d+\\s*篇资料/.test((el.textContent || "").trim()));
    const source = candidates[candidates.length - 1];
    const el = source?.closest(
      "button,[role='button'],.cursor-pointer,[class*='cursor-pointer']," +
      "[class*='search'],[class*='reference']"
    ) || source;
    const describe = node => {
      if (!node) return null;
      const r = node.getBoundingClientRect();
      return {
        tag: node.tagName?.toLowerCase() || "",
        id: node.id || "",
        className: String(node.className || "").slice(0, 300),
        role: node.getAttribute?.("role") || "",
        text: String(node.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 300),
        visible: visible(node),
        rect: { x: r.x, y: r.y, width: r.width, height: r.height }
      };
    };
    if (!el) return { candidateCount: candidates.length, candidates: [], target: null, point: null };
    const r = (source || el).getBoundingClientRect();
    return {
      candidateCount: candidates.length,
      candidates: candidates.slice(-10).map(describe),
      target: describe(el),
      point: { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    };
  })()`);
  void collectorLog(task, "doubao.reference_trigger_scan", {
    tabId,
    candidateCount: triggerScan?.candidateCount || 0,
    candidates: triggerScan?.candidates || [],
    target: triggerScan?.target || null
  }, triggerScan?.point ? "info" : "warn");
  if (triggerScan?.point) {
    await mouseClick(tabId, triggerScan.point.x, triggerScan.point.y);
    void collectorLog(task, "doubao.reference_trigger_clicked", {
      tabId,
      point: triggerScan.point,
      target: triggerScan.target
    });
  }
  const readReferenceSnapshot = () => evaluate(tabId, `(() => {
    const seen = new Set();
    const refs = [];
    const rejected = [];
    const visible = el => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    };
    const panels = [...document.querySelectorAll(
      "[role='dialog'],[role='complementary'],[class*='drawer'],[class*='popover']," +
      "[class*='reference'],[class*='source'],[class*='search-result']," +
      "[data-plugin-identifier*='search_query_result_block']"
    )].filter(visible).slice(-20).map(el => ({
      tag: el.tagName.toLowerCase(),
      className: String(el.className || "").slice(0, 300),
      role: el.getAttribute("role") || "",
      text: String(el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 500),
      linkCount: el.querySelectorAll("a[href],[data-url],[data-href],[data-link],[data-source-url]").length
    }));
    const normalizeUrl = value => {
      let raw = String(value || "").trim();
      if (!raw) return "";
      try { raw = new URL(raw, location.href).href; } catch { return ""; }
      try {
        const parsed = new URL(raw);
        if (!parsed.hostname.endsWith("doubao.com")) return parsed.href;
        for (const key of ["url", "target", "target_url", "redirect_url", "href"]) {
          let target = parsed.searchParams.get(key);
          if (!target) continue;
          for (let i = 0; i < 2; i += 1) {
            try { target = decodeURIComponent(target); } catch { break; }
          }
          try {
            const resolved = new URL(target, location.href);
            if (!resolved.hostname.endsWith("doubao.com")) return resolved.href;
          } catch {}
        }
        return /(?:link|redirect|search_result|reference|source)/i.test(parsed.pathname + parsed.search)
          ? parsed.href : "";
      } catch { return ""; }
    };
    const nodes = document.querySelectorAll(
      "[data-plugin-identifier*='search_query_result_block'] a[href]," +
      "a[data-thinking-box-tool-call='true'][href]," +
      "li a[href],article a[href],[role='listitem'] a[href]," +
      ".reference-card a[href],.source-card a[href],.result-card a[href]," +
      "[data-url],[data-href],[data-link],[data-source-url]"
    );
    for (const el of nodes) {
      const url = normalizeUrl(el.href || el.getAttribute("data-url") ||
        el.getAttribute("data-href") || el.getAttribute("data-link") ||
        el.getAttribute("data-source-url"));
      const title = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
      let reason = "";
      if (!url.startsWith("http")) reason = "not_http";
      else if (url.includes("doubao.com")) reason = "doubao_internal_url";
      else if (seen.has(url)) reason = "duplicate";
      else if (!title) reason = "empty_title";
      if (reason) {
        if (rejected.length < 50) rejected.push({
          url: url.slice(0, 500),
          title: title.slice(0, 180),
          reason,
          tag: el.tagName.toLowerCase(),
          className: String(el.className || "").slice(0, 200)
        });
        continue;
      }
      seen.add(url);
      refs.push({ url, title: title.slice(0, 120) });
      if (refs.length >= 30) break;
    }
    return { refs, rejected, panelCount: panels.length, panels, candidateCount: nodes.length };
  })()`);
  let snapshot = await readReferenceSnapshot();
  const waitStartedAt = Date.now();
  while (triggerScan?.point && snapshot.refs.length === 0 &&
      Date.now() - waitStartedAt < 5_000) {
    await sleep(250);
    snapshot = await readReferenceSnapshot();
  }
  void collectorLog(task, "doubao.reference_panel_snapshot", {
    tabId,
    clicked: Boolean(triggerScan?.point),
    waitElapsedMs: Date.now() - waitStartedAt,
    panelCount: snapshot?.panelCount || 0,
    panels: snapshot?.panels || [],
    linkCandidateCount: snapshot?.candidateCount || 0,
    acceptedCount: snapshot?.refs?.length || 0
  }, snapshot?.refs?.length ? "info" : "warn");
  void collectorLog(task, "doubao.reference_link_candidates", {
    tabId,
    accepted: snapshot?.refs || [],
    rejected: snapshot?.rejected || []
  }, snapshot?.refs?.length ? "info" : "warn");
  return snapshot?.refs || [];
}

function parseNetworkPayloads(payloads) {
  const fragments = [];
  const patchFragments = [];
  const references = [];
  const seen = new Set();
  for (const body of payloads) {
    for (const [event, data] of parseSse(body)) {
      const value = tryJson(data);
      if (!value) continue;
      if (event.toUpperCase() === "CHUNK_DELTA" && typeof value.text === "string") {
        fragments.push(value.text);
      }
      walkJson(value, (node) => {
        if (typeof node.text_block?.text === "string") {
          patchFragments.push(node.text_block.text);
        }
        const ref = nodeToReference(node);
        if (ref && !seen.has(ref.url)) {
          seen.add(ref.url);
          references.push(ref);
        }
      });
    }
  }
  return {
    answer: repairUtf8Mojibake(
      (fragments.length ? fragments : patchFragments).join("").trim()
    ),
    references: references.slice(0, 30).map((ref) => ({
      ...ref,
      title: safeReferenceTitle(ref.title, ref.url)
    })),
    queryDiagnostics: extractQueryDiagnostics(payloads)
  };
}

function parseYuanbaoPayloads(payloads) {
  const fragments = [];
  const references = [];
  const seen = new Set();
  for (const body of payloads) {
    for (const [, data] of parseSse(body)) {
      const value = tryJson(data);
      if (!value) continue;
      walkJson(value, (node) => {
        if (String(node.type || "").toLowerCase() === "text" &&
            typeof node.msg === "string") {
          fragments.push(node.msg);
        }
        const ref = nodeToReference(node);
        if (ref && !ref.url.includes("yuanbao.tencent.com") && !seen.has(ref.url)) {
          seen.add(ref.url);
          references.push({
            ...ref,
            title: safeReferenceTitle(ref.title, ref.url)
          });
        }
      });
    }
  }
  return {
    answer: normalizeYuanbaoContent(
      repairUtf8Mojibake(fragments.join("").trim())
    ),
    references: references.slice(0, 30),
    queryDiagnostics: extractQueryDiagnostics(payloads)
  };
}

function isUsableNetworkMarkdown(networkAnswer, domAnswer, domMarkdown = "") {
  const compactLength = (value) => String(value || "").replace(/\s+/g, "").length;
  const hasBlockMarkdown = (value) => /(?:^|\n)\s{0,3}(?:#{1,6}\s+\S|[-+*]\s+\S|\d+[.)]\s+\S|>\s+\S|```)/m.test(
    String(value || "")
  );
  const networkLength = compactLength(networkAnswer);
  const domLength = compactLength(domAnswer);
  if (networkLength < 20) return false;
  if (domLength === 0) return true;
  if (hasBlockMarkdown(domMarkdown) && !hasBlockMarkdown(networkAnswer)) return false;
  return networkLength >= domLength * 0.6;
}

function parseKimiPayloads(payloads) {
  const parsed = parseKimiResponsePayloads(payloads);
  return {
    answer: repairUtf8Mojibake(parsed.answer),
    references: parsed.references.map((reference) => ({
      ...reference,
      title: safeReferenceTitle(reference.title, reference.url)
    })),
    diagnostics: parsed.diagnostics,
    queryDiagnostics: extractQueryDiagnostics(payloads)
  };
}

function parseDeepSeekPayloads(payloads) {
  const answerFragments = [];
  const answerCandidates = [];
  const references = [];
  const seen = new Set();
  for (const body of payloads) {
    const values = parseSse(body).map(([, data]) => tryJson(data)).filter(Boolean);
    if (!values.length) values.push(...extractEmbeddedJsonValues(body));
    for (const value of values) {
      walkJson(value, (node) => {
        const delta = node.choices?.[0]?.delta?.content ?? node.delta?.content;
        if (typeof delta === "string" && delta) answerFragments.push(delta);
        for (const key of ["response", "answer", "message_markdown", "messageMarkdown"]) {
          if (typeof node[key] === "string" && node[key].trim().length >= 20) {
            answerCandidates.push(node[key].trim());
          }
        }
        const reference = nodeToReference(node);
        if (reference && !/deepseek\.com/i.test(reference.url) && !seen.has(reference.url)) {
          seen.add(reference.url);
          references.push(reference);
        }
      });
    }
  }
  const joined = answerFragments.join("").trim();
  const answer = joined || answerCandidates.sort(
    (left, right) => right.length - left.length
  )[0] || "";
  return {
    answer: repairUtf8Mojibake(answer),
    references: references.slice(0, 30).map((reference) => ({
      ...reference,
      title: safeReferenceTitle(reference.title, reference.url)
    })),
    queryDiagnostics: extractQueryDiagnostics(payloads)
  };
}

function parseWenxinPayloads(payloads) {
  const stream = parseWenxinStreamPayloads(payloads);
  const references = [];
  const seen = new Set();
  for (const body of payloads) {
    const values = parseSse(body).map(([, data]) => tryJson(data)).filter(Boolean);
    if (!values.length) values.push(...extractEmbeddedJsonValues(body));
    for (const value of values) {
      walkJson(value, (node) => {
        const reference = nodeToReference(node);
        if (reference && !seen.has(reference.url)) {
          seen.add(reference.url);
          references.push(reference);
        }
      });
    }
  }
  return {
    answer: repairUtf8Mojibake(stream.answer),
    reliableAnswer: stream.reliableAnswer,
    diagnostics: stream.diagnostics,
    queryDiagnostics: extractQueryDiagnostics(payloads),
    references: references.slice(0, 30).map((reference) => ({
      ...reference,
      title: safeReferenceTitle(reference.title, reference.url)
    }))
  };
}

function parseQianwenPayloads(payloads) {
  const answerCandidates = [];
  const references = [];
  const seen = new Set();
  let parsedValueCount = 0;
  let embeddedValueCount = 0;
  for (const body of payloads) {
    const values = parseSse(body).map(([, data]) => tryJson(data)).filter(Boolean);
    parsedValueCount += values.length;
    if (!values.length) {
      const embedded = extractEmbeddedJsonValues(body);
      embeddedValueCount += embedded.length;
      values.push(...embedded);
    }
    for (const value of values) {
      walkJsonWithPath(value, (node, path) => {
        const mimeType = String(node.mime_type || node.mimeType || "").toLowerCase();
        if (typeof node.content === "string" &&
            (/text|markdown|generated|answer/.test(mimeType) || node.content.length >= 20)) {
          const content = node.content
            .replace(/\[\[\(?(?:(?:source_group|video_note_list)_[^)\]]+)\)?]]/g, "")
            .trim();
          if (content.length >= 20) {
            const candidate = {
              content,
              mimeType,
              status: String(node.status || "").toLowerCase(),
              path: `${path}.content`
            };
            answerCandidates.push(candidate);
          }
        }
        const url = [
          node.url, node.raw_url, node.rawUrl, node.href
        ].find((value) => typeof value === "string" && /^https?:/i.test(value));
        if (url && !seen.has(url)) {
          const title = [
            node.title, node.name, node.summary, node.snippet
          ].find((value) => typeof value === "string" && value.trim());
          if (title) {
            seen.add(url);
            references.push({ url, title: title.trim().slice(0, 180) });
          }
        }
      });
    }
  }
  const selection = selectQianwenAnswerCandidate(answerCandidates);
  const selected = selection.candidate;
  const answer = selected?.content || "";
  return {
    answer: repairUtf8Mojibake(answer),
    references: references.slice(0, 50).map((reference) => ({
      ...reference,
      title: safeReferenceTitle(reference.title, reference.url)
    })),
    diagnostics: {
      payloadCount: payloads.length,
      payloadBodyLength: payloads.reduce((total, body) => total + String(body || "").length, 0),
      parsedValueCount,
      embeddedValueCount,
      answerCandidateCount: answerCandidates.length,
      safeAnswerCandidateCount: selection.safeCandidateCount,
      trustedAnswerCandidateCount: selection.trustedCandidateCount,
      rejectedContaminatedCandidateCount:
        selection.rejectedContaminatedCandidateCount,
      rejectedPreludeCandidateCount: selection.rejectedPreludeCandidateCount,
      completeCandidateCount: answerCandidates.filter((candidate) =>
        ["completed", "complete", "finished", "success", "done"].includes(
          candidate.status
        ) && !isQianwenAnswerContaminated(candidate.content) &&
          !isQianwenAnswerPrelude(candidate.content)
      ).length,
      selectedStatus: selected?.status || "",
      selectedMimeType: selected?.mimeType || "",
      selectedPath: selected?.path || "",
      selectedTrusted: selection.selectedTrusted,
      selectedAnswerLength: answer.length,
      candidateSummaries: answerCandidates.slice(0, 20).map((candidate) => ({
        path: candidate.path,
        length: candidate.content.length,
        mimeType: candidate.mimeType,
        status: candidate.status,
        contaminated: isQianwenAnswerContaminated(candidate.content),
        prelude: isQianwenAnswerPrelude(candidate.content)
      })),
      referenceCount: references.length
    },
    queryDiagnostics: extractQueryDiagnostics(payloads)
  };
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
        const value = tryJson(text.slice(start, index + 1));
        if (value) values.push(value);
        start = -1;
      }
    }
  }
  return values;
}

function parseSse(body) {
  return String(body || "").split(/\n\n+/).map((block) => {
    let event = "";
    let data = "";
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    return [event, data];
  }).filter(([event, data]) => event || data);
}

function hasSseEnd(body) {
  const text = String(body || "");
  if (/event:\s*SSE_REPLY_END/i.test(text)) return true;
  if (/(?:^|\n)data:\s*\[DONE\](?:\n|$)/i.test(text)) return true;
  for (const [event, data] of parseSse(text)) {
    if (event.toUpperCase() === "SSE_REPLY_END") return true;
    const value = tryJson(data);
    if (!value) continue;
    let completed = false;
    walkJson(value, (node) => {
      const reason = String(
        node.finish_reason || node.finishReason || node.stopReason || ""
      ).toLowerCase();
      if (reason === "stop" || node.end_type === 3 || node.done === true ||
          node.is_finish === true || node.isFinish === true) {
        completed = true;
      }
    });
    if (completed) return true;
  }
  return false;
}

function hasKimiResponseEnd(body) {
  const text = String(body || "");
  if (/MESSAGE_STATUS_COMPLETED/i.test(text)) return true;
  for (const value of extractEmbeddedJsonValues(text)) {
    let completed = false;
    walkJson(value, (node) => {
      const status = String(node.status || node.message?.status || "").toUpperCase();
      if (status === "MESSAGE_STATUS_COMPLETED" ||
          node.completed === true || node.done === true ||
          node.is_done === true || node.is_finish === true) {
        completed = true;
      }
    });
    if (completed) return true;
  }
  return false;
}

function hasDeepSeekResponseEnd(body) {
  const text = String(body || "");
  if (/(?:^|\n)event:\s*close\s*(?:\n|$)/i.test(text)) return true;
  for (const [event, data] of parseSse(text)) {
    if (event.toLowerCase() === "close") return true;
    const value = tryJson(data);
    if (!value) continue;
    if (String(value.p || "").toLowerCase() === "response/status" &&
        String(value.v || "").toUpperCase() === "FINISHED") {
      return true;
    }
    let completed = false;
    walkJson(value, (node) => {
      const status = String(
        node.status || node.quasi_status || node.quasiStatus || ""
      ).toUpperCase();
      if (status === "FINISHED" || status === "COMPLETED") completed = true;
      if (Array.isArray(node.v)) {
        completed = completed || node.v.some((patch) =>
          String(patch?.p || "").toLowerCase() === "quasi_status" &&
          String(patch?.v || "").toUpperCase() === "FINISHED"
        );
      }
    });
    if (completed) return true;
  }
  return hasSseEnd(text);
}

function hasWenxinResponseEnd(body) {
  return hasWenxinStreamEnd(body);
}

function hasQianwenResponseEnd(body) {
  const text = String(body || "");
  for (const [event, data] of parseSse(text)) {
    if (event.toLowerCase() === "complete") return true;
    const value = tryJson(data);
    if (!value) continue;
    let completed = false;
    walkJson(value, (node) => {
      const status = String(node.status || "").toLowerCase();
      const type = String(node.meta_data?.type || node.metaData?.type || "").toLowerCase();
      if (["completed", "complete", "finished", "success", "done"].includes(status) ||
          (type === "generated" && ["finished", "success", "done"].includes(status)) ||
          node.done === true || node.is_finish === true || node.isFinish === true) {
        completed = true;
      }
    });
    if (completed) return true;
  }
  return hasSseEnd(text);
}

function tryJson(value) {
  if (!value || value === "[DONE]") return null;
  try { return JSON.parse(value); } catch { return null; }
}

function walkJson(value, visit, depth = 0) {
  if (depth > 12 || value == null) return;
  if (Array.isArray(value)) {
    value.forEach((item) => walkJson(item, visit, depth + 1));
  } else if (typeof value === "object") {
    visit(value);
    Object.values(value).forEach((item) => walkJson(item, visit, depth + 1));
  }
}

function walkJsonWithPath(value, visit, depth = 0, path = "") {
  if (depth > 12 || value == null) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkJsonWithPath(item, visit, depth + 1,
      path ? `${path}.${index}` : String(index)));
  } else if (typeof value === "object") {
    visit(value, path);
    Object.entries(value).forEach(([key, item]) => walkJsonWithPath(item, visit,
      depth + 1, path ? `${path}.${key}` : key));
  }
}

function nodeToReference(node) {
  const urlKeys = ["url", "href", "source_url", "sourceUrl", "link", "website", "source"];
  const titleKeys = ["title", "quote", "name", "summary", "snippet", "description", "desc"];
  const url = urlKeys.map((key) => node[key]).find(
    (value) => typeof value === "string" &&
      value.startsWith("http") && !value.includes("doubao.com")
  );
  if (!url) return null;
  const title = titleKeys.map((key) => node[key]).find(
    (value) => typeof value === "string" && value.trim()
  );
  if (!title) return null;
  return { url, title: title.replace(/\s+/g, " ").trim().slice(0, 120) };
}

function requestBodyContainsQuestion(postData, question) {
  const expected = compact(question);
  if (!expected) return false;
  const candidates = [String(postData || "")];
  try {
    candidates.push(decodeURIComponent(candidates[0]));
  } catch {}
  candidates.push(candidates[0].replace(/\\u([0-9a-f]{4})/gi, (_, hex) =>
    String.fromCharCode(Number.parseInt(hex, 16))
  ));
  for (const value of candidates) {
    if (compact(value).includes(expected)) return true;
    const jsonStart = value.indexOf("{");
    if (jsonStart < 0) continue;
    try {
      const parsed = JSON.parse(value.slice(jsonStart));
      let matched = false;
      walkJson(parsed, (node) => {
        if (matched) return;
        for (const item of Object.values(node)) {
          if (typeof item === "string" && compact(item).includes(expected)) {
            matched = true;
            break;
          }
        }
      });
      if (matched) return true;
    } catch {}
  }
  return false;
}

function parseRetryAfterMs(headers) {
  if (!headers || typeof headers !== "object") return 0;
  const entry = Object.entries(headers).find(([name]) =>
    String(name).toLowerCase() === "retry-after"
  );
  const value = String(entry?.[1] || "").trim();
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

function isPlatformCompletionUrl(platform, url) {
  const low = String(url || "").toLowerCase();
  if (platform === "yuanbao") {
    return low.includes("yuanbao.tencent.com") && low.includes("/api/chat/");
  }
  if (platform === "kimi") {
    return (low.includes("kimi.com") || low.includes("moonshot.cn")) && (
      low.includes("/api/chat") ||
      low.includes("chatservice/chat") ||
      low.includes("/completion") ||
      low.includes("/reply")
    );
  }
  if (platform === "deepseek") {
    return low.includes("chat.deepseek.com/api/v0/chat/completion");
  }
  if (platform === "wenxin") {
    const yiyanHost = low.includes("chat.baidu.com") || low.includes("yiyan.baidu.com");
    return yiyanHost && (
      low.includes("/aichat/api/conversation") ||
      low.includes("/eb/chat/conversation/") ||
      low.includes("/eb/stream") ||
      low.includes("/chat/completion")
    );
  }
  if (platform === "qianwen") {
    return low.includes("qianwen.com") &&
      low.includes("/api/v2/chat") &&
      !low.includes("/api/v2/chat/history");
  }
  return low.includes("doubao.com") && low.includes(COMPLETION_PATH) &&
    !low.includes("mssdk.bytedance.com") && !low.includes("bytedapm.com");
}

function isYuanbaoHintUrl(url) {
  const low = String(url || "").toLowerCase();
  return low.includes("yuanbao.tencent.com/api/user/agent/conversation/hintv2");
}

function isSubmissionDiagnosticPlatform(platform) {
  return platform === "yuanbao" || platform === "kimi" || platform === "deepseek";
}

function isPlatformSiteUrl(platform, value) {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    if (platform === "yuanbao") {
      return hostname === "yuanbao.tencent.com" ||
        hostname.endsWith(".yuanbao.tencent.com");
    }
    if (platform === "kimi") {
      return hostname === "kimi.com" || hostname.endsWith(".kimi.com") ||
        hostname === "moonshot.cn" || hostname.endsWith(".moonshot.cn");
    }
    if (platform === "deepseek") {
      return hostname === "deepseek.com" || hostname.endsWith(".deepseek.com");
    }
    return false;
  } catch {
    return false;
  }
}

async function finishFailed(task, error) {
  const verificationRetry = task.platform === "doubao" && error?.code === "WAITING_LOGIN";
  if (!verificationRetry) console.error("[collector] task failed", error);
  void collectorLog(task, verificationRetry ? "task.verification_retry_required" : "task.failed", {
    error: error instanceof Error ? error.message : String(error),
    errorName: error instanceof Error ? error.name : null,
    errorCode: error?.code || null,
    errorStack: error instanceof Error ? error.stack : null,
    tabId: task.tabId || null
  }, verificationRetry ? "warn" : "error");
  const currentReceipt = task.submissionReceipt;
  if (currentReceipt?.attemptId && currentReceipt.status !== "completed") {
    const resultRun = parallelResultRuns.get(currentReceipt.attemptId);
    if (resultRun) {
      parallelResultRuns.delete(currentReceipt.attemptId);
      void collectorLog(task, "result_queue.failed", {
        attemptId: currentReceipt.attemptId,
        elapsedMs: Date.now() - resultRun.startedAt,
        error: error instanceof Error ? error.message : String(error),
        activeResultCount: parallelResultRuns.size
      }, "error");
    }
    const reconciledStatuses = new Set([
      "submission_not_submitted",
      "submission_unknown",
      "submitted_result_failed"
    ]);
    await updateSubmissionReceipt(
      task,
      null,
      reconciledStatuses.has(currentReceipt.status)
        ? currentReceipt.status
        : "result_processing_failed",
      {
        failure: error instanceof Error ? error.message : String(error),
        errorCode: error?.code || null,
        failedAt: new Date().toISOString()
      }
    ).catch((receiptError) => {
      logSubmissionReceiptError(task, "task_failed", receiptError);
    });
  }
  if (error?.code === "WAITING_LOGIN") {
    const waitingState = {
      status: "waiting_login",
      message: error.waitingMessage || "待登录：完成平台登录后继续",
      task: publicTask(task),
      error: error.message,
      result: null
    };
    await chrome.storage.local.set({ collectorState: waitingState });
    await upsertHistory(waitingState);
    return;
  }
  let pageUrl = task.pageUrl || "";
  if (task.tabId) {
    try {
      const tab = await chrome.tabs.get(task.tabId);
      pageUrl = tab.url || pageUrl;
    } catch {}
  }
  const result = {
    task_id: task.id,
    platform: task.platform,
    question: task.question,
    status: "failed",
    result: null,
    errorMessage: error instanceof Error ? error.message : String(error),
    diagnostics: {
      extension_version: chrome.runtime.getManifest().version,
      error_code: error?.code || null,
      tab_id: task.tabId || null,
      page_url: pageUrl,
      submission_attempt_id: task.submissionReceipt?.attemptId || null,
      remote_conversation_id: task.submissionReceipt?.conversationId || null,
      submission_receipt_status: task.submissionReceipt?.status || null,
      submission_reconciliation: task.submissionReceipt?.reconciliation || null
    },
    finished_at: new Date().toISOString()
  };
  const failedState = {
    status: "failed",
    message: "采集失败",
    task: publicTask(task),
    error: result.errorMessage,
    result
  };
  await chrome.storage.local.set({ collectorState: failedState });
  await upsertHistory(failedState);
}

async function setState(status, message, task, details = {}) {
  void collectorLog(task, "task.state", { status, message });
  const state = {
    status,
    message,
    task: publicTask(task),
    result: null,
    error: null,
    ...details
  };
  await chrome.storage.local.set({ collectorState: state });
  await upsertHistory(state);
}

function upsertHistory(state) {
  if (state?.status === "success") {
    void collectorLog(state.task, "task.succeeded", {
      answerLength: state.result?.result?.message?.length || 0,
      referenceCount: state.result?.result?.references?.length || 0,
      diagnostics: state.result?.diagnostics || null
    });
  }
  historyWriteQueue = historyWriteQueue
    .catch(() => {})
    .then(() => upsertHistoryLocked(state));
  return historyWriteQueue;
}

async function upsertHistoryLocked(state) {
  const taskId = state.task?.id || state.result?.task_id;
  if (!taskId) return;
  const { collectorHistory = [] } = await chrome.storage.local.get("collectorHistory");
  const parentId = state.task?.parentId || taskId;
  const matchingEntries = collectorHistory.filter((item) =>
    item.id === parentId || item.task?.id === parentId || item.task?.parentId === parentId
  );
  const previous = matchingEntries[0];
  const now = new Date().toISOString();
  const platform = state.task?.platform || state.result?.platform || "unknown";
  const legacyChildren = Object.fromEntries(matchingEntries
    .filter((item) => !item.children)
    .map((item) => [item.task?.platform || item.result?.platform || "unknown", item]));
  const children = {
    ...legacyChildren,
    ...(previous?.children || {}),
    [platform]: {
      ...state,
      task: publicTask(state.task || {}),
      updatedAt: now
    }
  };
  const previousPlatforms = mergePlatformNames(previous?.platforms);
  const taskGroupPlatforms = mergePlatformNames(state.task?.groupPlatforms);
  const childPlatforms = Object.keys(children);
  const expectedPlatforms = resolveHistoryPlatforms({
    previousPlatforms,
    taskGroupPlatforms,
    childPlatforms,
    currentPlatform: platform
  });
  void collectorLog(state.task, "history.platforms_resolved", {
    previousPlatforms,
    taskGroupPlatforms,
    childPlatforms,
    nextPlatforms: expectedPlatforms,
    preventedShrink: previousPlatforms.some((name) =>
      !taskGroupPlatforms.includes(name)
    )
  });
  const childStates = expectedPlatforms.map((name) => children[name]?.status || "idle");
  const status = resolveGroupedTaskStatus(childStates);
  const completedCount = childStates.filter((value) =>
    value === "success" || value === "failed"
  ).length;
  const entry = {
    id: parentId,
    question: state.task?.question || previous?.question || "",
    platforms: expectedPlatforms,
    status,
    message: `${completedCount}/${expectedPlatforms.length} 个平台已完成`,
    children,
    createdAt: previous?.createdAt || now,
    updatedAt: now
  };
  const next = retainTaskHistory([
    entry,
    ...collectorHistory.filter((item) =>
      item.id !== parentId && item.task?.id !== parentId && item.task?.parentId !== parentId
    )
  ]);
  await chrome.storage.local.set({ collectorHistory: next });
}

function publicTask(task = {}) {
  return {
    id: task.id,
    parentId: task.parentId,
    groupPlatforms: task.groupPlatforms,
    platform: task.platform,
    question: task.question,
    batchId: task.batchId || null,
    batchIndex: Number(task.batchIndex || 0) || null,
    batchSize: Number(task.batchSize || 0) || null,
    tabId: task.tabId || null,
    pageUrl: task.pageUrl || "",
    submissionAttemptId: task.submissionAttemptId || null,
    remoteConversationId: task.remoteConversationId || null,
    submissionMode: task.submissionMode || null
  };
}

async function withSubmissionQueue(task, work) {
  await setState("queued", "排队中，等待串行提交…", task);
  return withSerialBrowserOperation(task, "submission", async () => {
    let safeRetryCount = 0;
    while (true) {
      try {
        const value = await work();
        await confirmSubmissionReceipt(task).catch((error) => {
          logSubmissionReceiptError(task, "confirm", error);
        });
        return value;
      } catch (error) {
        if (error?.code === "DOUBAO_VERIFICATION_PENDING" ||
            (task.platform === "doubao" && error?.code === "WAITING_LOGIN")) throw error;
        const receipt = await reconcileSubmissionReceipt(
          task,
          error,
          "serial_submission"
        ).catch((receiptError) => {
          logSubmissionReceiptError(task, "serial_reconcile", receiptError);
          return null;
        });
        if (receipt?.reconciliation === "not_submitted" && safeRetryCount < 1) {
          safeRetryCount += 1;
          await updateSubmissionReceipt(task, activeRuns.get(task.tabId), "retrying", {
            autoResubmitPerformed: true,
            retryStartedAt: new Date().toISOString()
          }).catch((receiptError) => {
            logSubmissionReceiptError(task, "safe_retry", receiptError);
          });
          void collectorLog(task, "submission.safe_retry_started", {
            previousAttemptId: receipt.attemptId,
            safeRetryCount,
            reason: "exact_draft_remained_without_request_history_or_conversation_id"
          }, "warn");
          continue;
        }
        throw error;
      }
    }
  });
}

async function withBrowserInteraction(work) {
  return withSerialBrowserOperation(null, "result_extraction", work);
}

async function withSerialBrowserOperation(task, purpose, work) {
  const requestedAt = Date.now();
  serialBrowserWaiting += 1;
  if (task) {
    void collectorLog(task, "submission_queue.waiting", {
      purpose,
      waitingCount: serialBrowserWaiting
    });
  }
  const previous = serialBrowserQueue;
  let release;
  serialBrowserQueue = new Promise((resolve) => {
    release = resolve;
  });
  await previous.catch(() => {});
  serialBrowserWaiting = Math.max(0, serialBrowserWaiting - 1);
  const acquiredAt = Date.now();
  if (task) {
    void collectorLog(task, "submission_queue.acquired", {
      purpose,
      waitedMs: acquiredAt - requestedAt,
      remainingWaiters: serialBrowserWaiting
    });
  }
  try {
    return await work();
  } finally {
    if (task) {
      void collectorLog(task, "submission_queue.released", {
        purpose,
        heldMs: Date.now() - acquiredAt,
        remainingWaiters: serialBrowserWaiting
      });
    }
    release();
  }
}

function sanitizeLogUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return String(value || "").slice(0, 300);
  }
}

function collectorLog(task, event, details = {}, level = "info") {
  const manifest = chrome.runtime.getManifest();
  const entry = {
    time: new Date().toISOString(),
    extensionVersion: manifest.version,
    extensionId: chrome.runtime.id,
    taskId: task?.id || null,
    parentId: task?.parentId || task?.id || null,
    platform: task?.platform || null,
    event,
    details
  };
  const logger = level === "error"
    ? console.error
    : (level === "warn" ? console.warn : console.info);
  logger("[collector]", entry);
  pendingDebugLogs.push(entry);
  if (pendingDebugLogs.length >= DEBUG_LOG_BATCH_SIZE) {
    void flushDebugLogs();
  } else {
    scheduleDebugLogFlush();
  }
  return Promise.resolve(entry);
}

function scheduleDebugLogFlush() {
  if (debugLogFlushTimer !== null) return;
  debugLogFlushTimer = setTimeout(() => {
    debugLogFlushTimer = null;
    void flushDebugLogs();
  }, DEBUG_LOG_FLUSH_DELAY_MS);
}

function flushDebugLogs() {
  if (debugLogFlushTimer !== null) {
    clearTimeout(debugLogFlushTimer);
    debugLogFlushTimer = null;
  }
  if (!pendingDebugLogs.length) return debugLogWriteQueue;
  const batch = pendingDebugLogs.splice(0, pendingDebugLogs.length);
  debugLogWriteQueue = debugLogWriteQueue
    .catch(() => {})
    .then(async () => {
      const stored = await chrome.storage.local.get(DEBUG_LOG_KEY);
      const logs = Array.isArray(stored[DEBUG_LOG_KEY])
        ? stored[DEBUG_LOG_KEY]
        : [];
      await chrome.storage.local.set({
        [DEBUG_LOG_KEY]: [...logs, ...batch].slice(-MAX_DEBUG_LOGS)
      });
    });
  if (pendingDebugLogs.length) scheduleDebugLogFlush();
  return debugLogWriteQueue;
}

function clearDebugLogs() {
  if (debugLogFlushTimer !== null) {
    clearTimeout(debugLogFlushTimer);
    debugLogFlushTimer = null;
  }
  pendingDebugLogs = [];
  debugLogWriteQueue = debugLogWriteQueue
    .catch(() => {})
    .then(() => chrome.storage.local.set({ [DEBUG_LOG_KEY]: [] }));
  return debugLogWriteQueue;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function compact(value) {
  return String(value || "").replace(/\s+/g, "");
}

function isPlatformErrorAnswer(value) {
  const text = String(value || "").trim();
  return /^(service exception|system exception|system is currently busy|capacity is busy|服务器?异常|服务异常|系统异常|请求异常|出错了)/i
    .test(text) ||
    /please (?:refresh and )?try again(?: later)?|capacity is busy/i.test(text);
}

function withTimeout(promise, timeoutMs, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(message)), timeoutMs);
    })
  ]);
}

function decodeBase64Bytes(value) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

function decodeBase64(value) {
  return new TextDecoder().decode(decodeBase64Bytes(value));
}

function looksMojibake(value, minimumSuspicious = 3) {
  const text = String(value || "");
  if (!text) return false;
  const suspicious = (text.match(/[ÃÂâæçéåäðïœžŸ™š]/g) || []).length;
  return suspicious >= minimumSuspicious;
}

function repairUtf8Mojibake(value, minimumSuspicious = 3) {
  let current = String(value || "");
  for (let round = 0; round < 3; round += 1) {
    const next = repairUtf8MojibakeOnce(current, minimumSuspicious);
    if (next === current) break;
    current = next;
  }
  return current;
}

function repairQueryDiagnostics(diagnostics) {
  if (!diagnostics) return diagnostics;
  return {
    ...diagnostics,
    query_candidates: (diagnostics.query_candidates || []).map((candidate) => ({
      ...candidate,
      value: repairUtf8Mojibake(candidate.value, 1)
    })),
    search_queries: (diagnostics.search_queries || [])
      .map((query) => repairUtf8Mojibake(query, 1))
  };
}

function repairUtf8MojibakeOnce(value, minimumSuspicious = 3) {
  const text = String(value || "");
  if (!looksMojibake(text, minimumSuspicious)) return text;
  const cp1252 = new Map([
    [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84],
    [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88],
    [0x2030, 0x89], [0x0160, 0x8a], [0x2039, 0x8b], [0x0152, 0x8c],
    [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92], [0x201c, 0x93],
    [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
    [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b],
    [0x0153, 0x9c], [0x017e, 0x9e], [0x0178, 0x9f]
  ]);
  const chunks = [];
  let current = "";
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code <= 0xff || cp1252.has(code)) {
      current += char;
    } else {
      if (current) chunks.push({ convertible: true, text: current });
      chunks.push({ convertible: false, text: char });
      current = "";
    }
  }
  if (current) chunks.push({ convertible: true, text: current });
  return chunks.map((chunk) => {
    if (!chunk.convertible || !looksMojibake(chunk.text, minimumSuspicious)) return chunk.text;
    const bytes = [];
    for (const char of chunk.text) {
      const code = char.codePointAt(0);
      bytes.push(code <= 0xff ? code : cp1252.get(code));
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
    try {
      const repaired = new TextDecoder("utf-8", { fatal: true })
        .decode(Uint8Array.from(bytes));
      return /[\u3400-\u9fff]/.test(repaired) ? repaired : chunk.text;
    } catch {
      return chunk.text;
    }
  }).join("");
}

function safeReferenceTitle(title, url) {
  const repaired = repairUtf8Mojibake(title);
  if (repaired && !looksMojibake(repaired)) return repaired;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "查看来源";
  }
}
