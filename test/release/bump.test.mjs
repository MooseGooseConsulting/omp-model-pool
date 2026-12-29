import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  bumpKind, changelogSection, changelogWith, lockWithVersion, nextVersion, parseTitle, samePackageExceptVersion, withVersion,
} from "../../scripts/release/bump.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/release/bump.mjs", import.meta.url));

test("titles: conventional headers parse, others do not", () => {
  assert.deepEqual(parseTitle("feat(rules): ship rules"), { type: "feat", scope: "rules", breaking: false, subject: "ship rules" });
  assert.equal(parseTitle("fix!: drop x").breaking, true);
  assert.equal(parseTitle("Add a thing"), null);
  assert.equal(parseTitle("feat:no space"), null);
});

test("bump kinds: pre-1.0 breaking and feat are minor, fix and perf patch, others none", () => {
  const k = (t, v) => bumpKind(parseTitle(t), v);
  assert.equal(k("feat: x", "0.3.0"), "minor");
  assert.equal(k("feat!: x", "0.3.0"), "minor");
  assert.equal(k("feat!: x", "1.2.0"), "major");
  assert.equal(k("fix(a): x", "0.3.0"), "patch");
  assert.equal(k("perf: x", "0.3.0"), "patch");
  for (const t of ["docs: x", "chore(deps): x", "ci: x", "test: x", "refactor: x"]) assert.equal(k(t, "0.3.0"), null, t);
});

test("versions bump from the base", () => {
  assert.equal(nextVersion("0.3.0", "minor"), "0.4.0");
  assert.equal(nextVersion("0.3.4", "patch"), "0.3.5");
  assert.equal(nextVersion("1.9.3", "major"), "2.0.0");
  assert.equal(nextVersion("0.3.0", null), "0.3.0");
});

test("changelog: one new section on top of the base, and it can be read back", () => {
  const base = "# Changelog\n\n## [0.3.0](https://x) (2026-12-15)\n\n### Features\n\n* old\n";
  const out = changelogWith(base, "0.4.0", "2026-12-16", "feat: new (#9)");
  assert.equal(out, "# Changelog\n\n## 0.4.0 (2026-12-16)\n\n* feat: new (#9)\n\n## [0.3.0](https://x) (2026-12-15)\n\n### Features\n\n* old\n");
  assert.equal(changelogSection(out, "0.4.0"), "* feat: new (#9)");
  assert.equal(changelogSection(out, "0.3.0"), "### Features\n\n* old");
  assert.equal(changelogSection(out, "9.9.9"), "");
});

test("release: the CLI prints a version's changelog section, or the first-release fallback", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bump-notes-"));
  const changelog = path.join(dir, "CHANGELOG.md");
  writeFileSync(changelog, "# Changelog\n\n## 0.3.1 (2026-12-21)\n\n* fix: example\n");
  const notes = (version) => execFileSync("node", [SCRIPT, "--release-notes", version, "--changelog", changelog], { encoding: "utf8" });
  assert.equal(notes("0.3.1"), "* fix: example");
  assert.equal(notes("9.9.9"), "First release.");
  writeFileSync(changelog, "");
  assert.equal(notes("0.3.1"), "First release.");
});

test("package.json and lock: only the version changes", () => {
  const pkg = '{\n  "name": "omp-x",\n  "version": "0.3.0",\n  "type": "module"\n}\n';
  assert.equal(withVersion(pkg, "0.4.0"), pkg.replace("0.3.0", "0.4.0"));
  assert.equal(samePackageExceptVersion(pkg, withVersion(pkg, "0.4.0")), true);
  assert.equal(samePackageExceptVersion(pkg, pkg.replace('"module"', '"commonjs"')), false);
  const lock = `${JSON.stringify({ packages: { "packages/x": { name: "omp-x", version: "0.3.0" } } }, null, 2)}\n`;
  assert.match(lockWithVersion(lock, "packages/x", "0.4.0"), /"version": "0.4.0"/);
  assert.equal(lockWithVersion(lock, "packages/missing", "1.0.0"), lock);
});

// Inside a git hook, git exports GIT_DIR and friends, and they win over a child's working directory. Without this,
// the commands below run against the real repository: they commit to it, switch its branch and rewrite its config.
for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];

