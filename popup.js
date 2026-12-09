import { researchStats, platformAnswer, safeSourceUrl, collectionMarkdown, parseQuestionLines } from "./workspace-ui.mjs";
import { renderSafeMarkdown } from "./markdown-renderer.mjs";
import { normalizeYuanbaoContent } from "./yuanbao-content.mjs";
import { getHistoryPage } from "./history-list.mjs";
import {
  historyChildStatus,
  resolveGroupedTaskStatus,
  retryableHistoryPlatforms
} from "./history-platforms.mjs";
import { buildHistoryRetryTask } from "./history-retry.mjs";

const $ = (id) => document.getElementById(id);
let history = [];
let historyPage = 1;
let appliedHistoryFilters = { query: "", status: "", platform: "" };

function currentHistoryPage() {
  return getHistoryPage(history, {
    ...appliedHistoryFilters,
    page: historyPage,
    pageSize: $("historyPageSize").value
  });
}
let selectedId = null;
let selectedPlatform = null;
let detailMode = "compare";
let comparePlatforms = [];
let currentSection = "workspace";
let toastTimer = null;
const batchRetryingTaskIds = new Set();
const historyRetryErrors = new Map();
const selectedHistoryIds = new Set();
let batchRetryingSelected = false;
const CREATE_DRAFT_KEY = "collectorCreateDraft";
const POPUP_VIEW_KEY = "collectorPopupView";
const PLATFORM_SAFETY_KEY = "collectorPlatformSafety";
const COLLECTOR_SETTINGS_KEY = "collectorSettings";
let platformSafety = {};
let collectorSettings = {
  backgroundSubmissionEnabled: true,
  deepseekDailyLimit: 40
};

const statusLabel = {
  queued: "排队中",
  running: "采集中",
  waiting_login: "待登录 / 验证",
  success: "已完成",
  failed: "失败",
  idle: "未启动"
};
const platformLabel = {
  doubao: "豆包",
  yuanbao: "元宝",
  kimi: "Kimi",
  deepseek: "DeepSeek",
  wenxin: "文心一言",
  qianwen: "千问"
};

function entryPlatforms(entry) {
  const present = new Set([
    ...(Array.isArray(entry?.platforms) ? entry.platforms : []),
    ...Object.keys(entry?.children || {})
  ].map((value) => {
    const platform = String(value || "").toLowerCase();
    return platform === "qwen" ? "qianwen" : platform;
  }).filter(Boolean));
  return Object.keys(platformLabel).filter((platform) => present.has(platform));
}

function groupedTaskStatus(platforms, children) {
  return resolveGroupedTaskStatus(platforms.map((platform) =>
    historyChildStatus({ children }, platform)));
}

function renderSubmissionMode() {
  const backgroundEnabled = Boolean(
    collectorSettings.backgroundSubmissionEnabled
  );
  $("backgroundSubmissionToggle").checked = backgroundEnabled;
  $("submissionModeSummary").textContent = backgroundEnabled
    ? "当前使用后台采集，不主动聚焦窗口"
    : "当前使用前台采集，发送时短暂聚焦";
  $("deepseekDailyLimitInput").value = String(collectorSettings.deepseekDailyLimit || 40);
}

async function saveDeepSeekDailyLimit(event) {
  const input = event.target;
  const value = Math.min(10000, Math.max(1, Math.floor(Number(input.value) || 40)));
  collectorSettings = { ...collectorSettings, deepseekDailyLimit: value };
  renderSubmissionMode();
  await chrome.storage.local.set({ [COLLECTOR_SETTINGS_KEY]: collectorSettings });
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function repairUtf8Mojibake(value) {
  let current = String(value || "");
  for (let round = 0; round < 3; round += 1) {
    const next = repairUtf8MojibakeOnce(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

function repairUtf8MojibakeOnce(value) {
  const text = String(value || "");
  const suspicious = (text.match(/[ÃÂâæçéåäðïœžŸ™š]/g) || []).length;
  if (suspicious < 3) return text;
  const cp1252 = new Map([
    [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84],
    [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88],
    [0x2030, 0x89], [0x0160, 0x8a], [0x2039, 0x8b], [0x0152, 0x8c],
    [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92], [0x201c, 0x93],
    [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
    [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b],
    [0x0153, 0x9c], [0x017e, 0x9e], [0x0178, 0x9f]
  ]);
  const looksBad = (part) => {
    const count = (part.match(/[ÃÂâæçéåäðïœžŸ™š]/g) || []).length;
    return count >= 3;
  };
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
    if (!chunk.convertible || !looksBad(chunk.text)) return chunk.text;
    const bytes = [...chunk.text].map((char) => {
      const code = char.codePointAt(0);
      return code <= 0xff ? code : cp1252.get(code);
    });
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
      const repaired = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
      return /[\u3400-\u9fff]/.test(repaired) ? repaired : chunk.text;
    } catch {
      return chunk.text;
    }
  }).join("");
}

function safeReferenceTitle(title, url) {
  const repaired = repairUtf8Mojibake(title);
  const suspicious = (repaired.match(/[ÃÂâæçéåäðïœžŸ™š]/g) || []).length;
  if (repaired && suspicious < 3) return repaired;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "查看来源";
  }
}

function normalizeChild(child) {
  const cloned = structuredClone(child || {});
  if (cloned.result?.result?.message) {
    cloned.result.result.message = repairUtf8Mojibake(cloned.result.result.message);
  }
  if (cloned.result?.result?.messageMarkdown) {
    cloned.result.result.messageMarkdown =
      repairUtf8Mojibake(cloned.result.result.messageMarkdown);
  }
  if (Array.isArray(cloned.result?.result?.references)) {
    cloned.result.result.references = cloned.result.result.references.map((ref) => ({
      ...ref,
      title: safeReferenceTitle(ref.title, ref.url)
    }));
  }
  const answer = cloned.result?.result?.message || "";
  if (cloned.status === "success" &&
      (/^(service exception|system exception|system is currently busy|capacity is busy|服务器?异常|服务异常|系统异常|请求异常|出错了)/i.test(answer) ||
       /please (?:refresh and )?try again(?: later)?|capacity is busy/i.test(answer))) {
    cloned.status = "failed";
    cloned.error = `平台返回异常：${answer}`;
    cloned.message = "采集失败";
    if (cloned.result) {
      cloned.result.status = "failed";
      cloned.result.errorMessage = cloned.error;
    }
  }
  return cloned;
}

function normalizeEntry(entry) {
  if (entry?.children) {
    const cloned = structuredClone(entry);
    cloned.children = Object.fromEntries(
      Object.entries(cloned.children).map(([platform, child]) => [
        platform,
        normalizeChild(child)
      ])
    );
    cloned.platforms = entryPlatforms(cloned);
    cloned.status = groupedTaskStatus(cloned.platforms, cloned.children);
    return cloned;
  }
  const child = normalizeChild(entry);
  const platform = child.task?.platform || child.result?.platform || "doubao";
  const id = child.task?.parentId || child.task?.id || child.result?.parent_task_id ||
    child.result?.task_id;
  return {
    id,
    question: child.task?.question || child.result?.question || "",
    platforms: [platform],
    status: child.status || "idle",
    message: child.message || "",
    children: { [platform]: child },
    createdAt: child.createdAt,
    updatedAt: child.updatedAt
  };
}

function mergeGroupedHistory(entries) {
  const grouped = new Map();
  for (const raw of entries) {
    const entry = normalizeEntry(raw);
    const previous = grouped.get(entry.id);
    if (!previous) {
      grouped.set(entry.id, entry);
      continue;
    }
    const children = { ...previous.children, ...entry.children };
    const platforms = entryPlatforms({
      platforms: [...entryPlatforms(previous), ...entryPlatforms(entry)],
      children
    });
    grouped.set(entry.id, {
      ...previous,
      ...entry,
      question: entry.question || previous.question,
      platforms,
      children,
      status: groupedTaskStatus(platforms, children),
      createdAt: previous.createdAt || entry.createdAt,
      updatedAt: entry.updatedAt || previous.updatedAt
    });
  }
  return [...grouped.values()].sort((a, b) =>
    String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
  );
}

function formatTime(value) {
  if (!value) return "--";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(value));
}

