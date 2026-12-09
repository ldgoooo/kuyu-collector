import { historyChildStatus, resolveHistoryPlatforms } from "./history-platforms.mjs";

export const HISTORY_PAGE_SIZES = [10, 20, 50, 100];

export function getHistoryPage(entries, {
  query = "", status = "", platform = "", page = 1, pageSize = 20
} = {}) {
  const keywords = String(query).trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const filtered = entries.filter((entry) => {
    const text = `${entry.question || ""} ${entry.id || ""}`.toLocaleLowerCase();
    if (!keywords.every((word) => text.includes(word))) return false;
    const platforms = resolveHistoryPlatforms({
      previousPlatforms: entry.platforms,
      childPlatforms: Object.keys(entry.children || {})
    });
    const matchesStatus = (value) => !status || (status === "active"
      ? ["queued", "idle", "running", "waiting_login"].includes(value)
      : (status === "attention" ? ["failed", "waiting_login", "idle"].includes(value) : value === status));
    // With a platform selected, status refers to that platform's child task.
    if (platform) {
      return platforms.includes(platform) &&
        matchesStatus(historyChildStatus(entry, platform));
    }
    return matchesStatus(entry.status) || (Boolean(status) && status !== "success" && platforms.some((name) =>
      matchesStatus(historyChildStatus(entry, name))));
  });
  const size = HISTORY_PAGE_SIZES.includes(Number(pageSize)) ? Number(pageSize) : 20;
  const pageCount = Math.max(1, Math.ceil(filtered.length / size));
  const currentPage = Math.min(pageCount, Math.max(1, Math.floor(Number(page) || 1)));
  const offset = (currentPage - 1) * size;
  return {
    items: filtered.slice(offset, offset + size),
    total: filtered.length,
    page: currentPage,
    pageCount,
    start: filtered.length ? offset + 1 : 0,
    end: Math.min(offset + size, filtered.length)
  };
}
