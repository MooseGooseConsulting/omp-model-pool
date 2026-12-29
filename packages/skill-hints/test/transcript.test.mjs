import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import { externalSkillPath, lostSkills, scanTranscript, skillBody, skillFiles } from "../dist/transcript.js";

const cwd = process.cwd();

const catalog = new Map([
  ["pdf", { name: "pdf", description: "Merge PDFs", filePath: "~/Skills/PDF/SKILL.md", ref: "skill://pdf" }],
  ["images", { name: "images", description: "Edit images", filePath: "C:\\Skills\\Images\\SKILL.md", ref: "skill://images" }],
]);

test("externalSkillPath redirects external skill reads and preserves selectors", () => {
  const directory = path.resolve(cwd, "skills", "external");
  const filePath = path.join(directory, "SKILL.md");
  const external = { name: "external", description: "External instructions", filePath, ref: `${filePath}:raw` };
  const skills = new Map(catalog).set("external", external);
  assert.equal(externalSkillPath("skill://external", skills), `${filePath}:raw`);
  assert.equal(externalSkillPath("skill://external:raw:1-40", skills), `${filePath}:raw:1-40`);
  assert.equal(externalSkillPath("skill://external:5-16,960-973", skills), `${filePath}:5-16,960-973`);
  assert.equal(externalSkillPath("skill://external/SKILL.md", skills), `${filePath}:raw`);
  const guide = path.join(directory, "references", "guide.md");
  assert.equal(externalSkillPath("skill://external/references/guide.md", skills), guide);
  assert.equal(externalSkillPath("skill://external/references/guide.md:1-4", skills), `${guide}:1-4`);
  assert.equal(externalSkillPath("skill://external/../external-other/guide.md", skills), undefined);
  assert.equal(externalSkillPath(`skill://external/${guide}`, skills), undefined);
  assert.equal(externalSkillPath("skill://external/quick%20start.md", skills), path.join(directory, "quick start.md"));
  const namespaced = new Map(skills).set("external/pdf", { ...external, name: "external/pdf", ref: "skill://external/pdf" });
  assert.equal(externalSkillPath("skill://external/pdf", namespaced), undefined);
  assert.equal(externalSkillPath("skill://pdf/SKILL.md:raw", skills), undefined);
  assert.equal(externalSkillPath("skill://unknown", skills), undefined);
  assert.equal(externalSkillPath("skill://namespace/external", skills), undefined);
});

test("a skill whose name contains a slash is found by the longest catalog name", () => {
  const directory = path.resolve(cwd, "skills", "docs-pdf");
  const filePath = path.join(directory, "SKILL.md");
  const names = new Map(catalog).set("docs/pdf", { name: "docs/pdf", description: "Docs PDFs", filePath, ref: `${filePath}:raw` });
  const files = skillFiles(names, cwd);

  // The namespaced skill itself, with and without SKILL.md and a selector.
  for (const ref of ["skill://docs/pdf", "skill://docs/pdf/SKILL.md", "skill://docs/pdf:raw", "skill://docs/pdf/SKILL.md:1-20"]) {
    assert.equal(skillBody(ref, files, cwd), "docs/pdf", ref);
  }
  // A plain name is unchanged. A plain name outside the catalog (a hidden skill, say) is still a skill read,
  // as it was before namespaced names were handled.
  assert.equal(skillBody("skill://pdf", files, cwd), "pdf");
  assert.equal(skillBody("skill://docs", files, cwd), "docs");
  assert.equal(skillBody("skill://hidden-skill", files, cwd), "hidden-skill");
  assert.equal(skillBody("skill://hidden-skill/notes.md", files, cwd), undefined);
  // A file inside a skill is not a load of the skill, but it still resolves to the skill for a redirect.
  assert.equal(skillBody("skill://pdf/forms.md", files, cwd), undefined);
  assert.equal(skillBody("skill://docs/pdf/forms.md", files, cwd), undefined);

  const entries = [readCall("namespaced", "skill://docs/pdf"), readResult("namespaced"), readCall("inside", "skill://pdf/forms.md"), readResult("inside")];
  assert.deepEqual(scanTranscript(entries, names, cwd).touches, [{ kind: "load", name: "docs/pdf", index: 1 }]);

  // Redirects: the longest name wins, and a file inside a skill still maps to that skill's folder.
  const external = new Map(names);
  assert.equal(externalSkillPath("skill://docs/pdf", external), `${filePath}:raw`);
  assert.equal(externalSkillPath("skill://docs/pdf/forms.md", external), path.join(directory, "forms.md"));
  const plain = { name: "pdf", description: "PDFs", filePath: path.join(cwd, "skills", "pdf", "SKILL.md"), ref: "skill://pdf" };
  assert.equal(externalSkillPath("skill://pdf/forms.md", new Map(external).set("pdf", { ...plain, ref: plain.filePath + ":raw" })), path.join(cwd, "skills", "pdf", "forms.md"));
});

