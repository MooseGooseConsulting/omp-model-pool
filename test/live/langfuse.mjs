// Live proof: real OMP + production skill-hints against a real, ephemeral
// self-hosted Langfuse v3.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveLangfuseTarget } from "../../packages/skill-hints/dist/langfuse.js";
import { FIXTURE_PROVIDER, startLoopbackFixture, writeModelsYaml } from "../e2e/loopback.mjs";
import { createIsolatedEnv, diffManifests, hashOwnerConfig } from "./isolated-env.mjs";
import { runOmp } from "./omp-runner.mjs";

const skill = "langfuse-live-calibration";
const packageRoot = (name) => fileURLToPath(new URL(`../../packages/${name}/`, import.meta.url));

/** Values that must never reach stdout/stderr; scrubbed from any failure text. */
const scrubValues = [];
function scrub(text) {
  let out = String(text);
  for (const value of scrubValues) {
    if (value) out = out.split(value).join("<redacted>");
  }
  return out.slice(0, 2000);
}

function requiredEnv(name) {
  const value = process.env[name];
  assert.ok(value && value.length > 0, `${name} is required; run via bash test/live/langfuse-stack.sh`);
  return value;
}

const baseUrlRaw = requiredEnv("LANGFUSE_LIVE_BASE_URL");
const publicKey = requiredEnv("LANGFUSE_LIVE_PUBLIC_KEY");
const secretKey = requiredEnv("LANGFUSE_LIVE_SECRET_KEY");
// Fail closed unless this is the ephemeral loopback stack: a cloud URL or a
// non-Langfuse key shape means misconfiguration, and this harness must never
// send synthetic payloads (or judge traffic) at a real account.
assert.ok(publicKey.startsWith("pk-lf-") && secretKey.startsWith("sk-lf-"), "project keys do not have the expected Langfuse key shape");
const parsedBase = new URL(baseUrlRaw);
assert.equal(parsedBase.protocol, "http:", "LANGFUSE_LIVE_BASE_URL must be plain http on loopback");
assert.ok(parsedBase.hostname === "127.0.0.1" || parsedBase.hostname === "localhost", "LANGFUSE_LIVE_BASE_URL must be loopback-only");
assert.ok(!parsedBase.username && !parsedBase.password, "LANGFUSE_LIVE_BASE_URL must not embed credentials");
const baseUrl = parsedBase.origin;
const authHeader = `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`;
const basicToken = authHeader.slice("Basic ".length);
const otlpHeader = `Authorization=${encodeURIComponent(authHeader)}`;
scrubValues.push(publicKey, secretKey, authHeader, basicToken, encodeURIComponent(basicToken));

const readbackTimeoutMs = Number(process.env.LANGFUSE_LIVE_READBACK_TIMEOUT_MS ?? 180_000);
assert.ok(Number.isInteger(readbackTimeoutMs) && readbackTimeoutMs > 0, "LANGFUSE_LIVE_READBACK_TIMEOUT_MS must be a positive integer");

