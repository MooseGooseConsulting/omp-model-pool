import assert from "node:assert/strict";
import test from "node:test";
import { buildDigest, DEFAULT_MAX_DIGEST_CHARS } from "../dist/digest.js";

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
  assert.equal(buildDigest([message("prior", "user", "Hello")], 0, prompt, 0), undefined);
});

test("a matching trailing prompt is omitted but an earlier identical user message is kept", () => {
  const prompt = "Continue, please.";
  const previous = [message("prior", "user", prompt), message("reply", "assistant", [text("I'll wait here.")])];
  const expected = "User: Continue, please.\nAssistant said: I'll wait here.";
  assert.equal(buildDigest(previous, 0, prompt), expected);
  assert.equal(buildDigest([...previous, message("current", "user", [text(` ${prompt}\n`)])], 0, prompt), expected);
});

test("the expanded digest keeps multiple prior turns with assistant replies and tool intents in order", () => {
  assert.equal(DEFAULT_MAX_DIGEST_CHARS, 12_000);
  const entries = [
    message("u1", "user", "First topic"),
    message("a1", "assistant", [call("t1", "search", "Look up docs"), text("First reply")]),
    message("u2", "user", "Use\n the signed\tversions."),
    message("a2-1", "assistant", [call("t2", "find", "Searching\t signed PDFs"), text("Intermediate text")]),
    message("tr", "toolResult", "secret result"),
    message("a2-2", "assistant", [call("t3", "read"), { type: "thinking", thinking: "secret thoughts" }]),
    message("dev", "developer", "secret developer instruction"),
    message("a2-3", "assistant", [text("Final reply before current prompt")]),
    message("current", "user", "Yes, do that."),
  ];
  assert.equal(buildDigest(entries, 0, "Yes, do that."), [
    "User: First topic",
    "Assistant did:",
    "search: Look up docs",
    "Assistant said: First reply",
    "User: Use the signed versions.",
    "Assistant did:",
    "find: Searching signed PDFs",
    "read",
    "Assistant said: Final reply before current prompt",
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

test("the cap drops oldest lines first, preserves Assistant did heading, and retains at most 12 latest tool calls", () => {
  const toolCalls = Array.from({ length: 14 }, (_, i) => call(`id-${i}`, `tool-${i}`, "x".repeat(130)));
  const digest = buildDigest([
    message("old-user", "user", "oldest".padEnd(400, "a")),
    message("recent-user", "user", "latest".padEnd(400, "b")),
    message("tools", "assistant", toolCalls.slice(0, 7)),
    message("reply", "assistant", [...toolCalls.slice(7), text("r".repeat(400))]),
  ], 0, "Continue.", 2500);
  assert.ok(digest.length <= 2500);
  assert.ok(digest.includes("Assistant did:"));
  assert.ok(digest.includes("tool-13:"));
  assert.ok(!digest.includes("tool-0:"));
  assert.ok(!digest.includes("oldest"));
});

test("one oversized tool intent cannot exceed the cap", () => {
  const digest = buildDigest([
    message("tools", "assistant", [call("recent", "read", "x".repeat(4000))]),
  ], 0, "Continue.", 2500);
  assert.equal(digest.length, 2500);
  assert.match(digest, /^Assistant did:\nread: x+$/);
});

test("expanded digest enforces 8-turn limit, 4 older tool intents, 1500-char user middle-clip, and 1500-char assistant tail-clip", () => {
  const entries = [];
  for (let i = 0; i < 10; i++) {
    entries.push(message(`u${i}`, "user", i === 9 ? `${"H".repeat(1200)}OMIT_ME${"T".repeat(600)}` : `Turn ${i}`));
    const tools = Array.from({ length: 6 }, (_, k) => call(`t${i}-${k}`, `tool-${i}-${k}`));
    entries.push(message(`a${i}`, "assistant", [...tools, text(i === 9 ? `PREFIX_DROP${"R".repeat(1600)}` : `Reply ${i}`)]));
  }
  const digest = buildDigest(entries, 0, "Next prompt");
  assert.ok(!digest.includes("Turn 0") && !digest.includes("Turn 1"), "drops turns older than MAX_TURNS=8");
  assert.ok(digest.includes("Turn 2"), "keeps 8th-most-recent turn");
  assert.ok(!digest.includes("tool-2-0") && digest.includes("tool-2-5"), "caps older turns at 4 tool intents");
  assert.ok(!digest.includes("OMIT_ME") && digest.includes(" [...] "), "middle-clips long user turns");
  assert.ok(!digest.includes("PREFIX_DROP"), "tail-clips long assistant replies");
});
