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

let writeStamp = 0;

// Bump mtime on every write so successive payloads of equal size are not served from the reader cache.
function writeConfig(reader, value) {
  fs.writeFileSync(reader.path, typeof value === "string" ? value : JSON.stringify(value));
  const when = new Date(Date.now() + 60_000 + ++writeStamp * 1000);
  fs.utimesSync(reader.path, when, when);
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

test("subagent hints default to on and can be switched off", t => {
  const reader = fixture(t);
  assert.equal(reader.read().subagents, true);
  fs.writeFileSync(reader.path, '{"subagents":false}');
  assert.equal(reader.read().subagents, false);
  fs.writeFileSync(reader.path, '{"subagents":"no"}');
  const broken = reader.read();
  assert.ok(broken.error);
  assert.equal(broken.subagents, true);
});

test("judge context defaults to on and rejects non-boolean settings", t => {
  const reader = fixture(t);
  assert.equal(reader.read().context, true);
  assert.equal(write(reader, ["tdd"]).context, true);
  fs.writeFileSync(reader.path, '{"context":false}');
  assert.equal(reader.read().context, false);
  fs.writeFileSync(reader.path, '{"context":"false"}');
  const broken = reader.read();
  assert.match(broken.error, /context must be true or false/);
  assert.equal(broken.context, true);
});

test("external skills default to off and reject non-boolean settings", t => {
  const reader = fixture(t);
  assert.equal(reader.read().externalSkills, false);
  fs.writeFileSync(reader.path, '{"externalSkills":true}');
  assert.equal(reader.read().externalSkills, true);
  fs.writeFileSync(reader.path, '{"externalSkills":false}');
  assert.equal(reader.read().externalSkills, false);
  fs.writeFileSync(reader.path, '{"externalSkills":"yes please"}');
  const future = new Date(Date.now() + 10_000);
  fs.utimesSync(reader.path, future, future);
  const broken = reader.read();
  assert.match(broken.error, /externalSkills must be true or false/);
  assert.equal(broken.externalSkills, false);
});

test("the match threshold defaults to 0.8 and can be set alone or with exclusions", t => {
  const reader = fixture(t);
  assert.equal(reader.read().threshold, 0.8);
  fs.writeFileSync(reader.path, '{"threshold":1}');
  assert.equal(reader.read().threshold, 1);
  fs.writeFileSync(reader.path, '{"threshold":0.65,"exclude":["tdd"]}');
  const config = reader.read();
  assert.equal(config.threshold, 0.65);
  assert.deepEqual(splitCandidates(catalog("tdd", "pdf"), config).excluded, ["tdd"]);
  assert.equal(write(reader, ["tdd"]).threshold, 0.8);
  for (const invalid of ['{"threshold":0}', '{"threshold":1.1}', '{"threshold":null}', '{"threshold":"0.9"}']) {
    fs.writeFileSync(reader.path, invalid);
    const broken = reader.read();
    assert.ok(broken.error, invalid);
    assert.equal(broken.threshold, 0.8, invalid);
  }
});

test("the judge settings default to a 0.9 subagent threshold, no lead model, hidden scores, and a prefilter limit of 12", t => {
  const reader = fixture(t);
  const missing = reader.read();
  assert.equal(missing.subagentThreshold, 0.9);
  assert.equal(missing.judgeLeadModel, undefined);
  assert.equal(missing.showScores, false);
  assert.equal(missing.prefilterLimit, 12);
  const empty = writeConfig(reader, {});
  assert.equal(empty.subagentThreshold, 0.9);
  assert.equal(empty.judgeLeadModel, undefined);
  assert.equal(empty.showScores, false);
  assert.equal(empty.prefilterLimit, 12);
  const configured = writeConfig(reader, { subagentThreshold: 0.95, judgeLeadModel: "  google/gemini-decision-1  ", showScores: true, prefilterLimit: 0, exclude: ["tdd"] });
  assert.equal(configured.error, undefined);
  assert.equal(configured.subagentThreshold, 0.95);
  assert.equal(configured.judgeLeadModel, "google/gemini-decision-1");
  assert.equal(configured.showScores, true);
  assert.equal(configured.prefilterLimit, 0);
  assert.deepEqual(splitCandidates(catalog("tdd", "pdf"), configured).excluded, ["tdd"]);
});

test("the subagent match threshold accepts values above 0 up to 1 and rejects others", t => {
  const reader = fixture(t);
  for (const valid of [1, 0.5, 0.01]) {
    assert.equal(writeConfig(reader, { subagentThreshold: valid }).subagentThreshold, valid, String(valid));
  }
  for (const invalid of ['{"subagentThreshold":0}', '{"subagentThreshold":1.1}', '{"subagentThreshold":-0.5}', '{"subagentThreshold":null}', '{"subagentThreshold":"0.9"}']) {
    const broken = writeConfig(reader, invalid);
    assert.match(broken.error, /subagentThreshold must be a number above 0 and at most 1/, invalid);
    assert.equal(broken.subagentThreshold, 0.9, invalid);
  }
});

test("the judge lead model is optional, stored trimmed, and rejects empty or non-string values", t => {
  const reader = fixture(t);
  assert.equal(writeConfig(reader, { exclude: ["tdd"] }).judgeLeadModel, undefined);
  assert.equal(writeConfig(reader, { judgeLeadModel: "google/gemini-decision-1" }).judgeLeadModel, "google/gemini-decision-1");
  assert.equal(writeConfig(reader, { judgeLeadModel: "\t anthropic/claude-opus-4-6 \n" }).judgeLeadModel, "anthropic/claude-opus-4-6");
  for (const invalid of ['{"judgeLeadModel":""}', '{"judgeLeadModel":"   "}', '{"judgeLeadModel":123}', '{"judgeLeadModel":null}', '{"judgeLeadModel":true}', '{"judgeLeadModel":{}}']) {
    const broken = writeConfig(reader, invalid);
    assert.match(broken.error, /judgeLeadModel must be a non-empty string/, invalid);
    assert.equal(broken.judgeLeadModel, undefined, invalid);
  }
});

test("match scores default to hidden and reject non-boolean settings", t => {
  const reader = fixture(t);
  assert.equal(reader.read().showScores, false);
  assert.equal(writeConfig(reader, { showScores: true }).showScores, true);
  assert.equal(writeConfig(reader, { showScores: false }).showScores, false);
  for (const invalid of ['{"showScores":"true"}', '{"showScores":1}', '{"showScores":null}']) {
    const broken = writeConfig(reader, invalid);
    assert.match(broken.error, /showScores must be true or false/, invalid);
    assert.equal(broken.showScores, false, invalid);
  }
});

test("the judge prefilter limit accepts integers from 0 to 100 and rejects others", t => {
  const reader = fixture(t);
  assert.equal(reader.read().prefilterLimit, 12);
  for (const valid of [0, 1, 12, 100]) {
    assert.equal(writeConfig(reader, { prefilterLimit: valid }).prefilterLimit, valid, String(valid));
  }
  for (const invalid of ['{"prefilterLimit":-1}', '{"prefilterLimit":101}', '{"prefilterLimit":1.5}', '{"prefilterLimit":"12"}', '{"prefilterLimit":null}']) {
    const broken = writeConfig(reader, invalid);
    assert.match(broken.error, /prefilterLimit must be an integer from 0 to 100/, invalid);
    assert.equal(broken.prefilterLimit, 12, invalid);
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

test("strictLeadModel defaults to off and must be a boolean", t => {
  const reader = fixture(t);
  assert.equal(reader.read().strictLeadModel, false);
  assert.equal(writeConfig(reader, { judgeLeadModel: "google/gemini-decision-1" }).strictLeadModel, false);
  assert.equal(writeConfig(reader, { judgeLeadModel: "google/gemini-decision-1", strictLeadModel: true }).strictLeadModel, true);
  const broken = writeConfig(reader, '{"strictLeadModel":"yes"}');
  assert.match(broken.error, /strictLeadModel must be true or false/);
  assert.equal(broken.strictLeadModel, false);
});