function excelSafeText(value) {
  return String(value ?? "").slice(0, 32760);
}

function sanitizeFilename(value) {
  return String(value || "未命名任务")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60) || "未命名任务";
}

function buildExcelWorkbook(input) {
  if (typeof XLSX === "undefined") {
    throw new Error("Excel 组件未加载，请重新加载插件");
  }
  const items = Array.isArray(input) ? input : [input];
  const answerRows = items.flatMap((item) => {
    const platforms = entryPlatforms(item);
    return platforms.map((platform) => {
      const child = item.children?.[platform] || {};
      const result = child.result?.result || {};
      const references = Array.isArray(result.references) ? result.references : [];
      const searchQueries = Array.isArray(result.searchQueries)
        ? result.searchQueries.filter((query) => String(query || "").trim())
        : [];
      return {
        问题: excelSafeText(item.question),
        平台: platformLabel[platform] || platform.toUpperCase(),
        状态: statusLabel[historyChildStatus(item, platform)] || child.status,
        检索分词: excelSafeText(searchQueries.join("\n")),
        回答: excelSafeText(result.messageMarkdown || result.message),
        引用: excelSafeText(references.map((reference, index) => {
          const title = safeReferenceTitle(reference.title, reference.url);
          return `${index + 1}. ${title}\n${reference.url || ""}`;
        }).join("\n\n")),
        错误信息: excelSafeText(child.error || child.result?.errorMessage),
        完成时间: child.result?.finished_at || child.updatedAt || ""
      };
    });
  });

  const workbook = XLSX.utils.book_new();
  const answerSheet = XLSX.utils.json_to_sheet(answerRows);
  answerSheet["!cols"] = [
    { wch: 38 }, { wch: 12 }, { wch: 12 }, { wch: 36 }, { wch: 100 },
    { wch: 72 }, { wch: 42 }, { wch: 24 }
  ];
  answerSheet["!autofilter"] = { ref: answerSheet["!ref"] };

  XLSX.utils.book_append_sheet(workbook, answerSheet, "平台回答汇总");
  return workbook;
}

