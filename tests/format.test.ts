import assert from "node:assert/strict";
import { test } from "node:test";
import { clipText, recipientGroups, recipientNames, wrapTitle } from "../client/format";

test("Paseo keeps numbered recipients distinct even when their prefix is another member", () => {
  const roster = ["review", "review-1", "review-2"].map((name) => ({ name }));
  const recipients = ["review-1", "review-2"];
  assert.deepEqual(recipientNames(recipients, recipientGroups("paseo", roster)), ["review-1", "review-2"]);
});

test("Antigravity still groups recipients only when the entire group is addressed", () => {
  const groups = recipientGroups("agy", [{ name: "review-1" }, { name: "review-2" }]);
  assert.deepEqual(recipientNames(["review-1", "review-2"], groups), ["review"]);
  assert.deepEqual(recipientNames(["author", "review-2"], groups), ["author", "review-2"]);
});

test("hive titles wrap and clip by width, in Latin and Chinese", () => {
  assert.deepEqual(wrapTitle("Text toolkit", 12), ["Text toolkit"]);
  assert.deepEqual(wrapTitle("Command line and docs", 12), ["Command line", "and docs"]);
  assert.deepEqual(wrapTitle("One two three four five six", 9), ["One two", "thre…"]);
  assert.deepEqual(wrapTitle("原文核验与精读总结", 12), ["原文核验与精读", "总结"]);
  assert.deepEqual(wrapTitle("前序筛选与大组摸底（已完成）", 12), ["前序筛选与大组", "摸底（已完成）"]);
  assert.deepEqual(wrapTitle("Opus medium 代表作全文精读（已完成）", 12), ["Opus medium", "代表作全文精…"]);
  assert.deepEqual(wrapTitle("", 12), []);
  assert.equal(clipText("Text toolkit", 12), "Text toolkit");
  assert.equal(clipText("Command line", 9), "Command…");
  assert.equal(clipText("前序筛选与大组摸底", 9), "前序筛选与…");
});