// The production resolver must derive the same target from the env shape
// the stack provides; this is the exact code path the extension uses.
const target = resolveLangfuseTarget({
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${baseUrl}/api/public/otel/v1/traces`,
  LANGFUSE_PUBLIC_KEY: publicKey,
  LANGFUSE_SECRET_KEY: secretKey,
});
assert.ok(target && target.baseUrl === baseUrl && target.authHeader.startsWith("Basic "), "production resolveLangfuseTarget did not resolve the loopback stack");

async function apiGet(pathWithQuery) {
  try {
    const response = await fetch(`${baseUrl}${pathWithQuery}`, {
      headers: { Authorization: authHeader },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    const body = await response.json().catch(() => null);
    return { status: response.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

const asArray = (body) => (body && Array.isArray(body.data) ? body.data : []);
const asObject = (body) => (body && typeof body === "object" ? (body.data && typeof body.data === "object" ? body.data : body) : {});

/** Observation/trace metadata value, tolerating the dotted production key or Langfuse's stripped key. */
function metaValue(container, shortKey) {
  const metadata = container?.metadata;
  if (!metadata || typeof metadata !== "object") return undefined;
  const direct = metadata[shortKey] ?? metadata[`langfuse.observation.metadata.${shortKey}`] ?? metadata[`langfuse.trace.metadata.${shortKey}`];
  if (direct !== undefined) return direct;
  for (const value of Object.values(metadata)) {
    if (value && typeof value === "object") {
      const nested = value[shortKey] ?? value[`langfuse.observation.metadata.${shortKey}`];
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

/** The exact score(s) production must post for one trace: stable id, value and comment all derive from the span. */
function expectedScoresFor(spanId, { pickSkill, readSkill }) {
  if (readSkill && pickSkill) {
    return [{ name: "hint_followed", value: 1, comment: `loaded:${skill}`, id: `skill-hints:hint_followed:${spanId}:${skill}` }];
  }
  if (readSkill) {
    // The judge fixture puts probability 0 on the skill, so production's missed-hint reason is score=0.00.
    return [{ name: "missed_hint", value: 1, comment: `${skill} (score=0.00)`, id: `skill-hints:missed_hint:${spanId}:${skill}` }];
  }
  return [{ name: "hint_followed", value: 0, comment: `unread:${skill}`, id: `skill-hints:hint_followed:${spanId}:${skill}` }];
}

async function pollReadback(traceId, spanId, expectedScores) {
  const deadline = performance.now() + readbackTimeoutMs;
  let snapshot;
  for (;;) {
    const [traceRes, observationsRes, scoresRes] = await Promise.all([
      apiGet(`/api/public/traces/${traceId}`),
      apiGet(`/api/public/observations?traceId=${traceId}&limit=100`),
      apiGet(`/api/public/scores?traceId=${traceId}&limit=100`),
    ]);
    snapshot = {
      traceStatus: traceRes.status,
      trace: asObject(traceRes.body),
      observations: asArray(observationsRes.body),
      scores: asArray(scoresRes.body),
      observationsStatus: observationsRes.status,
      scoresStatus: scoresRes.status,
    };
    const complete =
      snapshot.traceStatus === 200 &&
      snapshot.trace.id === traceId &&
      snapshot.observations.some(obs => obs?.id === spanId && obs?.traceId === traceId) &&
      expectedScores.every(expected => snapshot.scores.some(s => s?.name === expected.name && s?.id === expected.id && s?.value === expected.value && s?.traceId === traceId && s?.observationId === spanId));
    if (complete) return snapshot;
    if (performance.now() >= deadline) {
      throw Error(`Readback timeout: trace HTTP ${snapshot.traceStatus}, observations HTTP ${snapshot.observationsStatus} (${snapshot.observations.length}), scores HTTP ${snapshot.scoresStatus} (${snapshot.scores.length})`);
    }
    await new Promise(resolve => setTimeout(resolve, 2_000));
  }
}

function assertCorrelatedReadback(snapshot, traceId, spanId, cwdBasename, expectedScores, pickSkill) {
  assert.equal(snapshot.traceStatus, 200, `trace readback returned HTTP ${snapshot.traceStatus}, expected 200`);
  assert.equal(snapshot.trace.id, traceId, "readback trace id does not match the logged traceId");
  const tags = snapshot.trace.tags;
  assert.ok(Array.isArray(tags), "readback trace carries no tags array");
  for (const expectedTag of ["skill-hints", "agent:main", pickSkill ? "hinted" : "no-hint"]) {
    assert.ok(tags.includes(expectedTag), `readback trace is missing production tag ${expectedTag}`);
  }
  if (!pickSkill) assert.ok(!tags.includes("hinted"), "readback trace unexpectedly carries the hinted tag");
  assert.equal(String(metaValue(snapshot.trace, "project")), cwdBasename, "trace metadata project does not match the work folder name");

  const matched = snapshot.observations.filter(obs => obs?.id === spanId);
  assert.equal(matched.length, 1, `expected exactly one ingested observation with the logged spanId, found ${matched.length}`);
  const observation = matched[0];
  assert.equal(observation.traceId, traceId, "ingested observation is not correlated to the logged traceId");
  assert.equal(String(metaValue(observation, "hintedCount")), pickSkill ? "1" : "0", "observation metadata hintedCount does not match the judge outcome");
  assert.equal(String(metaValue(observation, "topSkill")), skill, "observation metadata topSkill does not match the synthetic skill");
  assert.equal(String(metaValue(observation, "agentKind")), "main", "observation metadata agentKind is not main");
  assert.equal(String(metaValue(observation, "cwd")), cwdBasename, "observation metadata cwd is not the work folder name");

  const traceScores = snapshot.scores.filter(s => s?.traceId === traceId);
  assert.equal(traceScores.length, expectedScores.length, `expected exactly ${expectedScores.length} production score(s) for the trace, found ${traceScores.length}`);
  for (const expected of expectedScores) {
    const matching = traceScores.filter(s => s?.name === expected.name && s?.id === expected.id);
    assert.equal(matching.length, 1, `expected exactly one ${expected.name} score with the production stable id, found ${matching.length}`);
    const score = matching[0];
    assert.equal(score.value, expected.value, `${expected.name} score value does not match the production outcome`);
    assert.equal(score.observationId, spanId, "score observationId does not match the logged spanId");
    assert.equal(score.comment, expected.comment, "score comment does not match the production marker");
    if (score.dataType !== undefined) assert.equal(score.dataType, "NUMERIC", "score dataType is not NUMERIC");
  }
  return observation;
}
const ownerBefore = hashOwnerConfig();

const fullCanary = `SYNTH-LIVE-CANARY-FULL-${randomUUID()}`;
const noneCanary = `SYNTH-LIVE-CANARY-NONE-${randomUUID()}`;
const hintedCanary = `SYNTH-LIVE-CANARY-HINTED-${randomUUID()}`;
const missedCanary = `SYNTH-LIVE-CANARY-MISSED-${randomUUID()}`;
const canaries = [fullCanary, noneCanary, hintedCanary, missedCanary];
scrubValues.push(...canaries);

let fixture;
let judge;
let root;
let failure;
const turns = [];
const judgments = [];
let activePrompt = "";
let judgePicksSkill = true;
let readSkillOnTurn = false;

try {
  fixture = await startLoopbackFixture({
    scriptedReply(body, { tools }) {
      if (!JSON.stringify(body.messages).includes(activePrompt)) return;
      turns.push(body);
      // On a read phase the first chat request emits a real read tool call;
      // OMP executes it and the follow-up request (now carrying the tool
      // result) finishes the turn as text.
      const hasToolResult = Array.isArray(body.messages) && body.messages.some(message => message?.role === "tool");
      if (readSkillOnTurn && !hasToolResult && tools?.includes("read")) {
        return { tool: { name: "read", args: { path: `skill://${skill}` } } };
      }
      return { text: "fixture done" };
    },
  });
  judge = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/systemone") {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    judgments.push(body);
    const criteria = body.questions?.skill?.criteria ?? {};
    const noneKey = Object.hasOwn(criteria, "none") ? "none" : "__no_skill__";
    const winner = judgePicksSkill ? skill : noneKey;
    const probabilities = Object.fromEntries(
      Object.keys(criteria).map(key => [key, key === winner ? 1 : 0]),
    );
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      answers: { skill: { type: "choice", choice: winner, confidence: 1, probabilities } },
      usage: { input_tokens: 5, output_tokens: 1 },
    }));
  });
  await new Promise((resolve, reject) => {
    judge.once("error", reject);
    judge.listen(0, "127.0.0.1", resolve);
  });
  root = createIsolatedEnv({
    repoRoot: packageRoot("skill-hints"),
    label: "langfuse-live",
    providerEnv: {
      HTTP_PROXY: fixture.url,
      HTTPS_PROXY: fixture.url,
      NO_PROXY: "127.0.0.1,localhost",
      OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "false",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${baseUrl}/api/public/otel/v1/traces`,
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: otlpHeader,
      LANGFUSE_BASE_URL: baseUrl,
      LANGFUSE_PUBLIC_KEY: publicKey,
      LANGFUSE_SECRET_KEY: secretKey,
    },
    overlayExtra: ["skillful: false", "modelRoles:", "  judge: judge-fixture/select"],
  });

  // The isolated overlay disables host OTLP export for every other live
  // run; this proof is exactly about that export, so flip the sandbox copy
  // (asserting the key exists rather than silently assuming telemetry
  // flows). The owner's real config is never touched: this edits only the
  // generated overlay inside the sandbox root.
  const overlayBefore = readFileSync(root.overlayFile, "utf8");
  assert.equal(overlayBefore.split("otlpExportEnabled: false").length - 1, 1, "isolated overlay does not contain the expected otlpExportEnabled: false");
  writeFileSync(root.overlayFile, overlayBefore.replace("otlpExportEnabled: false", "otlpExportEnabled: true"), "utf8");

  writeModelsYaml(root.agentDir, fixture.port);
  appendFileSync(path.join(root.agentDir, "models.yml"), [
    "  judge-fixture:",
    `    baseUrl: http://127.0.0.1:${judge.address().port}`,
    "    api: typesafe",
    "    apiKey: fixture-only",
    "    models:",
    "      - id: select",
    "        name: Fixture judge",
    "        input: [text]",
    "        contextWindow: 64000",
    "        maxTokens: 1024",
    "",
  ].join("\n"));

  const skillDir = path.join(root.agentDir, "skills", skill);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(skillDir, "SKILL.md"), [
    "---",
    `name: ${skill}`,
    "description: A workflow for comparing thermocouples against a reference thermometer.",
    "---",
    "",
    "Fixture skill body.",
  ].join("\n"));

  // OMP keeps OTEL_* values from its .env files out of the extension's
  // process.env; the host exporter reads them from there, and the
  // extension's loadOtelEnv merges the same file for score targeting.
  // Provide the identical values in both places (process env above, this
  // sandbox-local .env here) so neither reader depends on the other.
  writeFileSync(path.join(root.agentDir, ".env"), [
    `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${baseUrl}/api/public/otel/v1/traces`,
    `OTEL_EXPORTER_OTLP_TRACES_HEADERS=${otlpHeader}`,
    "",
  ].join("\n"), "utf8");

  const configDir = path.join(root.agentDir, "skill-hints");
  mkdirSync(configDir, { recursive: true });
  const cwdBasename = path.basename(root.workDir);

  async function runPhase(phaseName, telemetryPayload, canary, { pickSkill = true, readSkill = false } = {}) {
    judgePicksSkill = pickSkill;
    readSkillOnTurn = readSkill;
    writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ telemetryPayload }), "utf8");
    const promptText = `Explain how to check a thermocouple against a reference thermometer. Run marker ${canary}`;
    activePrompt = promptText;
    const logPath = path.join(configDir, "hints.log");
    const logBefore = existsSync(logPath) ? statSync(logPath).size : 0;
    const judgmentsBefore = judgments.length;
    const turnsBefore = turns.length;

    const run = await runOmp(
      [...root.ompArgs.filter(arg => arg !== "--no-skills"), "--model", `${FIXTURE_PROVIDER}/pin`, "-p", promptText],
      { env: root.env, cwd: root.workDir, timeoutMs: 30_000 },
    );
    assert.equal(run.code, 0, run.stderr ? scrub(run.stderr) : "OMP did not exit normally");
    assert.match(run.stdout, /fixture done/, "OMP did not finish the turn");
    assert.equal(judgments.length, judgmentsBefore + 1, "OMP consulted the judge exactly once for this prompt");
    assert.ok(String(judgments.at(-1)?.state?.request ?? "").includes(canary), "the judge request did not carry this phase's prompt");
    const criteria = judgments.at(-1)?.questions?.skill?.criteria ?? {};
    assert.ok(Object.hasOwn(criteria, skill), "the synthetic skill was offered to the judge");
    // A read phase is two chat requests: the read tool call, then the
    // follow-up carrying its result. An unread phase is one.
    assert.equal(turns.length, turnsBefore + (readSkill ? 2 : 1), "OMP did not complete the expected chat requests for this prompt");
    const firstTurn = JSON.stringify(turns[turnsBefore]?.messages ?? "");
    if (pickSkill) {
      assert.match(firstTurn, /Matched skill\(s\) for this turn/, "OMP did not forward the hint to the chat model");
      assert.ok(firstTurn.includes(`read skill://${skill}`), "the forwarded hint does not name the synthetic skill");
    } else {
      assert.doesNotMatch(firstTurn, /Matched skill\(s\) for this turn/, "a hint was injected even though the judge chose none");
      assert.ok(!firstTurn.includes(`read skill://${skill}`), "the chat model was told to read the skill even though the judge chose none");
    }
    if (readSkill) {
      const followUp = JSON.stringify(turns.at(-1)?.messages ?? "");
      assert.ok(followUp.includes("Fixture skill body."), "the follow-up chat request does not carry the real read result containing the skill body");
    }

    const freshLog = existsSync(logPath) ? readFileSync(logPath).subarray(logBefore).toString("utf8") : "";
    const entries = freshLog.split("\n")
      .map(line => { try { return JSON.parse(line); } catch { return undefined; } })
      .filter(entry => entry !== undefined);
    const judgeLines = entries.filter(entry => entry?.event === "judge" && typeof entry.traceId === "string" && typeof entry.spanId === "string");
    assert.ok(judgeLines.length >= 1, "hints.log has no judge line with a span context for this prompt");
    const judgeLine = judgeLines.at(-1);
    const expectedHash = createHash("sha256").update(promptText).digest("hex").slice(0, 12);
    assert.equal(judgeLine.promptHash, expectedHash, "the judge log line does not belong to this phase's prompt");
    assert.deepEqual(judgeLine.hinted, pickSkill ? [skill] : [], "the judge log line does not match this phase's judge outcome");
    const { traceId, spanId } = judgeLine;
    assert.match(traceId, /^[0-9a-f]{32}$/);
    assert.match(spanId, /^[0-9a-f]{16}$/);
    assert.notEqual(traceId, "0".repeat(32), "OMP handed the extension an all-zero traceId");
    assert.notEqual(spanId, "0".repeat(16), "OMP handed the extension an all-zero spanId");

    if (readSkill) {
      const loadLines = entries.filter(entry => entry?.event === "load" && entry?.name === skill);
      assert.ok(loadLines.length >= 1, "hints.log has no load line for the real skill read");
      const loadLine = loadLines.at(-1);
      assert.equal(loadLine.ref, `skill://${skill}`, "the load line does not carry the real read reference");
      assert.equal(loadLine.wasHinted, pickSkill, "the load line wasHinted does not match this phase's judge outcome");
      assert.equal(loadLine.traceId, traceId, "the load line traceId does not match the judge line");
    }

    const expectedScores = expectedScoresFor(spanId, { pickSkill, readSkill });
    const snapshot = await pollReadback(traceId, spanId, expectedScores);
    const observation = assertCorrelatedReadback(snapshot, traceId, spanId, cwdBasename, expectedScores, pickSkill);

    if (telemetryPayload === "full") {
      assert.ok(observation.input !== undefined && observation.input !== null, "full-payload phase: ingested observation has no input");
      assert.ok(JSON.stringify(observation.input).includes(canary), "full-payload phase: observation input does not contain the synthetic marker");
    } else {
      assert.ok(observation.input == null && observation.output == null, "payload-disabled phase: ingested observation unexpectedly carries input/output");
      const serialized = JSON.stringify({ trace: snapshot.trace, observations: snapshot.observations, scores: snapshot.scores });
      for (const phaseCanary of canaries) {
        assert.ok(!serialized.includes(phaseCanary), "payload-disabled phase: a synthetic marker leaked into the Langfuse readback");
      }
      assert.ok(!serialized.includes("langfuse.observation.input"), "payload-disabled phase: payload attribute key leaked into the readback");
    }
    const scoreSummary = expectedScores.map(expected => `${expected.name}=${expected.value}`).join(", ");
    console.log(`PASS langfuse-live ${phaseName}: correlated trace ${traceId.slice(0, 8)}… + exact ${scoreSummary} score; payload ${telemetryPayload === "full" ? "present (positive control)" : "absent"}`);
  }

  await runPhase("full-payload", "full", fullCanary);
  await runPhase("payload-disabled", "none", noneCanary);
  await runPhase("hinted-read", "none", hintedCanary, { pickSkill: true, readSkill: true });
  await runPhase("unhinted-read", "none", missedCanary, { pickSkill: false, readSkill: true });

  assert.deepEqual(diffManifests(ownerBefore, hashOwnerConfig()), [], "owner OMP configuration changed");
  console.log("PASS langfuse-live: real OMP trace ingestion + exact production score readback verified against ephemeral Langfuse v3; owner config untouched");
} catch (error) {
  failure = error;
} finally {
  if (judge) {
    judge.closeAllConnections?.();
    await new Promise(resolve => judge.close(() => resolve()));
  }
  if (fixture && !await fixture.close()) {
    failure ??= new Error("loopback fixture did not close");
  }
  if (root && !await root.cleanup()) {
    console.error(`Temporary OMP profile still in use: ${root.root}`);
    failure ??= new Error("isolated sandbox cleanup failed");
  }
}

if (failure) {
  console.error(`FAIL langfuse-live: ${scrub(failure instanceof Error ? failure.message : String(failure))}`);
  process.exit(1);
}
