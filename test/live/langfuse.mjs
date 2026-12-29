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
scrubValues.push(publicKey, secretKey, authHeader, authHeader.slice("Basic ".length));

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

async function pollReadback(traceId, spanId) {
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
      snapshot.scores.some(s => s?.name === "hint_followed" && s?.traceId === traceId && s?.observationId === spanId);
    if (complete) return snapshot;
    if (performance.now() >= deadline) {
      throw Error(`Readback timeout: trace HTTP ${snapshot.traceStatus}, observations HTTP ${snapshot.observationsStatus} (${snapshot.observations.length}), scores HTTP ${snapshot.scoresStatus} (${snapshot.scores.length})`);
    }
    await new Promise(resolve => setTimeout(resolve, 2_000));
  }
}

function assertCorrelatedReadback(snapshot, traceId, spanId, cwdBasename) {
  assert.equal(snapshot.traceStatus, 200, `trace readback returned HTTP ${snapshot.traceStatus}, expected 200`);
  assert.equal(snapshot.trace.id, traceId, "readback trace id does not match the logged traceId");
  const tags = snapshot.trace.tags;
  assert.ok(Array.isArray(tags), "readback trace carries no tags array");
  for (const expectedTag of ["skill-hints", "agent:main", "hinted"]) {
    assert.ok(tags.includes(expectedTag), `readback trace is missing production tag ${expectedTag}`);
  }
  assert.equal(String(metaValue(snapshot.trace, "project")), cwdBasename, "trace metadata project does not match the work folder name");

  const matched = snapshot.observations.filter(obs => obs?.id === spanId);
  assert.equal(matched.length, 1, `expected exactly one ingested observation with the logged spanId, found ${matched.length}`);
  const observation = matched[0];
  assert.equal(observation.traceId, traceId, "ingested observation is not correlated to the logged traceId");
  assert.equal(String(metaValue(observation, "hintedCount")), "1", "observation metadata hintedCount is not exactly 1");
  assert.equal(String(metaValue(observation, "topSkill")), skill, "observation metadata topSkill does not match the synthetic skill");
  assert.equal(String(metaValue(observation, "agentKind")), "main", "observation metadata agentKind is not main");
  assert.equal(String(metaValue(observation, "cwd")), cwdBasename, "observation metadata cwd is not the work folder name");

  const matchingScores = snapshot.scores.filter(s => s?.name === "hint_followed" && s?.traceId === traceId);
  assert.equal(matchingScores.length, 1, `expected exactly one hint_followed score for the trace, found ${matchingScores.length}`);
  const score = matchingScores[0];
  assert.equal(score.value, 0, "hint_followed score value is not exactly 0");
  assert.equal(score.observationId, spanId, "score observationId does not match the logged spanId");
  assert.equal(score.comment, `unread:${skill}`, "score comment does not match the production unread marker");
  assert.equal(score.id, `skill-hints:hint_followed:${spanId}:${skill}`, "score id does not match the production stable id");
  if (score.dataType !== undefined) assert.equal(score.dataType, "NUMERIC", "score dataType is not NUMERIC");
  return observation;
}
const ownerBefore = hashOwnerConfig();

const fullCanary = `SYNTH-LIVE-CANARY-FULL-${randomUUID()}`;
const noneCanary = `SYNTH-LIVE-CANARY-NONE-${randomUUID()}`;
scrubValues.push(fullCanary, noneCanary);

let fixture;
let judge;
let root;
let failure;
const turns = [];
const judgments = [];
let activePrompt = "";

try {
  fixture = await startLoopbackFixture({
    scriptedReply(body) {
      if (JSON.stringify(body.messages).includes(activePrompt)) {
        turns.push(body);
        return { text: "fixture done" };
      }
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
    const probabilities = Object.fromEntries(
      Object.keys(criteria).map(key => [key, key === skill ? 1 : 0]),
    );
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      answers: { skill: { type: "choice", choice: skill, confidence: 1, probabilities } },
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
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: `Authorization=Basic%20${encodeURIComponent(authHeader.slice("Basic ".length))}`,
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
    `OTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Basic%20${encodeURIComponent(authHeader.slice("Basic ".length))}`,
    "",
  ].join("\n"), "utf8");

  const configDir = path.join(root.agentDir, "skill-hints");
  mkdirSync(configDir, { recursive: true });
  const cwdBasename = path.basename(root.workDir);

  async function runPhase(phaseName, telemetryPayload, canary) {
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
    assert.equal(run.code, 0, run.stderr ? scrub(run.stderr.slice(-500)) : "OMP did not exit normally");
    assert.match(run.stdout, /fixture done/, "OMP did not finish the turn");
    assert.equal(judgments.length, judgmentsBefore + 1, "OMP consulted the judge exactly once for this prompt");
    assert.ok(String(judgments.at(-1)?.state?.request ?? "").includes(canary), "the judge request did not carry this phase's prompt");
    const criteria = judgments.at(-1)?.questions?.skill?.criteria ?? {};
    assert.ok(Object.hasOwn(criteria, skill), "the synthetic skill was offered to the judge");
    assert.equal(turns.length, turnsBefore + 1, "OMP completed one chat request for this prompt");

    const freshLog = existsSync(logPath) ? readFileSync(logPath).subarray(logBefore).toString("utf8") : "";
    const judgeLines = freshLog.split("\n")
      .map(line => { try { return JSON.parse(line); } catch { return undefined; } })
      .filter(entry => entry?.event === "judge" && typeof entry.traceId === "string" && typeof entry.spanId === "string");
    assert.ok(judgeLines.length >= 1, "hints.log has no judge line with a span context for this prompt");
    const judgeLine = judgeLines.at(-1);
    const expectedHash = createHash("sha256").update(promptText).digest("hex").slice(0, 12);
    assert.equal(judgeLine.promptHash, expectedHash, "the judge log line does not belong to this phase's prompt");
    const { traceId, spanId } = judgeLine;
    assert.match(traceId, /^[0-9a-f]{32}$/);
    assert.match(spanId, /^[0-9a-f]{16}$/);
    assert.notEqual(traceId, "0".repeat(32), "OMP handed the extension an all-zero traceId");
    assert.notEqual(spanId, "0".repeat(16), "OMP handed the extension an all-zero spanId");

    const snapshot = await pollReadback(traceId, spanId);
    const observation = assertCorrelatedReadback(snapshot, traceId, spanId, cwdBasename);

    if (telemetryPayload === "full") {
      assert.ok(observation.input !== undefined && observation.input !== null, "full-payload phase: ingested observation has no input");
      assert.ok(JSON.stringify(observation.input).includes(canary), "full-payload phase: observation input does not contain the synthetic marker");
    } else {
      assert.ok(observation.input == null && observation.output == null, "payload-disabled phase: ingested observation unexpectedly carries input/output");
      const serialized = JSON.stringify({ trace: snapshot.trace, observations: snapshot.observations, scores: snapshot.scores });
      assert.ok(!serialized.includes(canary), "payload-disabled phase: synthetic marker leaked into the Langfuse readback");
      assert.ok(!serialized.includes(fullCanary), "payload-disabled phase: earlier phase's marker leaked into this trace");
      assert.ok(!serialized.includes("langfuse.observation.input"), "payload-disabled phase: payload attribute key leaked into the readback");
    }
    console.log(`PASS langfuse-live ${phaseName}: correlated trace ${traceId.slice(0, 8)}… + exact hint_followed=0 score; payload ${telemetryPayload === "full" ? "present (positive control)" : "absent"}`);
  }

  await runPhase("full-payload", "full", fullCanary);
  await runPhase("payload-disabled", "none", noneCanary);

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
