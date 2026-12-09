import test from "node:test";
import assert from "node:assert/strict";

import {
  classifySubmissionRequest,
  isSubmissionTabActive
} from "../submission-policy.mjs";

test("tab activity is evaluated independently from page visibility", () => {
  assert.equal(isSubmissionTabActive({ active: true }), true);
});

test("Kimi Connect chat request confirms submission without plain question text", () => {
  assert.equal(classifySubmissionRequest({
    platform: "kimi",
    url: "https://www.kimi.com/apiv2/kimi.gateway.chat.v1.ChatService/Chat",
    method: "POST",
    contentType: "application/connect+json",
    configuredCompletionUrl: true,
    questionMatched: false
  }), "configured_kimi_connect_request");
});

test("unmatched non-chat Kimi requests are not accepted", () => {
  assert.equal(classifySubmissionRequest({
    platform: "kimi",
    url: "https://www.kimi.com/apiv2/kimi.gateway.feed.v1.FeedService/ListFeeds",
    method: "POST",
    contentType: "application/connect+json",
    configuredCompletionUrl: false,
    questionMatched: false
  }), null);
});