async function exportTaskExcel(input) {
  const items = Array.isArray(input) ? input : [input];
  const workbook = buildExcelWorkbook(items);
  const bytes = XLSX.write(workbook, { bookType: "xlsx", type: "array" });
  const blob = new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  });
  const url = URL.createObjectURL(blob);
  try {
    await chrome.downloads.download({
      url,
      filename: items.length === 1
        ? `采集结果-${sanitizeFilename(items[0].question)}.xlsx`
        : `采集结果-已选${items.length}条-${Date.now()}.xlsx`,
      saveAs: true
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

async function exportTaskLogs(item) {
  const response = await chrome.runtime.sendMessage({
    type: "GET_LOGS",
    parentId: item.id
  });
  if (!response?.ok) {
    throw new Error(response?.error || "读取诊断日志失败");
  }
  const payload = {
    exportedAt: new Date().toISOString(),
    extension: response.extension || null,
    task: {
      id: item.id,
      question: item.question,
      platforms: entryPlatforms(item),
      status: item.status,
      children: Object.fromEntries(entryPlatforms(item).map((platform) => [platform, {
        status: historyChildStatus(item, platform),
        taskId: item.children?.[platform]?.task?.id || null,
        message: item.children?.[platform]?.message || ""
      }])),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt
    },
    submissionReceipts: response.receipts || [],
    logs: response.logs || []
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json;charset=utf-8"
  });
  const url = URL.createObjectURL(blob);
  try {
    await chrome.downloads.download({
      url,
      filename: `采集日志-${sanitizeFilename(item.question)}-${Date.now()}.json`,
      saveAs: true
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

function isWaitingForVerification(child) {
  return child?.verificationPending || String(child?.error || "").startsWith("等待人工验证");
}

function isActiveHistoryItem(item) {
  return ["running", "queued"].includes(item.status) ||
    Object.values(item.children || {}).some((child) => child?.verificationPending);
}

function renderList() {
  renderDashboard();
  const list = $("historyList");
  const page = currentHistoryPage();
  historyPage = page.page;
  for (const taskId of selectedHistoryIds) {
    if (!history.some((item) => item.id === taskId)) {
      selectedHistoryIds.delete(taskId);
    }
  }
  const running = history.filter((item) => item.status === "running").length;
  const allSelected = page.items.length > 0 &&
    page.items.every((item) => selectedHistoryIds.has(item.id));
  const selectedFailedCount = history
    .filter((item) => selectedHistoryIds.has(item.id))
    .reduce((count, item) => count + retryableHistoryPlatforms(item).length, 0);
  const selectedDeletableCount = history.filter((item) =>
    selectedHistoryIds.has(item.id) && !isActiveHistoryItem(item)).length;
  $("summary").textContent = history.length
    ? `${history.length} 条记录${running ? ` · ${running} 条进行中` : ""}`
    : "暂无采集任务";
  $("selectAllHistory").disabled = page.items.length === 0;
  $("selectAllHistory").textContent = allSelected ? "取消本页选择" : "全选本页";
  $("historySelectionHint").textContent = selectedHistoryIds.size
    ? `已选 ${selectedHistoryIds.size} 条（可跨页）` : "";
  $("clearHistorySelection").hidden = selectedHistoryIds.size === 0;
  $("historyResultCount").textContent = `匹配 ${page.total} / ${history.length} 条 · 显示 ${page.start}–${page.end} 条`;
  $("historyPageInfo").textContent = `第 ${page.page} / ${page.pageCount} 页`;
  $("historyPrevious").disabled = page.page <= 1;
  $("historyNext").disabled = page.page >= page.pageCount;
  $("historyPagination").hidden = page.total === 0;
  $("exportSelected").disabled = selectedHistoryIds.size === 0;
  $("exportSelected").textContent = selectedHistoryIds.size
    ? `导出选中（${selectedHistoryIds.size}）`
    : "导出选中";
  $("retrySelected").disabled = batchRetryingSelected || selectedFailedCount === 0;
  $("retrySelected").textContent = batchRetryingSelected
    ? "批量启动中…"
    : (selectedFailedCount ? `补采 / 重试（${selectedFailedCount}）` : "补采 / 重试");
  $("clearHistory").disabled = selectedDeletableCount === 0;
  $("clearHistory").textContent = selectedDeletableCount
    ? `删除所选（${selectedDeletableCount}）`
    : "删除所选";
  $("liveDot").className = `header-dot ${history[0]?.status || ""}`;
  $("emptyState").hidden = page.total > 0;
  $("historyEmptyTitle").textContent = history.length ? "没有匹配的任务" : "还没有采集记录";
  $("historyEmptyDescription").textContent = history.length
    ? "调整关键词或筛选条件后，点击“筛选”。"
    : "点击“新建采集计划”，写下你的问题并选择回答平台。";
  list.hidden = page.total === 0;
  list.innerHTML = page.items.map((item) => `
    <article class="history-item ${selectedHistoryIds.has(item.id) ? "selected" : ""}">
      <label class="row-select" title="选择此任务">
        <input type="checkbox" data-select-task-id="${escapeHtml(item.id)}"
          aria-label="选择任务：${escapeHtml(item.question || "未命名任务")}"
          ${selectedHistoryIds.has(item.id) ? "checked" : ""}>
        <span aria-hidden="true"></span>
      </label>
      <button class="history-open" data-task-id="${escapeHtml(item.id)}">
      <span class="item-top">
        <span class="question">${escapeHtml(item.question || "未命名任务")}</span>
        <span class="time">${formatTime(item.updatedAt || item.createdAt)}</span>
      </span>
      <span class="item-meta">
        <span class="platforms">${entryPlatforms(item).map((platform) => {
          const childStatus = historyChildStatus(item, platform);
          return `<span class="platform platform-status ${escapeHtml(childStatus)}"
            title="${escapeHtml(isWaitingForVerification(item.children?.[platform])
              ? "等待验证" : (statusLabel[childStatus] || childStatus))}">${escapeHtml(
            platformLabel[platform] || platform.toUpperCase()
          )}</span>`;
        }).join("")}</span>
        <span class="status ${escapeHtml(item.status)}">${item.status === "waiting_login" &&
          isWaitingForVerification(item.children?.doubao) ? "等待验证" : (statusLabel[item.status] || item.status)}</span>
      </span>
      </button>
      <span class="history-actions">
        <button class="delete-history" data-delete-task-id="${escapeHtml(item.id)}"
          aria-label="删除任务：${escapeHtml(item.question || "未命名任务")}"
          title="${isActiveHistoryItem(item)
            ? "执行中、排队中或等待验证的任务暂不能删除"
            : "删除此任务"}"
          ${isActiveHistoryItem(item) ? "disabled" : ""}>删除</button>
      </span>
    </article>
  `).join("");
  list.querySelectorAll(".history-open").forEach((button) => {
    button.addEventListener("click", () => showDetail(button.dataset.taskId));
  });
  list.querySelectorAll("[data-select-task-id]").forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        selectedHistoryIds.add(checkbox.dataset.selectTaskId);
      } else {
        selectedHistoryIds.delete(checkbox.dataset.selectTaskId);
      }
      renderList();
    });
  });
  list.querySelectorAll("[data-delete-task-id]").forEach((button) => {
    button.addEventListener("click", async () => {
      const taskId = button.dataset.deleteTaskId;
      const item = history.find((entry) => entry.id === taskId);
      if (!item || isActiveHistoryItem(item) || !window.confirm(
        `确定删除“${item.question || "未命名任务"}”这条采集记录吗？\n\n删除后无法恢复。`
      )) {
        return;
      }
      history = history.filter((entry) => entry.id !== taskId);
      selectedHistoryIds.delete(taskId);
      const stored = await chrome.storage.local.get("collectorState");
      const stateParentId = stored.collectorState?.task?.parentId ||
        stored.collectorState?.task?.id ||
        stored.collectorState?.result?.parent_task_id ||
        stored.collectorState?.result?.task_id;
      const updates = { collectorHistory: history };
      if (stateParentId === taskId) {
        await chrome.storage.local.remove("collectorState");
      }
      await chrome.storage.local.set(updates);
      renderList();
    });
  });
}

function renderPlatformSafety() {
  const current = platformSafety.deepseek || {};
  const pausedUntil = Number(current.pausedUntil || 0);
  const active = Boolean(current.manualPaused || pausedUntil > Date.now());
  const notice = $("safetyNotice");
  notice.hidden = !active;
  if (!active) return;
  const timeText = !current.manualPaused && pausedUntil > Date.now()
    ? `，预计 ${new Date(pausedUntil).toLocaleString("zh-CN", { hour12: false })} 后可重试`
    : "";
  $("safetyNoticeText").textContent =
    `${current.pauseReason || "DeepSeek 风控保护已触发"}${timeText}`;
  $("resumeDeepSeek").hidden = !current.manualPaused;
}

