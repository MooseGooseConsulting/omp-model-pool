import assert from "node:assert/strict";
import test from "node:test";
import { buildDigest } from "../dist/digest.js";

function message(id, role, content) {
  return { type: "message", id, message: { role, content } };
}

function text(text) {
  return { type: "text", text };
}

function call(id, name, intent) {
  return { type: "toolCall", id, name, intent, arguments: { path: "secret argument" } };
}

test("nothing before the current prompt yields no digest", () => {
  const prompt = "Merge these PDFs.";
  assert.equal(buildDigest([], 0, prompt), undefined);
  assert.equal(buildDigest([
    message("prompt", "user", [text(prompt)]),
    { type: "custom_message", id: "hint", customType: "skill-hint" },
  ], 0, prompt), undefined);
});

test("a matching trailing prompt is omitted but an earlier identical user message is kept", () => {
  const prompt = "Continue, please.";
  const previous = [message("prior", "user", prompt), message("reply", "assistant", [text("I'll wait here.")])];
  const expected = "User: Continue, please.\nAssistant said: I'll wait here.";
  assert.equal(buildDigest(previous, 0, prompt), expected);
  assert.equal(buildDigest([...previous, message("current", "user", [text(` ${prompt}\n`)])], 0, prompt), expected);
});

test("the digest keeps two earlier users and only the latest assistant turn in order", () => {
  const userHead = "Find the PDFs ".padEnd(300, "u");
  const replyTail = "r".repeat(376) + " Shall I merge them now?";
  const entries = [
    message("old-user", "user", "An older topic"),
    message("first-user", "user", [text(` ${userHead}not in digest\n`)]),
    message("old-reply", "assistant", [call("old-tool", "search", "Stale intent"), text("Stale reply")]),
    message("second-user", "user", "Use\n the signed\tversions."),
    message("first-step", "assistant", [call("search", "find", "Searching\t signed PDFs"), text("Intermediate text")]),
    message("tool-result", "toolResult", "secret result"),
    message("second-step", "assistant", [call("read", "read"), { type: "thinking", thinking: "secret thoughts" }]),
    message("developer", "developer", "secret developer instruction"),
    message("reply", "assistant", [text(`Discard this prefix ${replyTail}`)]),
    message("current", "user", "Yes, do that."),
  ];
  assert.equal(buildDigest(entries, 0, "Yes, do that."), [
    `User: ${userHead}`,
    "User: Use the signed versions.",
    "Assistant did:",
    "find: Searching signed PDFs",
    "read",
    `Assistant said: ${replyTail}`,
  ].join("\n"));
});

test("entries before the transcript context boundary are not included", () => {
  const entries = [
    message("old-user", "user", "Old topic"),
    message("old-reply", "assistant", [text("Old reply"), call("old-tool", "read")]),
    message("recent-user", "user", [text("Current topic")]),
    message("recent-reply", "assistant", [text("Recent reply")]),
  ];
  assert.equal(buildDigest(entries, 2, "Continue."), "User: Current topic\nAssistant said: Recent reply");
  assert.equal(buildDigest(entries, entries.length, "Continue."), undefined);
});

test("the cap drops the oldest digest lines and retains only the last 12 tool calls", () => {
  const toolCalls = Array.from({ length: 14 }, (_, i) => call(`id-${i}`, `tool-${i}`, "x".repeat(130)));
  const digest = buildDigest([
    message("old-user", "user", "oldest".padEnd(300, "a")),
    message("recent-user", "user", "latest".padEnd(300, "b")),
    message("tools", "assistant", toolCalls.slice(0, 7)),
    message("reply", "assistant", [...toolCalls.slice(7), text("r".repeat(400))]),
  ], 0, "Continue.");
  assert.ok(digest.length <= 2500);
  assert.deepEqual(digest.split("\n"), [
    `User: ${"latest".padEnd(300, "b")}`,
    "Assistant did:",
    ...toolCalls.slice(-12).map(({ name, intent }) => `${name}: ${intent}`),
    `Assistant said: ${"r".repeat(400)}`,
  ]);
});

test("one oversized tool intent cannot exceed the cap", () => {
  const digest = buildDigest([
    message("tools", "assistant", [call("recent", "read", "x".repeat(4000))]),
  ], 0, "Continue.");
  assert.equal(digest.length, 2500);
  assert.match(digest, /^Assistant did:\nread: x+$/);
});