/** A throwaway repo: main with two packages, then a branch. */
function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), "bump-"));
  const run = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  run("init", "-q", "-b", "main");
  run("config", "user.email", "t@example.invalid");
  run("config", "user.name", "t");
  for (const p of ["a", "b"]) {
    mkdirSync(path.join(dir, "packages", p, "src"), { recursive: true });
    writeFileSync(path.join(dir, "packages", p, "package.json"), `{\n  "name": "omp-${p}",\n  "version": "0.3.0"\n}\n`);
    writeFileSync(path.join(dir, "packages", p, "CHANGELOG.md"), "# Changelog\n\n## 0.3.0 (2026-12-15)\n\n* old\n");
    writeFileSync(path.join(dir, "packages", p, "src", "index.ts"), "export {};\n");
  }
  writeFileSync(path.join(dir, "package-lock.json"), `${JSON.stringify({ packages: { "packages/a": { version: "0.3.0" }, "packages/b": { version: "0.3.0" } } }, null, 2)}\n`);
  run("add", "-A");
  run("commit", "-qm", "base");
  run("checkout", "-qb", "work");
  return { dir, run };
}

function bump(dir, title) {
  return execFileSync("node", [SCRIPT, "--base", "main", "--title", title, "--pr", "7", "--date", "2026-12-16"], { cwd: dir, encoding: "utf8" });
}

const version = (dir, p) => JSON.parse(readFileSync(path.join(dir, "packages", p, "package.json"), "utf8")).version;