function showDetail(taskId, requestedPlatform = null) {
  if (selectedId !== taskId) comparePlatforms = [];
  selectedId = taskId;
  const item = history.find((entry) => entry.id === taskId);
  if (!item) return;
  const platforms = entryPlatforms(item);
  const failedPlatforms = retryableHistoryPlatforms(item);
  const retryFailedButton = $("retryFailed");
  retryFailedButton.hidden = failedPlatforms.length === 0;
  retryFailedButton.disabled = batchRetryingTaskIds.has(item.id);
  retryFailedButton.textContent = batchRetryingTaskIds.has(item.id)
    ? "启动中…"
    : `补采 / 重试（${failedPlatforms.length}）`;
  selectedPlatform = platforms.includes(requestedPlatform)
    ? requestedPlatform
    : (platforms.includes(selectedPlatform) ? selectedPlatform : platforms[0]);
  const child = item.children?.[selectedPlatform] || {};
  const childStatus = historyChildStatus(item, selectedPlatform);
  const isNotStarted = childStatus === "idle";
  const plainAnswer = child.result?.result?.message || "";
  const rawAnswer = child.result?.result?.messageMarkdown || plainAnswer;
  const answer = selectedPlatform === "yuanbao"
    ? normalizeYuanbaoContent(rawAnswer)
    : rawAnswer;
  const references = child.result?.result?.references || [];
  const searchQueries = Array.isArray(child.result?.result?.searchQueries)
    ? child.result.result.searchQueries.filter((query) => String(query || "").trim())
    : [];
  const error = child.error || child.result?.errorMessage || "";
  const waitingVerification = childStatus === "waiting_login" && isWaitingForVerification(child);
  const platformPageUrl =
    child.result?.diagnostics?.page_url || child.task?.pageUrl || "";
  const platformTabId =
    child.result?.diagnostics?.tab_id || child.task?.tabId || null;
  $("detailTitle").textContent = item.question || "未命名任务";
  const platformSection = `
    <section class="detail-card platform-block platform-link"
      data-platform-url="${escapeHtml(platformPageUrl)}"
      data-platform-tab-id="${escapeHtml(platformTabId || "")}"
      title="${platformPageUrl || platformTabId ? `打开${escapeHtml(
        platformLabel[selectedPlatform] || selectedPlatform?.toUpperCase()
      )}对话` : "该历史记录未保存对话地址"}">
      <div class="platform-heading">
        <strong>${escapeHtml(platformLabel[selectedPlatform] || selectedPlatform?.toUpperCase())}</strong>
        <div class="platform-actions">
          ${platformPageUrl || platformTabId ? '<button class="outline-button" data-open-conversation>打开对话 ↗</button>' : ""}
          <span class="status ${escapeHtml(childStatus)}">
            ${escapeHtml(waitingVerification ? "等待验证" : (statusLabel[childStatus] || childStatus))}
          </span>
          ${!child.verificationPending && ["idle", "failed", "waiting_login", "success"].includes(childStatus) ? `
            <button class="retry-button" data-retry-platform="${escapeHtml(selectedPlatform)}"
              aria-label="${isNotStarted ? "开始采集" : child.status === "success" ? "重新抓取" : "重试"}${escapeHtml(
                platformLabel[selectedPlatform] || selectedPlatform?.toUpperCase()
              )}">
              ${isNotStarted ? "开始采集" : child.status === "waiting_login"
                ? (waitingVerification ? "验证后重试" : "登录后继续")
                : (child.status === "success" ? "重新抓取" : "重试")}
            </button>
          ` : ""}
        </div>
      </div>
      <div class="platform-message">${escapeHtml(child.message || (isNotStarted
        ? "该平台尚未创建采集子任务，未进入执行队列。点击“开始采集”补采。" : ""))}</div>
      <div class="inline-error" id="retryPlatformError" role="alert" ${historyRetryErrors.has(item.id) ? "" : "hidden"}>${escapeHtml(historyRetryErrors.get(item.id) || "")}</div>
      ${error ? `<div class="inline-error">${escapeHtml(error)}</div>` : ""}
      ${answer && !error ? `
        <div class="detail-label">回答 · ${answer.length} 字</div>
        <div class="detail-value answer markdown-answer">${renderSafeMarkdown(answer, {
          referenceCount: references.length
        })}</div>
      ` : ""}
      ${searchQueries.length ? `
        <div class="detail-label query-label">查询词</div>
        <div class="detail-value query-value">${searchQueries.map((query) =>
          `<div class="query-item">${escapeHtml(query)}</div>`
        ).join("")}</div>
      ` : ""}
      ${references.length ? `
        <div class="detail-label reference-label">引用 · ${references.length} 条</div>
        <ul class="references">${references.map((ref, index) => `
          <li id="ref-${index + 1}"><a href="${escapeHtml(safeSourceUrl(ref.url))}" target="_blank" rel="noreferrer" title="${escapeHtml(safeSourceUrl(ref.url))}">
            ${escapeHtml(safeReferenceTitle(ref.title, ref.url))}
          </a></li>
        `).join("")}</ul>
      ` : ""}
    </section>
  `;
  $("detailContent").innerHTML = `
    <div class="detail-tabs" role="tablist">
      ${platforms.map((platform) => {
        const platformStatus = historyChildStatus(item, platform);
        return `
          <button class="detail-tab ${platform === selectedPlatform ? "active" : ""}"
            data-platform="${escapeHtml(platform)}" role="tab"
            aria-selected="${platform === selectedPlatform}">
            <span class="status ${escapeHtml(platformStatus)}"></span>
            ${escapeHtml(platformLabel[platform] || platform.toUpperCase())}
          </button>
        `;
      }).join("")}
    </div>
    ${platformSection}
  `;
  $("detailContent").querySelectorAll(".detail-tab").forEach((button) => {
    button.addEventListener("click", () => showDetail(taskId, button.dataset.platform));
    button.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const index = platforms.indexOf(button.dataset.platform);
      const next = event.key === "Home" ? 0 : event.key === "End" ? platforms.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : -1) + platforms.length) % platforms.length;
      showDetail(taskId, platforms[next]);
      $("detailContent").querySelector(`[data-platform="${platforms[next]}"]`)?.focus();
    });
  });
  $("detailContent").querySelector("[data-open-conversation]")?.addEventListener("click", () => {
    void openPlatformConversation(platformTabId, safeSourceUrl(platformPageUrl));
  });
  const retryButton = $("detailContent").querySelector("[data-retry-platform]");
  retryButton?.addEventListener("click", async () => {
    const platform = retryButton.dataset.retryPlatform;
    const retryChild = item.children?.[platform] || {};
    const isSuccessfulRerun = retryChild.status === "success";
    const idleLabel = historyChildStatus(item, platform) === "idle" ? "开始采集" : retryChild.status === "waiting_login"
      ? (waitingVerification ? "验证后重试" : "登录后继续")
      : (isSuccessfulRerun ? "重新抓取" : "重试");
    historyRetryErrors.delete(item.id);
    $("retryPlatformError").hidden = true;
    retryButton.disabled = true;
    retryButton.textContent = "启动中…";
    try {
      const response = await chrome.runtime.sendMessage({
        type: "START_TASK",
        task: buildHistoryRetryTask(item, [platform])
      });
      if (!response?.accepted) {
        throw new Error(response?.error || "重试任务未被接受");
      }
      retryButton.textContent = "已启动";
    } catch (error) {
      retryButton.disabled = false;
      retryButton.textContent = idleLabel;
      retryButton.title = error instanceof Error ? error.message : String(error);
      historyRetryErrors.set(item.id, retryButton.title);
      $("retryPlatformError").hidden = false;
      $("retryPlatformError").textContent = retryButton.title;
    }
  });
  const platformCard = $("detailContent").querySelector(".platform-link");
  platformCard?.addEventListener("click", async (event) => {
    if (event.target.closest("button,a")) return;
    const tabId = Number(platformCard.dataset.platformTabId) || null;
    const url = platformCard.dataset.platformUrl || "";
    if (!tabId && !url) return;
    await openPlatformConversation(tabId, url);
  });
  if (detailMode === "compare") renderComparison(item, platforms);
  $("compareMode").classList.toggle("active", detailMode === "compare");
  $("focusMode").classList.toggle("active", detailMode === "focus");
  $("compareMode").setAttribute("aria-pressed", String(detailMode === "compare"));
  $("focusMode").setAttribute("aria-pressed", String(detailMode === "focus"));
  setAppView("detail");
}

