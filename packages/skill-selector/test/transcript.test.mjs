import assert from "node:assert/strict";
import test from "node:test";
import { lostSkills, scanTranscript, skillBody, skillFiles } from "../dist/transcript.js";

const catalog = new Map([
  ["pdf", { name: "pdf", description: "Merge PDFs", filePath: "~/Skills/PDF/SKILL.md", ref: "skill://pdf" }],
  ["images", { name: "images", description: "Edit images", filePath: "C:\\Skills\\Images\\SKILL.md", ref: "skill://images" }],
]);

function readCall(id, path) {
  return { type: "message", id, message: { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path } }] } };
}

function readResult(toolCallId, isError = false) {
  return { type: "message", id: `${toolCallId}-result`, message: { role: "toolResult", toolCallId, toolName: "read", isError } };
}

function note(id, customType, ...names) {
  return { type: "custom_message", id, customType, details: { skills: names.map(name => ({ name })) } };
}

function compaction(firstKeptEntryId) {
  return { type: "compaction", id: "compaction", firstKeptEntryId };
}

test("skill body references accept line selectors and reject resources", () => {
  const files = skillFiles(catalog);
  for (const ref of ["skill://pdf", "skill://pdf/SKILL.md", "skill://pdf/SKILL.md:raw:1-40", "skill://pdf:5-16,960-973", "~/skills/pdf/skill.md:raw:1-40"]) {
    assert.equal(skillBody(ref, files), "pdf", ref);
  }
  assert.equal(skillBody("c:/SKILLS/images/skill.md:5-16,960-973", files), "images");
  for (const ref of ["skill://pdf/references/SKILL.md", "skill://pdf/example.md:1-3", "~/skills/pdf/example.md", "C:\\Skills\\Images\\assets\\SKILL.md"]) {
    assert.equal(skillBody(ref, files), undefined, ref);
  }
});

test("the latest compaction governs the context start", () => {
  const call = readCall("read-pdf", "skill://pdf");
  const result = readResult("read-pdf");
  assert.equal(scanTranscript([call, result], catalog).contextStart, 0);
  assert.equal(scanTranscript([call, result, compaction(result.id)], catalog).contextStart, 1);
  assert.equal(scanTranscript([call, result, compaction("missing")], catalog).contextStart, 2);
});

test("failed reads do not count as loads", () => {
  const { touches } = scanTranscript([
    readCall("failed", "skill://pdf"), readResult("failed", true),
    readCall("success", "skill://images"), readResult("success"),
  ], catalog);
  assert.deepEqual(touches, [{ kind: "load", name: "images", index: 3 }]);
});

test("compaction reports earlier loads unless re-read or already noted after the boundary", () => {
  const scan = scanTranscript([
    readCall("old-pdf", "skill://pdf"), readResult("old-pdf"),
    readCall("old-images", "skill://images"), readResult("old-images"),
    readCall("old-notes", "skill://notes"), readResult("old-notes"),
    note("kept-hint", "skill-hint", "pdf"),
    readCall("new-images", "skill://images"), readResult("new-images"),
    note("kept-note", "skill-compaction-note", "notes"),
    compaction("kept-hint"),
  ], catalog);
  assert.deepEqual(lostSkills(scan, "kept-hint", "compaction"), { gone: ["pdf"], stillInContext: ["images"] });
  assert.deepEqual(lostSkills(scan, "missing", "compaction"), { gone: ["pdf", "images", "notes"], stillInContext: [] });
});
