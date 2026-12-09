import { resolveHistoryPlatforms } from "./history-platforms.mjs";

export function buildHistoryRetryTask(entry, platforms) {
  if (!platforms.length) throw new Error("请选择需要采集的平台");
  return {
    id: platforms.length === 1
      ? entry.children?.[platforms[0]]?.task?.id || `${entry.id}:${platforms[0]}`
      : entry.id,
    parentId: entry.id,
    groupPlatforms: resolveHistoryPlatforms({
      previousPlatforms: entry.platforms,
      childPlatforms: Object.keys(entry.children || {})
    }),
    platform: platforms.length === 1 ? platforms[0] : platforms,
    question: entry.question,
    userInitiatedRetry: true
  };
}