async function openPlatformConversation(tabId, url) {
  if (tabId) {
    try {
      const tab = await chrome.tabs.get(tabId);
      await chrome.tabs.update(tabId, { active: true });
      if (tab.windowId != null) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      return;
    } catch {}
  }
  if (!url) return;
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find((tab) => tab.url === url);
  if (existing?.id) {
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId != null) {
      await chrome.windows.update(existing.windowId, { focused: true });
    }
    return;
  }
  await chrome.tabs.create({ url, active: true });
}

function showList() {
  selectedId = null;
  selectedPlatform = null;
  setAppView("list");
  void chrome.storage.local.set({ [POPUP_VIEW_KEY]: "list" });
}

function getCreateQuestions() {
  return [...new Set(
    $("questionInput").value
      .split(/\r?\n/)
      .map((question) => question.trim())
      .filter(Boolean)
  )];
}

function getSelectedCreatePlatforms() {
  return [...document.querySelectorAll(
    "#platformOptions input[name='platform']:checked"
  )].map((input) => input.value);
}

function scheduleCreateDraftSave() {
  void chrome.storage.local.set({
    [CREATE_DRAFT_KEY]: {
      questions: $("questionInput").value,
      platforms: getSelectedCreatePlatforms(),
      updatedAt: new Date().toISOString()
    }
  });
}

function updateCreateSummary() {
  const questions = getCreateQuestions();
  const platforms = getSelectedCreatePlatforms();
  const taskTotal = questions.length * platforms.length;
  $("questionInputCount").textContent = `${questions.length} 个有效问题`;
  $("questionPreview").innerHTML = questions.length
    ? questions.slice(0, 4).map(question => `<li>${escapeHtml(question)}</li>`).join("") +
      (questions.length > 4 ? `<li class="subtle">还有 ${questions.length - 4} 个问题…</li>` : "")
    : '<li class="subtle">你的问题会显示在这里。</li>';
  $("taskCount").textContent = `${questions.length} 个问题 · ${platforms.length} 个平台`;
  $("taskCountDetail").textContent = taskTotal
    ? `将创建 ${taskTotal} 个平台采集子任务`
    : (questions.length ? "请至少选择一个平台" : "请输入问题后开始采集");
  $("submitTasks").disabled = !questions.length || !platforms.length;
}

function showCreate() {
  selectedId = null;
  selectedPlatform = null;
  setAppView("create");
  void chrome.storage.local.set({ [POPUP_VIEW_KEY]: "create" });
  $("createError").hidden = true;
  updateCreateSummary();
  requestAnimationFrame(() => $("questionInput").focus());
}

async function submitCreatedTasks() {
  const questions = getCreateQuestions();
  const platforms = getSelectedCreatePlatforms();
  if (!questions.length || !platforms.length) return;
  const submitButton = $("submitTasks");
  const errorBox = $("createError");
  submitButton.disabled = true;
  submitButton.textContent = "正在创建…";
  errorBox.hidden = true;
  const batchId = `local-${Date.now()}`;
  try {
    const responses = [];
    for (let index = 0; index < questions.length; index += 1) {
      const response = await chrome.runtime.sendMessage({
        type: "START_TASK",
        task: {
          id: `${batchId}-${index + 1}`,
          platform: platforms,
          question: questions[index],
          batchId,
          batchIndex: index + 1,
          batchSize: questions.length
        }
      });
      responses.push(response);
    }
    const rejected = responses
      .map((response, index) => ({ response, index }))
      .filter(({ response }) => !response?.accepted);
    if (rejected.length) {
      throw new Error(
        `${rejected.length} 个问题未被接受：${
          rejected[0].response?.error || questions[rejected[0].index]
        }`
      );
    }
    $("questionInput").value = "";
    await chrome.storage.local.remove(CREATE_DRAFT_KEY);
    showList();
  } catch (error) {
    errorBox.textContent = error instanceof Error ? error.message : String(error);
    errorBox.hidden = false;
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = "开始采集";
    updateCreateSummary();
  }
}

async function load() {
  const manifest = chrome.runtime.getManifest();
  $("appVersion").textContent = `v${manifest.version}`;
  $("appVersion").setAttribute("aria-label", `插件版本 ${manifest.version}`);
  const stored = await chrome.storage.local.get([
    "collectorHistory",
    "collectorState",
    CREATE_DRAFT_KEY,
    POPUP_VIEW_KEY,
    PLATFORM_SAFETY_KEY,
    COLLECTOR_SETTINGS_KEY
  ]);
  collectorSettings = {
    ...collectorSettings,
    ...(stored[COLLECTOR_SETTINGS_KEY] || {})
  };
  renderSubmissionMode();
  platformSafety = stored[PLATFORM_SAFETY_KEY] || {};
  renderPlatformSafety();
  history = mergeGroupedHistory(stored.collectorHistory || []);
  if (!history.length && stored.collectorState?.task?.id) {
    const now = new Date().toISOString();
    history = [normalizeEntry({ ...stored.collectorState, createdAt: now, updatedAt: now })];
  }
  renderList();
  const draft = stored[CREATE_DRAFT_KEY];
  if (draft) {
    $("questionInput").value = String(draft.questions || "");
    const selected = new Set(Array.isArray(draft.platforms)
      ? draft.platforms
      : Object.keys(platformLabel));
    document.querySelectorAll("#platformOptions input[name='platform']")
      .forEach((input) => { input.checked = selected.has(input.value); });
  }
  if (stored[POPUP_VIEW_KEY] === "create") {
    showCreate();
  } else {
    updateCreateSummary();
  }
}

