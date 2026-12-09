const PLATFORM_ORDER = [
  "doubao",
  "yuanbao",
  "kimi",
  "deepseek",
  "wenxin",
  "qianwen"
];
const SUPPORTED_PLATFORMS = new Set(PLATFORM_ORDER);

function normalizePlatform(value) {
  const platform = String(value || "").trim().toLowerCase();
  return platform === "qwen" ? "qianwen" : platform;
}

export function mergePlatformNames(...groups) {
  const seen = new Set();
  for (const group of groups) {
    for (const value of Array.isArray(group) ? group : []) {
      const platform = normalizePlatform(value);
      if (!SUPPORTED_PLATFORMS.has(platform) || seen.has(platform)) continue;
      seen.add(platform);
    }
  }
  return PLATFORM_ORDER.filter((platform) => seen.has(platform));
}

export function resolveTaskGroupPlatforms(requestedGroup, admittedPlatforms) {
  const preservedGroup = mergePlatformNames(requestedGroup);
  return preservedGroup.length
    ? preservedGroup
    : mergePlatformNames(admittedPlatforms);
}

export function resolveHistoryPlatforms({
  previousPlatforms,
  taskGroupPlatforms,
  childPlatforms,
  currentPlatform
} = {}) {
  return mergePlatformNames(
    previousPlatforms,
    taskGroupPlatforms,
    childPlatforms,
    currentPlatform ? [currentPlatform] : []
  );
}

export function resolveGroupedTaskStatus(statuses = []) {
  const values = Array.isArray(statuses) ? statuses : [];
  if (values.includes("running")) return "running";
  if (values.includes("queued")) return "queued";
  if (values.includes("waiting_login")) return "waiting_login";
  if (values.includes("idle") || values.length === 0) return "idle";
  if (values.every((status) => status === "success")) return "success";
  return "failed";
}

export function historyChildStatus(entry, platform) {
  return entry?.children?.[platform]?.status || "idle";
}

export function retryableHistoryPlatforms(entry) {
  return resolveHistoryPlatforms({
    previousPlatforms: entry.platforms,
    childPlatforms: Object.keys(entry.children || {})
  }).filter((platform) => ["idle", "failed"].includes(historyChildStatus(entry, platform)));
}

// Never evict unfinished work when a large batch is queued or updated.
export function retainTaskHistory(entries, completedLimit = 500) {
  let completed = 0;
  return entries.filter((entry) => {
    const platforms = resolveHistoryPlatforms({
      previousPlatforms: entry.platforms,
      childPlatforms: Object.keys(entry.children || {})
    });
    const status = entry.children
      ? resolveGroupedTaskStatus(platforms.map((platform) =>
        historyChildStatus(entry, platform)))
      : entry.status;
    if (status !== "success" && status !== "failed") return true;
    return completed++ < completedLimit;
  });
}
