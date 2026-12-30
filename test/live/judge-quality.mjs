// Trusted CI and local evaluation. Never read user configuration, sessions or private skills.
import { buildRequest, pick } from "../../packages/skill-hints/dist/judge.js";
import { DEFAULT_THRESHOLD, DEFAULT_SUBAGENT_THRESHOLD } from "../../packages/skill-hints/dist/config.js";
import { candidates, cases, validationCases } from "./judge-cases.mjs";
import { assessPrimary, assessValidation, categoryOf } from "./judge-metrics.mjs";

const { LITELLM_API_KEY: token } = process.env;
if (!token) throw Error("Supply LITELLM_API_KEY, a homelab LiteLLM key that may use judge-local");
// The homelab's self-hosted judge role (Kev-27B), so the check spends no provider quota.
const model = "judge-local";
const endpoint = "https://llm.moosegoose.xyz/v1/systemone";
// The first request may have to wake the host and load the model.
const FIRST_TIMEOUT_MS = 300_000, TIMEOUT_MS = 30_000;
const latencies = [];
const primaryRows = [], validationRows = [];
let primaryErrors = 0, validationErrors = 0;
const positives = cases.filter(c => c.expected !== null).length;
const negatives = cases.length - positives;
if (positives !== 12 || negatives !== 12) throw Error("Expected the full balanced 24-case benchmark");
if (validationCases.length !== 6 || validationCases.some(c => c.expected !== null) ||
    validationCases.some(c => cases.some(p => p.id === c.id)))
  throw Error("Expected the frozen six-case all-negative validation slice, disjoint from the primary cases");
for (const [i, { id, prompt, context, subagent, expected }] of [...cases, ...validationCases].entries()) {
  const rows = i < cases.length ? primaryRows : validationRows;
  const request = buildRequest(prompt, candidates, context);
  const start = performance.now();
  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(i === 0 ? FIRST_TIMEOUT_MS : TIMEOUT_MS),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, ...request }),
    });
    if (!response.ok) throw Error("judge unavailable");
    const result = await response.json();
    const answer = result?.answers?.skill;
    const values = Object.keys(request.questions.skill.criteria).map(key => answer?.probabilities?.[key]);
    if (result?.model !== model || answer?.type !== "choice" ||
        values.some(p => !Number.isFinite(p) || p < 0 || p > 1) ||
        // Each probability may be rounded to the nearest hundredth.
        Math.abs(1 - values.reduce((a, b) => a + b)) > 0.005 * values.length + 1e-9) throw Error("invalid native choice");
    const threshold = subagent ? DEFAULT_SUBAGENT_THRESHOLD : DEFAULT_THRESHOLD;
    const actual = pick(result.answers, candidates, threshold).picked[0]?.skill.name ?? null;
    rows.push({ id, expected, actual, category: categoryOf({ id, expected }) });
    if (actual !== expected) console.log(JSON.stringify({ id, expected, actual }));
  } catch (error) {
    if (rows === primaryRows) primaryErrors++;
    else validationErrors++;
    rows.push({ id, expected, actual: null, category: categoryOf({ id, expected }) });
    console.error(id, error.name, response?.status ?? "no response");
    if ([401, 403, 429].includes(response?.status)) break;
  } finally {
    latencies.push(Math.round(performance.now() - start));
  }
}
latencies.sort((a, b) => a - b);
const percentile = fraction => latencies[Math.ceil(latencies.length * fraction) - 1];
const primary = assessPrimary(primaryRows, primaryErrors);
const validation = assessValidation(validationRows, validationErrors);
console.log(JSON.stringify({ model, attempted: latencies.length, errors: primaryErrors + validationErrors,
  correct: primary.correct, wrong: primary.wrong, missed: primary.missed,
  falseAlarms: primary.falseAlarms, precision: primary.precision, recall: primary.recall,
  falsePositiveRate: primary.falsePositiveRate, baseline: primary.baseline, deltas: primary.deltas,
  perCategory: primary.perCategory, validation,
  pass: primary.pass && validation.pass,
  failures: [...primary.failures, ...validation.failures],
  p50ms: percentile(0.50), p95ms: percentile(0.95) }));
// Fails on any service/format error, more than one miss or false alarm above
// the fixed baseline (12/12 positives, 1/12 false alarms), a collapsed or
// wholesale-false-alarming category, or >2 validation false alarms.
if (!primary.pass || !validation.pass) process.exitCode = 1;