$("back").addEventListener("click", showList);
$("createTask").addEventListener("click", showCreate);
$("createBack").addEventListener("click", showList);
$("backgroundSubmissionToggle").addEventListener("change", async (event) => {
  collectorSettings = {
    ...collectorSettings,
    backgroundSubmissionEnabled: Boolean(event.target.checked)
  };
  renderSubmissionMode();
  await chrome.storage.local.set({
    [COLLECTOR_SETTINGS_KEY]: collectorSettings
  });
});
$("deepseekDailyLimitInput").addEventListener("change", (event) => {
  void saveDeepSeekDailyLimit(event);
});
$("questionInput").addEventListener("input", () => {
  $("createError").hidden = true;
  scheduleCreateDraftSave();
  updateCreateSummary();
});
$("platformOptions").addEventListener("change", () => {
  $("createError").hidden = true;
  scheduleCreateDraftSave();
  updateCreateSummary();
});
$("selectAllPlatforms").addEventListener("click", () => {
  document.querySelectorAll("#platformOptions input[name='platform']")
    .forEach((input) => { input.checked = true; });
  scheduleCreateDraftSave();
  updateCreateSummary();
});
$("clearPlatforms").addEventListener("click", () => {
  document.querySelectorAll("#platformOptions input[name='platform']")
    .forEach((input) => { input.checked = false; });
  scheduleCreateDraftSave();
  updateCreateSummary();
});
$("createForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  await submitCreatedTasks();
});
$("resumeDeepSeek").addEventListener("click", async () => {
  if (!confirm("仅在确认 DeepSeek 账号已恢复正常后解除暂停。确定继续吗？")) return;
  const button = $("resumeDeepSeek");
  button.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "RESUME_PLATFORM",
      platform: "deepseek"
    });
    if (!response?.ok) throw new Error(response?.error || "解除暂停失败");
    platformSafety = { ...platformSafety, deepseek: response.safety };
    renderPlatformSafety();
  } catch (error) {
    button.title = error instanceof Error ? error.message : String(error);
  } finally {
    button.disabled = false;
  }
});
$("retryFailed").addEventListener("click", async () => {
  const item = history.find((entry) => entry.id === selectedId);
  if (!item || batchRetryingTaskIds.has(item.id)) return;
  const failedPlatforms = retryableHistoryPlatforms(item);
  if (!failedPlatforms.length) return;
  const button = $("retryFailed");
  historyRetryErrors.delete(item.id);
  batchRetryingTaskIds.add(item.id);
  button.disabled = true;
  button.textContent = "启动中…";
  try {
    const response = await chrome.runtime.sendMessage({
      type: "START_TASK",
      task: buildHistoryRetryTask(item, failedPlatforms)
    });
    if (!response?.accepted) {
      throw new Error(response?.error || "失败平台重试任务未被接受");
    }
    if (response.warning) historyRetryErrors.set(item.id, response.warning);
    button.textContent = "已启动";
  } catch (error) {
    button.title = error instanceof Error ? error.message : String(error);
    button.textContent = "启动失败";
    historyRetryErrors.set(item.id, button.title);
  } finally {
    setTimeout(() => {
      batchRetryingTaskIds.delete(item.id);
      if (selectedId === item.id) showDetail(item.id, selectedPlatform);
    }, 1200);
  }
});
$("exportLogs").addEventListener("click", async () => {
  const item = history.find((entry) => entry.id === selectedId);
  if (!item) return;
  const button = $("exportLogs");
  button.disabled = true;
  button.textContent = "生成中…";
  try {
    await exportTaskLogs(item);
    button.textContent = "已导出";
  } catch (error) {
    console.error("[collector] log export failed", error);
    button.textContent = "导出失败";
    button.title = error instanceof Error ? error.message : String(error);
  } finally {
    setTimeout(() => {
      button.disabled = false;
      button.textContent = "导出日志";
    }, 1200);
  }
});
$("exportExcel").addEventListener("click", async () => {
  const item = history.find((entry) => entry.id === selectedId);
  if (!item) return;
  const button = $("exportExcel");
  button.disabled = true;
  button.textContent = "生成中…";
  try {
    await exportTaskExcel(item);
    button.textContent = "已导出";
  } catch (error) {
    console.error("[collector] Excel export failed", error);
    button.textContent = "导出失败";
    button.title = error instanceof Error ? error.message : String(error);
  } finally {
    setTimeout(() => {
      button.disabled = false;
      button.textContent = "导出 Excel";
    }, 1200);
  }
});
$("selectAllHistory").addEventListener("click", () => {
  const { items } = currentHistoryPage();
  const allSelected = items.length > 0 && items.every((item) => selectedHistoryIds.has(item.id));
  items.forEach((item) => {
    if (allSelected) selectedHistoryIds.delete(item.id);
    else selectedHistoryIds.add(item.id);
  });
  renderList();
});
function resetHistoryPage() {
  historyPage = 1;
  selectedHistoryIds.clear();
  renderList();
}
$("historyPageSize").addEventListener("change", () => {
  historyPage = 1;
  renderList();
});
$("historyFiltersForm").addEventListener("submit", (event) => {
  event.preventDefault();
  if (currentSection === "library" && $("historyStatus").value !== "success") {
    currentSection = "workspace";
    setAppView("list");
  }
  appliedHistoryFilters = {
    query: $("historySearch").value,
    status: $("historyStatus").value,
    platform: $("historyPlatform").value
  };
  resetHistoryPage();
});
$("clearHistorySelection").addEventListener("click", () => {
  selectedHistoryIds.clear();
  renderList();
});
function changeHistoryPage(delta) {
  historyPage += delta;
  renderList();
  $("historySearch").scrollIntoView({ block: "start" });
}
$("historyPrevious").addEventListener("click", () => changeHistoryPage(-1));
$("historyNext").addEventListener("click", () => changeHistoryPage(1));
$("exportSelected").addEventListener("click", async () => {
  const items = history.filter((item) => selectedHistoryIds.has(item.id));
  if (!items.length) return;
  const button = $("exportSelected");
  button.disabled = true;
  button.textContent = "生成中…";
  try {
    await exportTaskExcel(items);
    button.textContent = "已导出";
  } catch (error) {
    console.error("[collector] selected Excel export failed", error);
    button.textContent = "导出失败";
    button.title = error instanceof Error ? error.message : String(error);
  } finally {
    setTimeout(renderList, 1200);
  }
});
$("retrySelected").addEventListener("click", async () => {
  if (batchRetryingSelected) return;
  const selectedItems = history.filter((item) => selectedHistoryIds.has(item.id));
  const retryItems = selectedItems.map((item) => {
    const failedPlatforms = retryableHistoryPlatforms(item);
    return { item, failedPlatforms };
  }).filter(({ failedPlatforms }) => failedPlatforms.length > 0);
  if (!retryItems.length) return;
  if (!window.confirm(`将重新抓取所选记录中的 ${retryItems.reduce(
    (count, entry) => count + entry.failedPlatforms.length, 0
  )} 个未启动或失败的平台，是否继续？`)) return;

  batchRetryingSelected = true;
  renderList();
  let started = 0;
  let failed = 0;
  try {
    for (const { item, failedPlatforms } of retryItems) {
      historyRetryErrors.delete(item.id);
      try {
        const response = await chrome.runtime.sendMessage({
          type: "START_TASK",
          task: buildHistoryRetryTask(item, failedPlatforms)
        });
        if (!response?.accepted) throw new Error(response?.error || "任务未被接受");
        const skippedCount = response.skippedPlatforms?.length || 0;
        started += failedPlatforms.length - skippedCount;
        failed += skippedCount;
        if (response.warning) historyRetryErrors.set(item.id, response.warning);
      } catch (error) {
        failed += failedPlatforms.length;
        historyRetryErrors.set(item.id, error instanceof Error ? error.message : String(error));
        console.warn("[collector] batch retry failed", error);
      }
    }
    $("retrySelected").textContent = failed
      ? `已启动 ${started} 个，失败 ${failed} 个`
      : `已启动 ${started} 个`;
  } finally {
    batchRetryingSelected = false;
    setTimeout(renderList, 1600);
  }
});
$("clearHistory").addEventListener("click", async () => {
  const selectedItems = history.filter((item) =>
    selectedHistoryIds.has(item.id) && !isActiveHistoryItem(item));
  if (!selectedItems.length) return;
  if (!window.confirm(
    `确定删除所选的 ${selectedItems.length} 条采集记录吗？\n\n删除后无法恢复。`
  )) return;

  const selectedIds = new Set(selectedItems.map((item) => item.id));
  history = history.filter((item) => !selectedIds.has(item.id));
  const stored = await chrome.storage.local.get("collectorState");
  const stateParentId = stored.collectorState?.task?.parentId ||
    stored.collectorState?.task?.id ||
    stored.collectorState?.result?.parent_task_id ||
    stored.collectorState?.result?.task_id;
  if (stateParentId && selectedIds.has(stateParentId)) {
    await chrome.storage.local.remove("collectorState");
  }
  await chrome.storage.local.set({ collectorHistory: history });
  selectedHistoryIds.clear();
  renderList();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.collectorHistory) {
    history = mergeGroupedHistory(changes.collectorHistory.newValue || []);
    renderList();
    if (selectedId) showDetail(selectedId);
  }
  if (changes[PLATFORM_SAFETY_KEY]) {
    platformSafety = changes[PLATFORM_SAFETY_KEY].newValue || {};
    renderPlatformSafety();
  }
});

