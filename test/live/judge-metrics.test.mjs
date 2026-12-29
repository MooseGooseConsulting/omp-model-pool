// Offline proof for the judge benchmark's scoring: no inference, no sockets.
import assert from "node:assert/strict";
import test from "node:test";

import { candidates, cases, validationCases } from "./judge-cases.mjs";
import { BASELINE, assessPrimary, assessValidation, categoryOf } from "./judge-metrics.mjs";

const rowsFor = (source, overrides = {}) => source.map(c => ({
  id: c.id, expected: c.expected,
  actual: c.id in overrides ? overrides[c.id] : c.expected,
}));
const primaryRows = (overrides = {}) => rowsFor(cases, overrides);
const validationRows = (overrides = {}) => rowsFor(validationCases, overrides);

test("benchmark shape is frozen: 2 positives and 2 negatives per skill, validation disjoint", () => {
  const skills = candidates.map(c => c.name);
  assert.equal(new Set([...cases, ...validationCases].map(c => c.id)).size, cases.length + validationCases.length);
  for (const skill of skills) {
    const inCategory = cases.filter(c => categoryOf(c) === skill);
    assert.equal(inCategory.filter(c => c.expected === skill).length, 2, skill);
    assert.equal(inCategory.filter(c => c.expected === null).length, 2, skill);
  }
  assert.equal(validationCases.length, 6);
  assert.ok(validationCases.every(c => c.expected === null && c.context));
  assert.deepEqual(new Set(validationCases.map(categoryOf)), new Set(skills));
});

test("the fixed baseline itself passes with zero deltas, and errors never pass", () => {
  assert.deepEqual(BASELINE, { positives: 12, correct: 12, missed: 0, negatives: 12, falseAlarms: 1 });
  const baseline = assessPrimary(primaryRows({ "pdf-create-from-word": "pdf-pages" }));
  assert.equal(baseline.pass, true);
  assert.deepEqual(baseline.deltas, { correctVsBaseline: 0, missedVsBaseline: 0, falseAlarmsVsBaseline: 0 });
  const errored = assessPrimary(primaryRows(), 1);
  assert.equal(errored.pass, false);
  assert.match(errored.failures.join("\n"), /errors:1/);
});

test("the observed false green (8/12, SQL+audio missed, both PDF negatives picked) fails", () => {
  const result = assessPrimary(primaryRows({
    "sql-tune-postgres": null,
    "sql-tune-mysql-dashboard": null,
    "audio-transcribe-interview": null,
    "audio-transcribe-lecture-long": null,
    "pdf-read-summary-not-merge": "pdf-pages",
    "pdf-create-from-word": "pdf-pages",
  }));
  assert.equal(result.correct, 8);
  assert.equal(result.missed, 4);
  assert.equal(result.falseAlarms, 2);
  assert.equal(result.pass, false);
  assert.deepEqual(result.deltas, { correctVsBaseline: -4, missedVsBaseline: 4, falseAlarmsVsBaseline: 1 });
  const failures = result.failures.join("\n");
  assert.match(failures, /missed:4/);
  assert.match(failures, /category-collapse:sql-slow-query 0\/2/);
  assert.match(failures, /category-collapse:audio-transcribe 0\/2/);
  assert.match(failures, /category-false-alarms:pdf-pages 2\/2/);
  assert.equal(result.perCategory["pdf-pages"].correct, 2);
});

test("category collapse fails even when overall recall stays high", () => {
  const result = assessPrimary(primaryRows({
    "sql-tune-postgres": null,
    "sql-tune-mysql-dashboard": null,
  }));
  assert.equal(result.correct, 10);
  assert.equal(result.pass, false);
  assert.equal(result.perCategory["sql-slow-query"].correct, 0);
  assert.match(result.failures.join("\n"), /category-collapse:sql-slow-query/);
});

test("valid imperfections within one case of baseline still pass", () => {
  // One abstained positive (its category still scores 1/2) + one false alarm.
  const abstain = assessPrimary(primaryRows({
    "pdf-merge-files": null,
    "audio-live-translation": "audio-transcribe",
  }));
  assert.equal(abstain.pass, true);
  assert.deepEqual(abstain.deltas, { correctVsBaseline: -1, missedVsBaseline: 1, falseAlarmsVsBaseline: 0 });
  assert.equal(abstain.perCategory["pdf-pages"].correct, 1);
  // A wrong-skill pick on a positive is a miss, not a correct.
  const wrongPick = assessPrimary(primaryRows({ "pdf-merge-files": "sql-slow-query" }));
  assert.equal(wrongPick.correct, 11);
  assert.equal(wrongPick.missed, 1);
  assert.equal(wrongPick.wrong, 1);
  assert.equal(wrongPick.pass, true);
});

test("a wrong skill on a positive also counts against precision", () => {
  const result = assessPrimary(primaryRows({
    "pdf-merge-files": "sql-slow-query",
    "git-show-recent-log": "git-bisect",
    "audio-live-translation": "audio-transcribe",
  }));
  assert.equal(result.correct, 11);
  assert.equal(result.pass, false);
  assert.match(result.failures.join("\n"), /precision/);
});

test("always abstaining fails outright", () => {
  const allNull = Object.fromEntries(cases.map(c => [c.id, null]));
  const result = assessPrimary(primaryRows(allNull));
  assert.equal(result.correct, 0);
  assert.equal(result.pass, false);
  assert.equal(result.precision, 0);
  assert.ok(Object.values(result.perCategory).every(b => b.correct === 0));
});

test("validation slice is assessed separately from the primary 24", () => {
  assert.equal(assessValidation(validationRows()).pass, true);
  assert.equal(assessValidation(validationRows({
    "sql-validation-context-insert-rows": "sql-slow-query",
  })).pass, true);
  const collapsed = assessValidation(validationRows({
    "pdf-validation-context-summary": "pdf-pages",
    "sql-validation-context-insert-rows": "sql-slow-query",
    "audio-validation-context-trim-silence": "audio-transcribe",
  }));
  assert.equal(collapsed.slice, "validation");
  assert.equal(collapsed.falseAlarms, 3);
  assert.equal(collapsed.pass, false);
  assert.match(collapsed.failures.join("\n"), /validation-false-alarms:3/);
  // A validation failure does not contaminate the primary assessment.
  assert.equal(assessPrimary(primaryRows()).pass, true);
});
