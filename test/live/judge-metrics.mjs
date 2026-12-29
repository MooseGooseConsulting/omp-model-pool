// Offline scoring for the judge benchmark: pure functions over
// { id, expected, actual } rows (actual === null means abstain), so the
// pass/fail logic is testable without any inference call.
//
// Primary acceptance is expressed as regression bounds against a FIXED
// reference run (BASELINE below), never against a fresh model call:
// at most one extra miss and one extra false alarm versus that reference,
// no skill category may collapse (0 of its positives correct), and no
// category may false-alarm on both of its negatives. The observed false
// green (8/12 correct, both SQL and both audio positives missed, both PDF
// negatives false-alarmed) violates the miss bound and both per-category
// rules even though overall precision/recall sat exactly on the old floors.

export const BASELINE = Object.freeze({
  positives: 12,
  correct: 12,
  missed: 0,
  negatives: 12,
  falseAlarms: 1,
});

export const ACCEPTANCE = Object.freeze({
  maxMissed: BASELINE.missed + 1,
  maxFalseAlarms: BASELINE.falseAlarms + 1,
  minCorrectPerCategory: 1,
  maxFalseAlarmsPerCategory: 1,
  maxValidationFalseAlarms: 2,
});

const PREFIX_TO_SKILL = {
  pdf: "pdf-pages",
  spreadsheet: "spreadsheet-clean",
  image: "image-resize",
  git: "git-bisect",
  sql: "sql-slow-query",
  audio: "audio-transcribe",
};

/** Positive rows carry their skill in `expected`; negatives are keyed by id prefix. */
export function categoryOf(row) {
  return row.category ?? row.expected ?? PREFIX_TO_SKILL[row.id?.split("-")[0]] ?? "unknown";
}

export function summarizeJudgeRows(rows, errors = 0) {
  let correct = 0, wrong = 0, falseAlarms = 0, positives = 0, negatives = 0;
  const perCategory = {};
  for (const row of rows) {
    const category = categoryOf(row);
    const bucket = (perCategory[category] ??= {
      positives: 0, correct: 0, missed: 0, negatives: 0, falseAlarms: 0,
    });
    if (row.expected !== null) {
      positives++; bucket.positives++;
      if (row.actual === row.expected) { correct++; bucket.correct++; }
      else bucket.missed++;
    } else {
      negatives++; bucket.negatives++;
      if (row.actual !== null) { falseAlarms++; bucket.falseAlarms++; }
    }
    if (row.actual !== null && row.actual !== row.expected) wrong++;
  }
  return {
    errors, rows: rows.length, positives, negatives, correct, wrong,
    missed: positives - correct, falseAlarms,
    precision: correct / (correct + wrong || 1),
    recall: positives ? correct / positives : 0,
    falsePositiveRate: negatives ? falseAlarms / negatives : 0,
    perCategory,
  };
}

function categoryFailures(perCategory) {
  const failures = [];
  for (const [category, bucket] of Object.entries(perCategory)) {
    if (bucket.positives && bucket.correct < ACCEPTANCE.minCorrectPerCategory)
      failures.push(`category-collapse:${category} ${bucket.correct}/${bucket.positives} correct`);
    if (bucket.falseAlarms > ACCEPTANCE.maxFalseAlarmsPerCategory)
      failures.push(`category-false-alarms:${category} ${bucket.falseAlarms}/${bucket.negatives}`);
  }
  return failures;
}

export function assessPrimary(rows, errors = 0) {
  const summary = summarizeJudgeRows(rows, errors);
  const failures = [];
  if (errors) failures.push(`errors:${errors}`);
  if (summary.precision < 0.8) failures.push(`precision:${summary.precision} below 0.8`);
  if (summary.missed > ACCEPTANCE.maxMissed)
    failures.push(`missed:${summary.missed} exceeds ${ACCEPTANCE.maxMissed} (baseline ${BASELINE.missed})`);
  if (summary.falseAlarms > ACCEPTANCE.maxFalseAlarms)
    failures.push(`falseAlarms:${summary.falseAlarms} exceeds ${ACCEPTANCE.maxFalseAlarms} (baseline ${BASELINE.falseAlarms})`);
  failures.push(...categoryFailures(summary.perCategory));
  return {
    slice: "primary",
    ...summary,
    pass: failures.length === 0,
    failures,
    baseline: BASELINE,
    deltas: {
      correctVsBaseline: summary.correct - BASELINE.correct,
      missedVsBaseline: summary.missed - BASELINE.missed,
      falseAlarmsVsBaseline: summary.falseAlarms - BASELINE.falseAlarms,
    },
  };
}

export function assessValidation(rows, errors = 0) {
  const summary = summarizeJudgeRows(rows, errors);
  const failures = [];
  if (errors) failures.push(`errors:${errors}`);
  if (summary.falseAlarms > ACCEPTANCE.maxValidationFalseAlarms)
    failures.push(`validation-false-alarms:${summary.falseAlarms} exceeds ${ACCEPTANCE.maxValidationFalseAlarms}`);
  failures.push(...categoryFailures(summary.perCategory));
  return { slice: "validation", ...summary, pass: failures.length === 0, failures };
}