function setAppView(view) {
  for (const name of ["list", "create", "detail", "settings"]) $(name + "View").hidden = name !== view;
  const nav = view === "settings" ? "navSettings" : (currentSection === "library" && view === "list" ? "navLibrary" : "navWorkspace");
  for (const id of ["navWorkspace", "navLibrary", "navSettings"]) {
    $(id).classList.toggle("active", id === nav);
    if (id === nav) $(id).setAttribute("aria-current", "page");
    else $(id).removeAttribute("aria-current");
  }
}

function renderDashboard() {
  const stats = researchStats(history);
  $("statQuestions").textContent = stats.questions;
  $("statAnswers").textContent = stats.answers;
  $("statReferences").textContent = stats.references;
  $("statActive").textContent = stats.active;
  $("statAttention").textContent = stats.attention ? `${stats.attention} 个平台任务需要处理` : "当前没有待处理项";
  $("libraryCount").textContent = history.filter(item => item.status === "success").length;
  const isLibrary = currentSection === "library";
  $("workspaceBreadcrumb").textContent = isLibrary ? "成果资料库" : "采集工作台";
  $("workspaceTitle").textContent = isLibrary ? "把观点，变成你的资料。" : "让每一次提问，都有迹可循。";
  $("workspaceDescription").textContent = isLibrary ? "已完成的回答、引用与搜索词，按问题整理在这里。" : "一次提问，收集多种视角。把回答与出处留在自己的资料库。";
  $("recordsTitle").textContent = isLibrary ? "已完成的采集" : "采集记录";
  $("startBanner").hidden = isLibrary;
  document.querySelectorAll("[data-quick-status]").forEach(button => {
    const active = button.dataset.quickStatus === appliedHistoryFilters.status;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

function showToast(message) {
  clearTimeout(toastTimer);
  $("toast").textContent = message;
  $("toast").hidden = false;
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 3500);
}

function openWorkspace(section = "workspace") {
  currentSection = section;
  $("historyStatus").value = section === "library" ? "success" : "";
  $("historySearch").value = "";
  $("historyPlatform").value = "";
  appliedHistoryFilters = { query: "", status: $("historyStatus").value, platform: "" };
  showList();
  resetHistoryPage();
}

function renderComparison(item, platforms) {
  comparePlatforms = comparePlatforms.filter(platform => platforms.includes(platform));
  if (!comparePlatforms.length) comparePlatforms = platforms.slice(0, 3);
  const initials = { doubao: "D", yuanbao: "Y", kimi: "K", deepseek: "DS", wenxin: "W", qianwen: "Q" };
  $("detailContent").innerHTML = `
    <div class="compare-platforms"><small>选择 1–3 个平台并排阅读</small>${platforms.map(platform => `<label>
      <input type="checkbox" data-compare-platform="${escapeHtml(platform)}" ${comparePlatforms.includes(platform) ? "checked" : ""}>
      ${escapeHtml(platformLabel[platform])}</label>`).join("")}</div>
    <section class="compare-grid" style="--compare-columns:${comparePlatforms.length}" aria-label="平台回答对比">
      ${comparePlatforms.map(platform => {
        const child = item.children?.[platform] || {};
        const status = historyChildStatus(item, platform);
        const result = child.result?.result || {};
        const answer = platformAnswer(item, platform);
        const references = (Array.isArray(result.references) ? result.references : []).filter(ref => safeSourceUrl(ref.url));
        const queries = Array.isArray(result.searchQueries) ? result.searchQueries.filter(Boolean) : [];
        const error = child.error || child.result?.errorMessage || "";
        return `<article class="compare-card"><header><span class="platform-monogram">${initials[platform]}</span><strong>${escapeHtml(platformLabel[platform])}</strong><span class="status ${escapeHtml(status)}">${escapeHtml(statusLabel[status] || status)}</span></header>
          <div class="compare-answer" tabindex="0" aria-label="${escapeHtml(platformLabel[platform])}回答">${error ? `<p class="inline-error">${escapeHtml(error)}</p>` : ""}${answer ? `<div class="markdown-answer">${renderSafeMarkdown(answer, { referenceCount: references.length }).replaceAll('href="#ref-', `href="#compare-${platform}-ref-`)}</div>` : `<p class="subtle">${escapeHtml(child.message || (status === "waiting_login" ? "请进入平台完成登录或验证，然后重试。" : "回答尚未就绪，可以切换专注阅读查看进度或重试。"))}</p>`}</div>
          <details><summary>引用 ${references.length} 条 · 搜索词 ${queries.length} 个</summary>${queries.map(query => `<span class="query-item">${escapeHtml(query)}</span>`).join("")}<ul>${references.map((ref, i) => `<li id="compare-${platform}-ref-${i + 1}"><a href="${escapeHtml(safeSourceUrl(ref.url))}" target="_blank" rel="noreferrer">${escapeHtml(safeReferenceTitle(ref.title, ref.url))}</a></li>`).join("")}</ul>${!references.length && !queries.length ? '<p class="subtle">该平台未提供可提取的引用或搜索词。</p>' : ""}</details>
          <footer>${answer.length.toLocaleString("zh-CN")} 字<button class="text-button" data-read-platform="${escapeHtml(platform)}">专注阅读 →</button></footer></article>`;
      }).join("")}
    </section>`;
  $("detailContent").querySelectorAll("[data-compare-platform]").forEach(input => input.addEventListener("change", () => {
    const platform = input.dataset.comparePlatform;
    if (input.checked && comparePlatforms.length >= 3) {
      input.checked = false;
      showToast("最多同时对比 3 个平台，请先取消一个平台。");
      return;
    }
    if (!input.checked && comparePlatforms.length === 1) {
      input.checked = true;
      showToast("请至少保留一个平台。");
      return;
    }
    comparePlatforms = input.checked ? [...comparePlatforms, platform] : comparePlatforms.filter(value => value !== platform);
    showDetail(item.id);
    $("detailContent").querySelector(`[data-compare-platform="${platform}"]`)?.focus({ preventScroll: true });
  }));
  $("detailContent").querySelectorAll("[data-read-platform]").forEach(button => button.addEventListener("click", () => {
    detailMode = "focus";
    showDetail(item.id, button.dataset.readPlatform);
  }));
}

async function downloadCollectionJson(item) {
  const url = URL.createObjectURL(new Blob([JSON.stringify({ format: "kuyu-collector", version: 1, exportedAt: new Date().toISOString(), collection: item }, null, 2)], { type: "application/json;charset=utf-8" }));
  try {
    await chrome.downloads.download({ url, filename: `酷鱼采集-${sanitizeFilename(item.question)}.json`, saveAs: true });
  } finally { setTimeout(() => URL.revokeObjectURL(url), 60_000); }
}

$("brandHome").addEventListener("click", event => { event.preventDefault(); openWorkspace(); });
$("navWorkspace").addEventListener("click", () => openWorkspace());
$("navLibrary").addEventListener("click", () => openWorkspace("library"));
$("navSettings").addEventListener("click", () => { selectedId = null; setAppView("settings"); });
$("quickCreate").addEventListener("click", showCreate);
$("emptyCreate").addEventListener("click", showCreate);
$("compareMode").addEventListener("click", () => { detailMode = "compare"; if (selectedId) showDetail(selectedId); });
$("focusMode").addEventListener("click", () => { detailMode = "focus"; if (selectedId) showDetail(selectedId); });
document.querySelectorAll("[data-quick-status]").forEach(button => button.addEventListener("click", () => {
  $("historyStatus").value = button.dataset.quickStatus;
  appliedHistoryFilters = { query: $("historySearch").value, status: button.dataset.quickStatus, platform: $("historyPlatform").value };
  // A quick filter outside completed results returns to the full workspace.
  if (button.dataset.quickStatus !== "success") currentSection = "workspace";
  setAppView("list");
  resetHistoryPage();
}));
const questionTemplates = {
  research: ["如何快速了解一个陌生领域，并建立资料检索框架？", "做资料研究时，如何交叉核验不同来源？"],
  compare: ["远程办公和现场办公各有什么优缺点？", "个人知识库中，文件夹和标签分别适合什么场景？"],
  sources: ["如何判断一条网页资料是否值得引用？", "引用 AI 回答前，应该做哪些事实核验？"]
};
document.querySelectorAll("[data-template]").forEach(button => button.addEventListener("click", () => {
  const existing = parseQuestionLines($("questionInput").value);
  $("questionInput").value = [...new Set([...existing, ...questionTemplates[button.dataset.template]])].join("\n");
  scheduleCreateDraftSave(); updateCreateSummary(); $("questionInput").focus();
}));
$("importQuestions").addEventListener("change", async event => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (file.size > 1024 * 1024) throw new Error("请导入不超过 1 MB 的 TXT 文本文件。");
    const imported = parseQuestionLines(await file.text());
    const before = parseQuestionLines($("questionInput").value);
    const combined = [...new Set([...before, ...imported])];
    $("questionInput").value = combined.join("\n");
    scheduleCreateDraftSave(); updateCreateSummary();
    showToast(`新增 ${combined.length - before.length} 个问题，重复项已忽略。`);
  } catch (error) { showToast(error.message || "导入失败，请检查文本文件。"); }
  finally { event.target.value = ""; }
});
$("copyMarkdown").addEventListener("click", async () => {
  const item = history.find(entry => entry.id === selectedId);
  if (!item) return;
  try {
    await navigator.clipboard.writeText(collectionMarkdown(item, detailMode === "compare" ? comparePlatforms : [selectedPlatform]));
    showToast("已复制当前所选平台的回答与引用。");
  } catch { showToast("无法访问剪贴板，请使用导出功能保存结果。"); }
});
$("exportJson").addEventListener("click", async () => {
  const item = history.find(entry => entry.id === selectedId);
  if (!item) return;
  $("exportJson").disabled = true;
  try { await downloadCollectionJson(item); }
  catch (error) { showToast(error.message || "导出失败，请重试。"); }
  finally { $("exportJson").disabled = false; }
});
$("clearDiagnosticLogs").addEventListener("click", async () => {
  if (!confirm("确定清空本机诊断日志？已采集的回答不会被删除。")) return;
  try {
    const result = await chrome.runtime.sendMessage({ type: "CLEAR_LOGS" });
    if (!result?.ok) throw new Error("清理未完成，请重试。");
    $("settingsFeedback").textContent = "诊断日志已清空。";
  } catch (error) { $("settingsFeedback").textContent = error.message || "清理失败，请重试。"; }
});

load();
