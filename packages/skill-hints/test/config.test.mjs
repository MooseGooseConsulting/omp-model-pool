import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { buildConfigNotice, buildLeadModelNotice, buildThresholdNotice, createConfigReader, splitCandidates } from "../dist/config.js";

let writeStamp = 0;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-hints-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reader = createConfigReader(dir);
  fs.mkdirSync(path.dirname(reader.path), { recursive: true });
  return reader;
}

function writeConfig(reader, value) {
  fs.writeFileSync(reader.path, typeof value === "string" ? value : JSON.stringify(value));
  const when = new Date(Date.now() + 60_000 + ++writeStamp * 1000);
  fs.utimesSync(reader.path, when, when);
  return reader.read();
}

const catalog = (...names) => new Map(names.map(name => [name, { name }]));

test("defaults and valid overrides load cleanly", t => {
  const reader = fixture(t);
  const missing = reader.read();
  assert.equal(missing.threshold, 0.92);
  assert.equal(missing.subagentThreshold, 0.9);
  assert.equal(missing.prefilterLimit, 18);
  assert.equal(missing.contextMaxChars, 12_000);
  assert.equal(missing.showScores, false);
  assert.equal(missing.strictLeadModel, true);
  assert.equal(missing.externalSkills, false);
  assert.equal(missing.subagents, true);
  assert.equal(missing.context, true);
  assert.equal(missing.langfuseScores, true);
  assert.equal(missing.telemetryPayload, "auto");
  assert.equal(missing.judgeLeadModel, undefined);

  const custom = writeConfig(reader, {
    threshold: 0.85,
    subagentThreshold: 0.95,
    prefilterLimit: 0,
    contextMaxChars: 16_000,
    judgeLeadModel: "  cloudflare-workers-ai/@cf/cloudflare/clef-flash  ",
    strictLeadModel: true,
    showScores: true,
    externalSkills: true,
    subagents: false,
    context: false,
    langfuseScores: false,
    telemetryPayload: "none",
    exclude: ["tdd"],
  });
  assert.equal(custom.error, undefined);
  assert.equal(custom.threshold, 0.85);
  assert.equal(custom.subagentThreshold, 0.95);
  assert.equal(custom.prefilterLimit, 0);
  assert.equal(custom.contextMaxChars, 16_000);
  assert.equal(custom.judgeLeadModel, "cloudflare-workers-ai/@cf/cloudflare/clef-flash");
  assert.equal(custom.strictLeadModel, true);
  assert.equal(custom.showScores, true);
  assert.equal(custom.externalSkills, true);
  assert.equal(custom.subagents, false);
  assert.equal(custom.context, false);
  assert.equal(custom.langfuseScores, false);
  assert.equal(custom.telemetryPayload, "none");
});

test("invalid config values report errors and fall back to defaults", t => {
  const reader = fixture(t);
  const cases = [
    ["{", /./],
    ["[]", /expected an object/],
    ["null", /expected an object/],
    ['"tdd"', /expected an object/],
    ['{"exclude":["tdd",""]}', /exclude must be an array of non-empty strings/],
    ['{"exclude":null}', /exclude must be an array of non-empty strings/],
    ['{"exclude":"tdd"}', /exclude must be an array of non-empty strings/],
    ['{"exclude":["tdd",1]}', /exclude must be an array of non-empty strings/],
    ['{"threshold":0}', /threshold must be a number/],
    ['{"threshold":1.1}', /threshold must be a number/],
    ['{"threshold":null}', /threshold must be a number/],
    ['{"threshold":"0.9"}', /threshold must be a number/],
    ['{"subagentThreshold":1.1}', /subagentThreshold must be a number/],
    ['{"subagentThreshold":0}', /subagentThreshold must be a number/],
    ['{"subagentThreshold":-0.5}', /subagentThreshold must be a number/],
    ['{"subagentThreshold":null}', /subagentThreshold must be a number/],
    ['{"judgeLeadModel":123}', /judgeLeadModel must be a non-empty string/],
    ['{"showScores":null}', /showScores must be true or false/],
    ['{"prefilterLimit":-1}', /prefilterLimit must be an integer from 0 to 100/],
    ['{"prefilterLimit":1.5}', /prefilterLimit must be an integer from 0 to 100/],
    ['{"prefilterLimit":"12"}', /prefilterLimit must be an integer from 0 to 100/],
    ['{"judgeLeadModel":"   "}', /judgeLeadModel must be a non-empty string/],
    ['{"strictLeadModel":"yes"}', /strictLeadModel must be true or false/],
    ['{"showScores":1}', /showScores must be true or false/],
    ['{"prefilterLimit":101}', /prefilterLimit must be an integer from 0 to 100/],
    ['{"contextMaxChars":50000}', /contextMaxChars must be an integer from 0 to 40000/],
    ['{"subagents":"no"}', /subagents must be true or false/],
    ['{"externalSkills":"yes"}', /externalSkills must be true or false/],
    ['{"context":"false"}', /context must be true or false/],
    ['{"langfuseScores":"yes"}', /langfuseScores must be true or false/],
    ['{"telemetryPayload":"raw"}', /telemetryPayload must be "auto", "full", or "none"/],
  ];
  for (const [raw, pattern] of cases) {
    const broken = writeConfig(reader, raw);
    assert.match(broken.error ?? "", pattern, raw);
    assert.equal(broken.threshold, 0.92, raw);
    assert.equal(broken.prefilterLimit, 18, raw);
  }
});