test("a skill read is still seen after the skill leaves the catalog, when a hint named it", () => {
  const hint = { type: "custom_message", id: "hint", customType: "skill-hint", details: { skills: [{ name: "gone/skill" }] } };
  const { touches } = scanTranscript([hint, readCall("gone", "skill://gone/skill"), readResult("gone")], new Map(), cwd);
  assert.deepEqual(touches, [{ kind: "hint", name: "gone/skill", index: 0 }, { kind: "load", name: "gone/skill", index: 2 }]);
});

function readCall(id, path) {
  return { type: "message", id, message: { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path } }] } };
}

function readResult(toolCallId, isError = false) {
  return { type: "message", id: `${toolCallId}-result`, message: { role: "toolResult", toolCallId, toolName: "read", isError } };
}

function note(id, customType, ...names) {
  return { type: "custom_message", id, customType, details: { skills: names.map(name => ({ name })) } };
}

function compaction(firstKeptEntryId, id = "compaction") {
  return { type: "compaction", id, firstKeptEntryId };
}

const reset = { type: "reset_boundary", id: "reset" };

test("skill body references accept line ranges and reject resources", () => {
  const files = skillFiles(catalog, cwd, "win32");
  for (const ref of ["skill://pdf", "skill://pdf/SKILL.md", "skill://pdf/SKILL.md:raw:1-40", "skill://pdf:5-16,960-973", "~/skills/pdf/skill.md:raw:1-40"]) {
    assert.equal(skillBody(ref, files, cwd, "win32"), "pdf", ref);
  }
  assert.equal(skillBody("c:/SKILLS/images/skill.md:5-16,960-973", files, cwd, "win32"), "images");
  for (const ref of ["skill://pdf/references/SKILL.md", "skill://pdf/example.md:1-3", "~/skills/pdf/example.md", "C:\\Skills\\Images\\assets\\SKILL.md"]) {
    assert.equal(skillBody(ref, files, cwd, "win32"), undefined, ref);
  }
});

test("relative skill reads resolve from the agent's working directory", () => {
  const agentCwd = path.join(cwd, "agent-workspace");
  const ref = ".agents/skills/local/SKILL.md";
  const localCatalog = new Map([
    ["local", { name: "local", description: "Local skill", filePath: path.join(agentCwd, ref), ref: "skill://local" }],
  ]);
  const entries = [readCall("local", ref), readResult("local")];
  assert.deepEqual(scanTranscript(entries, localCatalog, agentCwd).touches, [{ kind: "load", name: "local", index: 1 }]);
  assert.deepEqual(scanTranscript(entries, localCatalog, cwd).touches, []);
});

test("a read of a suggested path counts when the skill is missing from a later scan", () => {
  const ref = "C:\\Skills\\Gone\\SKILL.md:raw";
  const hint = { type: "custom_message", id: "hint", customType: "skill-hint", details: { skills: [{ name: "gone", ref }] } };
  const scan = scanTranscript([hint, readCall("gone", ref), readResult("gone")], new Map(), cwd, "win32");
  assert.deepEqual(scan.touches, [{ kind: "hint", name: "gone", index: 0 }, { kind: "load", name: "gone", index: 2 }]);
  assert.equal(scan.refs.get("gone"), ref);
});

test("skill paths only fold case on Windows", () => {
  const upper = "/Skills/PDF/SKILL.md";
  const lower = "/Skills/pdf/SKILL.md";
  const caseCatalog = new Map([
    ["upper", { ...catalog.get("pdf"), name: "upper", filePath: upper }],
    ["lower", { ...catalog.get("pdf"), name: "lower", filePath: lower }],
  ]);
  const entries = [
    readCall("upper", upper), readResult("upper"),
    readCall("lower", lower), readResult("lower"),
    compaction("compaction"),
  ];
  assert.deepEqual(lostSkills(scanTranscript(entries, caseCatalog, cwd, "linux"), "compaction", "compaction").gone, ["upper", "lower"]);
  assert.deepEqual(lostSkills(scanTranscript(entries, caseCatalog, cwd, "win32"), "compaction", "compaction").gone, ["lower"]);
});

test("the latest compaction governs the context start", () => {
  const call = readCall("read-pdf", "skill://pdf");
  const result = readResult("read-pdf");
  assert.equal(scanTranscript([call, result], catalog, cwd).contextStart, 0);
  // Two distinct compactions: the later one wins, whichever entry it keeps.
  assert.equal(scanTranscript([call, result, compaction(result.id, "first"), compaction(call.id, "latest")], catalog, cwd).contextStart, 0);
  assert.equal(scanTranscript([call, result, compaction(call.id, "first"), compaction(result.id, "latest")], catalog, cwd).contextStart, 1);
  assert.equal(scanTranscript([call, result, compaction("missing")], catalog, cwd).contextStart, 2);
});

