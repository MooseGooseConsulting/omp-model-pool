import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { buildConfigNotice, createConfigReader, splitCandidates } from "../dist/config.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-hints-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reader = createConfigReader(dir);
  fs.mkdirSync(path.dirname(reader.path), { recursive: true });
  return reader;
}

function catalog(...names) {
  return new Map(names.map(name => [name, { name }]));
}

function write(reader, exclude) {
  fs.writeFileSync(reader.path, JSON.stringify({ exclude }));
  return reader.read();
}

function notice(reader, skills) {
  const config = reader.read();
  const { excluded, unmatched } = splitCandidates(skills, config);
  return buildConfigNotice(reader.path, config, excluded, unmatched);
}

test("exclusions are case-insensitive whole-name matches with only star as a wildcard", t => {
  const reader = fixture(t);
  const config = write(reader, ["tdd", "to-*", "TO-SPEC", "read.*", "missing", "no?pe"]);
  const skills = catalog("TDD", "tdd-extra", "To-Spec", "to-", "photo-tool", "read.md", "readme", "noXpe");
  const { kept, excluded, unmatched } = splitCandidates(skills, config);
  assert.deepEqual([...kept.keys()], ["tdd-extra", "photo-tool", "readme", "noXpe"]);
  assert.deepEqual(excluded, ["TDD", "To-Spec", "to-", "read.md"]);
  assert.deepEqual(unmatched, ["missing", "no?pe"]);
});

test("missing config has no exclusions and produces no notice", t => {
  const reader = fixture(t);
  const skills = catalog("tdd");
  assert.deepEqual(splitCandidates(skills, reader.read()), { kept: skills, excluded: [], unmatched: [] });
  assert.equal(notice(reader, skills), undefined);
});

test("invalid config produces an error but excludes nothing", t => {
  const reader = fixture(t);
  const skills = catalog("tdd");
  for (const invalid of ["{", "null", "[]", '"tdd"', '{"exclude":null}', '{"exclude":"tdd"}', '{"exclude":["tdd", 1]}', '{"exclude":["tdd", ""]}']) {
    fs.writeFileSync(reader.path, invalid);
    const config = reader.read();
    assert.ok(config.error, invalid);
    assert.deepEqual(splitCandidates(skills, config), { kept: skills, excluded: [], unmatched: [] }, invalid);
  }
});

test("an edited exclusion list takes effect on the next read", t => {
  const reader = fixture(t);
  const skills = catalog("tdd", "grill-me");
  assert.deepEqual(splitCandidates(skills, write(reader, ["tdd"])).excluded, ["tdd"]);
  assert.deepEqual(splitCandidates(skills, write(reader, ["grill-me"])).excluded, ["grill-me"]);
});

test("the startup notice lists all matched names in sorted order", t => {
  const reader = fixture(t);
  write(reader, ["tdd", "to-*", "grill-me"]);
  assert.deepEqual(notice(reader, catalog("to-spec", "tdd", "grill-me")), {
    text: `Skill hints: 3 skills excluded from suggestions (grill-me, tdd, to-spec). Edit ${reader.path} to change.`,
    level: "info",
  });
});

test("the startup notice warns about unmatched entries and uses singular for one skill", t => {
  const reader = fixture(t);
  write(reader, ["tdd", "foo", "ba*"]);
  assert.deepEqual(notice(reader, catalog("tdd", "tdd-extra")), {
    text: `Skill hints: 1 skill excluded from suggestions (tdd). Edit ${reader.path} to change. No skill matches: "foo", "ba*".`,
    level: "warning",
  });
});

test("the startup notice warns when nothing matches", t => {
  const reader = fixture(t);
  write(reader, ["foo"]);
  assert.deepEqual(notice(reader, catalog("tdd")), {
    text: `Skill hints: no skill matches the exclude list in ${reader.path}: "foo".`,
    level: "warning",
  });
});

test("the startup notice warns when the config is invalid", t => {
  const reader = fixture(t);
  write(reader, "tdd");
  assert.deepEqual(notice(reader, catalog("tdd")), {
    text: `Skill hints: ${reader.path} is not valid (exclude must be an array of non-empty strings), so no skills are excluded.`,
    level: "warning",
  });
});