test("exclusions match case-insensitively with * wildcard and hot-reload on edit", t => {
  const reader = fixture(t);
  const skills = catalog("TDD", "tdd-extra", "To-Spec", "to-", "read.md", "readme");
  const config = writeConfig(reader, { exclude: ["tdd", "to-*", "read.*", "missing"] });
  const { kept, excluded, unmatched } = splitCandidates(skills, config);
  assert.deepEqual([...kept.keys()], ["tdd-extra", "readme"]);
  assert.deepEqual(excluded, ["TDD", "To-Spec", "to-", "read.md"]);
  assert.deepEqual(unmatched, ["missing"]);

  const reloaded = writeConfig(reader, { exclude: ["readme"] });
  assert.deepEqual(splitCandidates(skills, reloaded).excluded, ["readme"]);
});

test("startup notice reports matched, unmatched, and invalid configs", t => {
  const reader = fixture(t);
  const skills = catalog("tdd", "to-spec");
  assert.equal(buildConfigNotice(reader.path, reader.read(), [], []), undefined);

  const info = buildConfigNotice(reader.path, writeConfig(reader, { exclude: ["tdd", "to-spec"] }), ["to-spec", "tdd"], []);
  assert.deepEqual(info, {
    text: `Skill hints: 2 skills excluded from suggestions (tdd, to-spec). Edit ${reader.path} to change.`,
    level: "info",
  });

  const warn = buildConfigNotice(reader.path, writeConfig(reader, { exclude: ["tdd", "foo"] }), ["tdd"], ["foo"]);
  assert.equal(warn?.level, "warning");
  assert.match(warn?.text ?? "", /1 skill excluded.*No skill matches: "foo"/);

  const invalidNotice = buildConfigNotice(reader.path, writeConfig(reader, '{"exclude":"tdd"}'), [], []);
  assert.equal(invalidNotice?.level, "warning");
  assert.match(invalidNotice?.text ?? "", /is not valid/);
});

test("a threshold below 0.85 gets a notice naming the key and the defaults, and keeps its value", t => {
  const reader = fixture(t);
  assert.equal(buildThresholdNotice(reader.path, reader.read()), undefined);
  assert.equal(buildThresholdNotice(reader.path, writeConfig(reader, { threshold: 0.85, subagentThreshold: 0.9 })), undefined);

  const old = writeConfig(reader, { threshold: 0.8 });
  assert.equal(old.threshold, 0.8);
  const notice = buildThresholdNotice(reader.path, old);
  assert.equal(notice.level, "warning");
  // The notice's wording may change; it has to name the key, its value and the file, and only the keys that are low.
  assert.ok(notice.text.includes("threshold 0.8") && notice.text.includes(reader.path));
  assert.doesNotMatch(notice.text, /subagentThreshold/);
  assert.ok(notice.text.includes("0.92") && notice.text.includes("0.9"), "the defaults to use instead are named");

  const both = buildThresholdNotice(reader.path, writeConfig(reader, { threshold: 0.5, subagentThreshold: 0.6 }));
  assert.ok(both.text.includes("threshold 0.5") && both.text.includes("subagentThreshold 0.6"));
  assert.match(buildThresholdNotice(reader.path, writeConfig(reader, { subagentThreshold: 0.8 })).text, /subagentThreshold 0\.8/);

  assert.equal(buildThresholdNotice(reader.path, writeConfig(reader, "{ not json")), undefined);
});

test("the lead-model notice appears only when the check is on and no lead model is known", t => {
  const reader = fixture(t);
  const settings = reader.read();
  const notice = buildLeadModelNotice(reader.path, "/agent", settings, undefined);
  assert.equal(notice.level, "warning");
  assert.match(notice.text, /judgeLeadModel/);
  assert.equal(buildLeadModelNotice(reader.path, "/agent", settings, "provider/model"), undefined);
  assert.equal(buildLeadModelNotice(reader.path, "/agent", writeConfig(reader, { strictLeadModel: false }), undefined), undefined);
  assert.equal(buildLeadModelNotice(reader.path, "/agent", writeConfig(reader, "{ not json"), undefined), undefined);
});