test("script: bumps only the changed package, and a rerun changes nothing", () => {
  const { dir, run } = repo();
  writeFileSync(path.join(dir, "packages", "a", "src", "index.ts"), "export const x = 1;\n");
  run("commit", "-qam", "change a");
  bump(dir, "feat(a): add x");
  assert.equal(version(dir, "a"), "0.4.0");
  assert.equal(version(dir, "b"), "0.3.0");
  assert.match(readFileSync(path.join(dir, "packages", "a", "CHANGELOG.md"), "utf8"), /## 0\.4\.0 \(2026-12-16\)\n\n\* feat\(a\): add x \(#7\)/);
  assert.match(readFileSync(path.join(dir, "package-lock.json"), "utf8"), /"packages\/a": \{\n\s+"version": "0\.4\.0"/);
  run("commit", "-qam", "bump");
  bump(dir, "feat(a): add x");
  assert.equal(run("status", "--porcelain"), "");
});

test("script: a title change re-derives the bump from the base, and a non-release type undoes it", () => {
  const { dir, run } = repo();
  writeFileSync(path.join(dir, "packages", "a", "src", "index.ts"), "export const x = 1;\n");
  run("commit", "-qam", "change a");
  bump(dir, "feat(a): add x");
  run("commit", "-qam", "bump");
  bump(dir, "fix(a): add x");
  assert.equal(version(dir, "a"), "0.3.1");
  bump(dir, "docs(a): add x");
  assert.equal(version(dir, "a"), "0.3.0");
  assert.equal(readFileSync(path.join(dir, "packages", "a", "CHANGELOG.md"), "utf8"), "# Changelog\n\n## 0.3.0 (2026-12-15)\n\n* old\n");
});

test("script: a new package keeps its version, and a bad title exits 2", () => {
  const { dir, run } = repo();
  mkdirSync(path.join(dir, "packages", "c"));
  writeFileSync(path.join(dir, "packages", "c", "package.json"), `{\n  "name": "omp-c",\n  "version": "0.1.0"\n}\n`);
  run("add", "-A");
  run("commit", "-qm", "add c");
  bump(dir, "feat(c): add c");
  assert.equal(version(dir, "c"), "0.1.0");
  assert.throws(() => bump(dir, "Add c"), (e) => e.status === 2);
});

function bumpOn(dir, title, date) {
  return execFileSync("node", [SCRIPT, "--base", "main", "--title", title, "--pr", "7", "--date", date], { cwd: dir, encoding: "utf8" });
}

test("script: a package changed on main after the branch left it is not bumped", () => {
  const { dir, run } = repo();
  run("checkout", "-q", "main");
  writeFileSync(path.join(dir, "packages", "b", "package.json"), `{\n  "name": "omp-b",\n  "version": "0.3.0",\n  "devDependencies": { "x": "1" }\n}\n`);
  run("commit", "-qam", "renovate on main");
  run("checkout", "-q", "work");
  writeFileSync(path.join(dir, "packages", "a", "src", "index.ts"), "export const x = 1;\n");
  run("commit", "-qam", "change a");
  bump(dir, "feat(a): add x");
  assert.equal(version(dir, "a"), "0.4.0");
  assert.equal(version(dir, "b"), "0.3.0");
});

test("script: a version raised by hand is kept, and other changelog edits survive", () => {
  const { dir, run } = repo();
  writeFileSync(path.join(dir, "packages", "a", "package.json"), `{\n  "name": "omp-a",\n  "version": "1.0.0"\n}\n`);
  writeFileSync(path.join(dir, "packages", "a", "src", "index.ts"), "export const x = 1;\n");
  writeFileSync(path.join(dir, "packages", "b", "CHANGELOG.md"), "# Changelog\n\n## 0.3.0 (2026-12-15)\n\n* old, corrected\n");
  run("commit", "-qam", "1.0 and a changelog fix");
  bump(dir, "feat(a)!: stable");
  assert.equal(version(dir, "a"), "1.0.0");
  assert.equal(readFileSync(path.join(dir, "packages", "b", "CHANGELOG.md"), "utf8"), "# Changelog\n\n## 0.3.0 (2026-12-15)\n\n* old, corrected\n");
});

test("script: a rerun on a later day keeps the section's date", () => {
  const { dir, run } = repo();
  writeFileSync(path.join(dir, "packages", "a", "src", "index.ts"), "export const x = 1;\n");
  run("commit", "-qam", "change a");
  bumpOn(dir, "feat(a): add x", "2026-12-16");
  run("commit", "-qam", "bump");
  bumpOn(dir, "feat(a): add x", "2026-12-20");
  assert.equal(run("status", "--porcelain"), "");
});

test("script: a package without a changelog gets one, and its bump can be undone", () => {
  const { dir, run } = repo();
  run("rm", "-q", "packages/a/CHANGELOG.md");
  run("commit", "-qm", "no changelog");
  run("checkout", "-q", "main");
  run("merge", "-q", "--ff-only", "work");
  run("checkout", "-q", "work");
  writeFileSync(path.join(dir, "packages", "a", "src", "index.ts"), "export const x = 1;\n");
  run("commit", "-qam", "change a");
  bump(dir, "feat(a): add x");
  assert.equal(version(dir, "a"), "0.4.0");
  assert.equal(readFileSync(path.join(dir, "packages", "a", "CHANGELOG.md"), "utf8"), "# Changelog\n\n## 0.4.0 (2026-12-16)\n\n* feat(a): add x (#7)\n");
  run("add", "-A");
  run("commit", "-qm", "bump");
  bump(dir, "docs(a): add x");
  assert.equal(version(dir, "a"), "0.3.0");
  assert.equal(readFileSync(path.join(dir, "packages", "a", "CHANGELOG.md"), "utf8"), "# Changelog\n");
});

test("script: a version raised by hand after the bot's bump is kept", () => {
  const { dir, run } = repo();
  writeFileSync(path.join(dir, "packages", "a", "src", "index.ts"), "export const x = 1;\n");
  run("commit", "-qam", "change a");
  bump(dir, "feat(a): add x");
  run("commit", "-qam", "bump");
  writeFileSync(path.join(dir, "packages", "a", "package.json"), `{\n  "name": "omp-a",\n  "version": "1.0.0"\n}\n`);
  run("commit", "-qam", "stable");
  bump(dir, "feat(a)!: stable");
  assert.equal(version(dir, "a"), "1.0.0");
  assert.match(readFileSync(path.join(dir, "packages", "a", "CHANGELOG.md"), "utf8"), /^# Changelog\n\n## 1\.0\.0 \(2026-12-16\)\n\n\* feat\(a\)!: stable \(#7\)\n\n## 0\.3\.0/);
});

test("script: a hand-set version stays across several runs, and a retitle still follows the title", () => {
  const { dir, run } = repo();
  writeFileSync(path.join(dir, "packages", "a", "src", "index.ts"), "export const x = 1;\n");
  run("commit", "-qam", "change a");
  bump(dir, "feat(a): add x");
  run("commit", "-qam", "bump 1");
  writeFileSync(path.join(dir, "packages", "a", "package.json"), `{\n  "name": "omp-a",\n  "version": "1.0.0"\n}\n`);
  run("commit", "-qam", "stable");
  for (let i = 0; i < 3; i++) {
    bump(dir, "feat(a)!: stable");
    run("add", "-A");
    run("commit", "-qm", `bump ${i + 2}`, "--allow-empty");
    assert.equal(version(dir, "a"), "1.0.0", `run ${i + 1}`);
  }
  const other = repo();
  writeFileSync(path.join(other.dir, "packages", "a", "src", "index.ts"), "export const x = 1;\n");
  other.run("commit", "-qam", "change a");
  bump(other.dir, "feat(a): add x");
  other.run("commit", "-qam", "bump");
  bump(other.dir, "fix(a): add x");
  assert.equal(version(other.dir, "a"), "0.3.1");
});
