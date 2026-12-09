import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveHistoryPlatforms,
  resolveGroupedTaskStatus,
  resolveTaskGroupPlatforms,
  historyChildStatus,
  retryableHistoryPlatforms
} from "../history-platforms.mjs";

const originalPlatforms = ["doubao", "yuanbao", "deepseek", "wenxin"];

test("single-platform retry preserves the original task group", () => {
  assert.deepEqual(
    resolveTaskGroupPlatforms(originalPlatforms, ["wenxin"]),
    originalPlatforms
  );
});

test("history platforms never shrink after a single-platform retry", () => {
  assert.deepEqual(resolveHistoryPlatforms({
    previousPlatforms: originalPlatforms,
    taskGroupPlatforms: ["wenxin"],
    childPlatforms: originalPlatforms,
    currentPlatform: "wenxin"
  }), originalPlatforms);
});

test("hidden child results repair a previously truncated platform list", () => {
  assert.deepEqual(resolveHistoryPlatforms({
    previousPlatforms: ["wenxin"],
    taskGroupPlatforms: ["wenxin"],
    childPlatforms: originalPlatforms,
    currentPlatform: "wenxin"
  }), originalPlatforms);
});

test("grouped task is queued while every unfinished child is queued", () => {
  assert.equal(resolveGroupedTaskStatus(["queued", "queued"]), "queued");
  assert.equal(
    resolveGroupedTaskStatus(["failed", "queued", "success"]),
    "queued"
  );
});

test("grouped task is running only when a child is actually running", () => {
  assert.equal(
    resolveGroupedTaskStatus(["queued", "running", "failed"]),
    "running"
  );
});

test("grouped task preserves terminal and login states", () => {
  assert.equal(resolveGroupedTaskStatus(["success", "success"]), "success");
  assert.equal(resolveGroupedTaskStatus(["failed", "success"]), "failed");
  assert.equal(
    resolveGroupedTaskStatus(["waiting_login", "failed"]),
    "waiting_login"
  );
});

test("missing DeepSeek and Qianwen tasks are unstarted, never fictitiously queued", () => {
  const entry = {
    platforms: ["doubao", "yuanbao", "deepseek", "qianwen"],
    children: { doubao: { status: "success" }, yuanbao: { status: "success" } }
  };
  assert.equal(historyChildStatus(entry, "deepseek"), "idle");
  assert.equal(resolveGroupedTaskStatus(entry.platforms.map((platform) =>
    historyChildStatus(entry, platform))), "idle");
  assert.deepEqual(retryableHistoryPlatforms(entry), ["deepseek", "qianwen"]);
  entry.children.deepseek = { status: "queued" };
  assert.equal(resolveGroupedTaskStatus(entry.platforms.map((platform) =>
    historyChildStatus(entry, platform))), "queued");
  assert.deepEqual(retryableHistoryPlatforms(entry), ["qianwen"]);
});
