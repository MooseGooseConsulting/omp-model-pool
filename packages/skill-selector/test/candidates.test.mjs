import assert from "node:assert/strict";
import { test } from "node:test";
import { isOmpCompatible } from "../dist/candidates.js";

function skill(frontmatter) {
  return `---\nname: example\n${frontmatter}\n---\n# Instructions\n`;
}

test("rejects nonempty declarations that only name other hosts", () => {
  assert.equal(isOmpCompatible(skill('compatibility: "Cowork in the Claude desktop app"')), false);
  assert.equal(isOmpCompatible(skill("compatibility: Claude Code # OMP is not a declared host")), false);
  assert.equal(isOmpCompatible(skill("compatibility: companion desktop app")), false);
});

test("accepts either spelling of OMP, regardless of case or line endings", () => {
  assert.equal(isOmpCompatible(skill("compatibility: 'Claude Code, oMp'")), true);
  assert.equal(isOmpCompatible(`\uFEFF${skill('compatibility: "Works with OH-MY-PI"').replaceAll("\n", "\r\n")}`), true);
});

test("accepts missing and empty declarations", () => {
  assert.equal(isOmpCompatible(skill("description: Runs anywhere")), true);
  assert.equal(isOmpCompatible(skill("compatibility: # No host restriction")), true);
  assert.equal(isOmpCompatible(skill('compatibility: "  "')), true);
});

test("ignores compatibility-like keys outside top-level frontmatter", () => {
  assert.equal(isOmpCompatible(skill("metadata:\n  compatibility: Claude Code")), true);
  assert.equal(isOmpCompatible(`${skill("description: Runs anywhere")}compatibility: Claude Code`), true);
  assert.equal(isOmpCompatible(`# Example\n${skill("compatibility: Claude Code")}`), true);
});

test("reads multiline compatibility without consuming the next field", () => {
  assert.equal(isOmpCompatible(skill("compatibility: >-\n  Cowork desktop only\ndescription: A skill about OMP")), false);
  assert.equal(isOmpCompatible(skill("compatibility: |\n  Claude Code\n\n  and OMP")), true);
});
