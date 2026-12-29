// Standalone, opt-in. Never read user configuration, sessions or private skills.
import { buildRequest, pick } from "../../packages/skill-hints/dist/judge.js";
import { DEFAULT_THRESHOLD, DEFAULT_SUBAGENT_THRESHOLD } from "../../packages/skill-hints/dist/config.js";
import { candidates, cases } from "./judge-cases.mjs";

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_WORKERS_AI_API_TOKEN: token } = process.env;
if (!/^[a-f0-9]{32}$/i.test(account ?? "") || !token) throw Error("Supply Cloudflare account ID and an inference token");
const model = "clef-flash";
const endpoint = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/@cf/cloudflare/${model}`;
const latencies = [];
let correct = 0, wrong = 0, falseAlarms = 0, errors = 0;
const positives = cases.filter(c => c.expected !== null).length;
const negatives = cases.length - positives;
if (positives !== 12 || negatives !== 12) throw Error("Expected the full balanced 24-case benchmark");
for (const { id, prompt, context, subagent, expected } of cases) {
  const request = buildRequest(prompt, candidates, context);
  const start = performance.now();
  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, ...request }),
    });
    if (!response.ok) throw Error("judge unavailable");
    const { result } = await response.json();
    const answer = result?.answers?.skill;
    const values = Object.keys(request.questions.skill.criteria).map(key => answer?.probabilities?.[key]);
    if (result?.model !== model || answer?.type !== "choice" ||
        values.some(p => !Number.isFinite(p) || p < 0 || p > 1) ||
        // Each probability may be rounded to the nearest hundredth.
        Math.abs(1 - values.reduce((a, b) => a + b)) > 0.005 * values.length + 1e-9) throw Error("invalid native choice");
    const threshold = subagent ? DEFAULT_SUBAGENT_THRESHOLD : DEFAULT_THRESHOLD;
    const actual = pick(result.answers, candidates, threshold).picked[0]?.skill.name ?? null;
    if (actual !== expected) console.log(JSON.stringify({ id, expected, actual }));
    if (actual !== null) {
      if (actual === expected) correct++;
      else wrong++;
      if (expected === null) falseAlarms++;
    }
  } catch (error) {
    errors++;
    console.error(id, error.name, response?.status ?? "no response");
    if ([401, 403, 429].includes(response?.status)) break;
  } finally {
    latencies.push(Math.round(performance.now() - start));
  }
}
latencies.sort((a, b) => a - b);
const percentile = fraction => latencies[Math.ceil(latencies.length * fraction) - 1];
const precision = correct / (correct + wrong || 1), recall = correct / positives, falsePositiveRate = falseAlarms / negatives;
console.log(JSON.stringify({ model, attempted: latencies.length, errors, correct, wrong, missed: positives - correct,
  falseAlarms, precision, recall, falsePositiveRate, p50ms: percentile(0.50), p95ms: percentile(0.95) }));
// Acceptance floors for these unambiguous synthetic examples, not population estimates.
if (errors || precision < 0.80 || recall < 2/3 || falsePositiveRate > 1/6) process.exitCode = 1;