test("failed reads do not count as loads", () => {
  const { touches } = scanTranscript([
    readCall("failed", "skill://pdf"), readResult("failed", true),
    readCall("success", "skill://images"), readResult("success"),
  ], catalog, cwd);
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
  ], catalog, cwd);
  assert.deepEqual(lostSkills(scan, "kept-hint", "compaction"), { gone: ["pdf"], stillInContext: ["images"], unreadHints: [] });
  assert.deepEqual(lostSkills(scan, "missing", "compaction"), { gone: ["pdf", "images", "notes"], stillInContext: [], unreadHints: [] });
});

test("a reset starts a fresh context after a prior compaction", () => {
  const entries = [
    readCall("old-pdf", "skill://pdf"), readResult("old-pdf"),
    compaction("old-pdf"),
    reset,
  ];
  assert.equal(scanTranscript(entries, catalog, cwd).contextStart, 4);
  assert.equal(scanTranscript([...entries, note("new-hint", "skill-hint", "pdf")], catalog, cwd).contextStart, 4);
});

test("a later compaction cannot keep pre-reset entries or report them lost", () => {
  const entries = [
    readCall("old-pdf", "skill://pdf"), readResult("old-pdf"),
    note("old-hint", "skill-hint", "notes"),
    reset,
    readCall("new-images", "skill://images"), readResult("new-images"),
    note("kept-hint", "skill-hint", "pdf"),
  ];
  const overlapping = scanTranscript([...entries, compaction("old-pdf")], catalog, cwd);
  assert.equal(overlapping.contextStart, 4);
  assert.deepEqual(lostSkills(overlapping, "old-pdf", "compaction"), {
    gone: [], stillInContext: ["images"], unreadHints: [],
  });
  const postReset = scanTranscript([...entries, compaction("kept-hint")], catalog, cwd);
  assert.equal(postReset.contextStart, 6);
  assert.deepEqual(lostSkills(postReset, "kept-hint", "compaction"), {
    gone: ["images"], stillInContext: [], unreadHints: [],
  });
});

test("a later compaction reports a previously lost skill again only if its note is removed", () => {
  const entries = [
    readCall("old-pdf", "skill://pdf"), readResult("old-pdf"),
    readCall("old-images", "skill://images"), readResult("old-images"),
    note("first-boundary", "skill-hint", "pdf"),
    compaction("first-boundary", "first"),
  ];
  assert.deepEqual(lostSkills(scanTranscript(entries, catalog, cwd), "first-boundary", "first"), {
    gone: ["pdf", "images"], stillInContext: [], unreadHints: [],
  });

  entries.push(note("pdf-note", "skill-compaction-note", "pdf"), note("later", "skill-hint", "pdf"));
  assert.deepEqual(lostSkills(scanTranscript([...entries, compaction("pdf-note", "second")], catalog, cwd), "pdf-note", "second"), {
    gone: [], stillInContext: [], unreadHints: [],
  });
  assert.deepEqual(lostSkills(scanTranscript([...entries, compaction("later", "second")], catalog, cwd), "later", "second"), {
    gone: ["pdf"], stillInContext: [], unreadHints: [],
  });
});

test("a second compaction preserves the states of removed note items", () => {
  const entries = [
    note("old-hint", "skill-hint", "pdf", "loaded"),
    readCall("old-images", "skill://images"), readResult("old-images"),
    note("first-boundary", "skill-hint", "other"),
    compaction("first-boundary", "first"),
    {
      type: "custom_message",
      id: "first-note",
      customType: "skill-compaction-note",
      details: { skills: [
        { name: "pdf", ref: "skill://pdf", state: "suggested" },
        { name: "loaded", ref: "skill://loaded", state: "suggested" },
        { name: "images", ref: "skill://images", state: "read" },
        { name: "legacy", ref: "skill://legacy" },
      ] },
    },
    readCall("later-load", "skill://loaded"), readResult("later-load"),
    note("second-boundary", "skill-hint", "other"),
    compaction("second-boundary", "second"),
  ];
  assert.deepEqual(lostSkills(scanTranscript(entries, catalog, cwd), "second-boundary", "second"), {
    gone: ["images", "legacy", "loaded"], stillInContext: [], unreadHints: ["pdf"],
  });
});

test("compaction reports only removed unread hints with no surviving hint or note", () => {
  const scan = scanTranscript([
    note("old-hint", "skill-hint", "unread", "pdf", "images", "repeated", "noted", "failed"),
    readCall("old-pdf", "skill://pdf"), readResult("old-pdf"),
    readCall("failed-read", "skill://failed"), readResult("failed-read", true),
    note("repeated-hint", "skill-hint", "repeated"),
    note("kept-note", "skill-compaction-note", "noted"),
    readCall("kept-images", "skill://images"), readResult("kept-images"),
    compaction("repeated-hint"),
  ], catalog, cwd);
  assert.deepEqual(lostSkills(scan, "repeated-hint", "compaction"), {
    gone: ["pdf"], stillInContext: ["images"], unreadHints: ["unread", "failed"],
  });
});
