import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCandidateSource, isOmpCompatible } from "../dist/candidates.js";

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

function discoveryFixture(t, externalEnabled) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "skill-hints-"));
  const homeVariable = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previousHome = process.env[homeVariable];
  process.env[homeVariable] = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env[homeVariable];
    else process.env[homeVariable] = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const project = path.join(home, "project");
  const cwd = path.join(project, "nested");
  fs.mkdirSync(cwd, { recursive: true });
  const description = "Example instructions";
  const loadCalls = [];
  const host = {
    pi: {
      getActiveSkills: () => [{ name: "active", description, filePath: path.join(home, "active", "SKILL.md") }],
      loadSkillsFromDir: ({ dir }) => {
        loadCalls.push(dir);
        return {
          skills: fs.readdirSync(dir).flatMap(name => {
            const filePath = path.join(dir, name, "SKILL.md");
            return fs.existsSync(filePath) ? [{ name, description, filePath }] : [];
          }),
        };
      },
    },
  };
  const source = externalEnabled === undefined ? createCandidateSource(host) : createCandidateSource(host, externalEnabled);
  return { home, project, cwd, source, loadCalls, claude: path.join(home, ".claude", "skills") };
}

function writeSkill(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), skill("description: Example instructions"));
}

test("keeps discovery order when candidate names repeat within a batch", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "skill-order-"));
  const homeVariable = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previousHome = process.env[homeVariable];
  process.env[homeVariable] = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env[homeVariable];
    else process.env[homeVariable] = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const cwd = path.join(home, "project");
  const dir = path.join(cwd, ".agents", "skills");
  const incompatible = path.join(dir, "first");
  const preferred = path.join(dir, "second");
  const duplicate = path.join(dir, "third");
  for (const item of [incompatible, preferred, duplicate]) writeSkill(item);
  fs.writeFileSync(path.join(incompatible, "SKILL.md"), skill("compatibility: Claude Code"));
  const host = { pi: {
    getActiveSkills: () => [],
    loadSkillsFromDir: () => ({ skills: [incompatible, preferred, duplicate].map(file => ({
      name: "shared", description: "Example instructions", filePath: path.join(file, "SKILL.md"),
    })) }),
  } };
  const candidates = await createCandidateSource(host, () => true).list(cwd);
  assert.equal(candidates.get("shared")?.filePath, path.join(preferred, "SKILL.md"));
});

test("keeps active skills and readable folders, then retries incomplete external scans", async t => {
  const { project, cwd, source, claude } = discoveryFixture(t, () => true);
  const blockedProject = path.join(cwd, ".agents", "skills");
  const blockedClaude = path.join(claude, "blocked");
  writeSkill(path.join(blockedProject, "nested-project"));
  writeSkill(path.join(project, ".agents", "skills", "outer-project"));
  writeSkill(path.join(blockedClaude, "blocked-claude"));
  writeSkill(path.join(claude, "readable", "readable-claude"));

  const readdir = fs.promises.readdir;
  let blocked = true;
  t.mock.method(fs.promises, "readdir", async (dir, options) => {
    if (blocked && (dir === blockedProject || dir === blockedClaude)) {
      throw Object.assign(new Error(`Permission denied: ${dir}`), { code: "EACCES" });
    }
    return readdir(dir, options);
  });

  const partial = await source.list(cwd);
  assert.deepEqual([...partial.keys()].sort(), ["active", "outer-project", "readable-claude"]);
  assert.equal(partial.get("active").ref, "skill://active");

  blocked = false;
  const complete = await source.list(cwd);
  assert.deepEqual([...complete.keys()].sort(), [
    "active", "blocked-claude", "nested-project", "outer-project", "readable-claude",
  ]);
});

test("descends into a linked Claude group containing only a linked skill", async t => {
  const { home, cwd, source, claude } = discoveryFixture(t, () => true);
  const group = path.join(home, "group");
  const target = path.join(home, "skill-target");
  const linkedGroup = path.join(claude, "linked-group");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  writeSkill(target);
  fs.mkdirSync(group);
  fs.mkdirSync(claude, { recursive: true });
  try {
    fs.symlinkSync(target, path.join(group, "linked-skill"), linkType);
    fs.symlinkSync(group, linkedGroup, linkType);
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(error.code)) throw error;
    t.skip("Creating directory links requires privileges on this Windows host");
    return;
  }

  const candidates = await source.list(cwd);
  assert.equal(candidates.get("linked-skill")?.filePath, path.join(linkedGroup, "linked-skill", "SKILL.md"));
});

test("defaults to active skills only and never loads external directories", async t => {
  const { project, cwd, source, claude, loadCalls } = discoveryFixture(t);
  writeSkill(path.join(project, ".agents", "skills", "outer-project"));
  writeSkill(path.join(claude, "readable", "readable-claude"));

  const candidates = await source.list(cwd);
  assert.deepEqual([...candidates.keys()], ["active"]);
  assert.equal(candidates.get("active").ref, "skill://active");
  assert.deepEqual(loadCalls, []);
});

test("re-evaluates the external-skill getter on every list", async t => {
  let enabled = false;
  const { project, cwd, source, loadCalls } = discoveryFixture(t, () => enabled);
  writeSkill(path.join(project, ".agents", "skills", "outer-project"));

  assert.deepEqual([...(await source.list(cwd)).keys()], ["active"]);
  assert.deepEqual(loadCalls, []);

  enabled = true;
  const external = await source.list(cwd);
  assert.deepEqual([...external.keys()].sort(), ["active", "outer-project"]);
  assert.ok(loadCalls.length > 0);

  enabled = false;
  const callsWhileEnabled = loadCalls.length;
  assert.deepEqual([...(await source.list(cwd)).keys()], ["active"]);
  assert.equal(loadCalls.length, callsWhileEnabled);
});
