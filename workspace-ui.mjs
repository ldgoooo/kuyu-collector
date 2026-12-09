import { historyChildStatus, resolveHistoryPlatforms } from "./history-platforms.mjs";
import { normalizeYuanbaoContent } from "./yuanbao-content.mjs";

export const PLATFORM_NAMES = {
  doubao: "豆包", yuanbao: "腾讯元宝", kimi: "Kimi", deepseek: "DeepSeek",
  wenxin: "文心一言", qianwen: "千问"
};

export function researchStats(entries) {
  const stats = { questions: entries.length, answers: 0, references: 0, active: 0, attention: 0 };
  const sources = new Set();
  for (const entry of entries) {
    const platforms = resolveHistoryPlatforms({ previousPlatforms: entry.platforms, childPlatforms: Object.keys(entry.children || {}) });
    for (const platform of platforms) {
      const status = historyChildStatus(entry, platform);
      const result = entry.children?.[platform]?.result?.result;
      if (status === "success" && (result?.messageMarkdown || result?.message)) stats.answers++;
      for (const ref of Array.isArray(result?.references) ? result.references : []) {
        const url = safeSourceUrl(ref?.url);
        if (url) sources.add(url);
      }
      if (["queued", "running"].includes(status)) stats.active++;
      if (["waiting_login", "failed", "idle"].includes(status)) stats.attention++;
    }
  }
  stats.references = sources.size;
  return stats;
}

export function platformAnswer(entry, platform) {
  const result = entry.children?.[platform]?.result?.result || {};
  const raw = String(result.messageMarkdown || result.message || "");
  return platform === "yuanbao" ? normalizeYuanbaoContent(raw) : raw;
}

export function safeSourceUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch { return ""; }
}

export function collectionMarkdown(entry, platforms) {
  const sections = [`# ${String(entry.question || "未命名问题").replace(/\n/g, " ")}`];
  for (const platform of platforms) {
    const child = entry.children?.[platform] || {};
    const result = child.result?.result || {};
    const answer = platformAnswer(entry, platform);
    sections.push(`## ${PLATFORM_NAMES[platform] || platform}\n\n${answer || child.error || child.result?.errorMessage || "尚无可用回答"}`);
    const refs = (Array.isArray(result.references) ? result.references : []).filter(ref => safeSourceUrl(ref?.url));
    if (refs.length) sections.push("### 引用来源\n\n" + refs.map(ref => `- ${String(ref.title || "来源").replace(/\n/g, " ")}：${safeSourceUrl(ref.url)}`).join("\n"));
  }
  return sections.join("\n\n");
}

export function parseQuestionLines(text) {
  return [...new Set(String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
}
