import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { buildLangfuseAttributes, loadOtelEnv, postLangfuseScore, resolveLangfuseTarget, shouldCapturePayload } from "../dist/langfuse.js";

test("loadOtelEnv reads OMP's isolated agentDir/.env and lets process env override", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-hints-env-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, ".omp", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, ".env"), [
    "# OMP OTel config",
    'OTEL_EXPORTER_OTLP_ENDPOINT="https://langfuse.moosegoose.xyz/api/public/otel/v1/traces"',
    "OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic%20fromfile",
    "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=full",
  ].join("\n"));

  const merged = loadOtelEnv(agentDir, {}, root);
  assert.deepEqual(resolveLangfuseTarget(merged), {
    baseUrl: "https://langfuse.moosegoose.xyz",
    authHeader: "Basic fromfile",
  });
  assert.equal(shouldCapturePayload("auto", merged), true);

  const overridden = loadOtelEnv(agentDir, { OTEL_EXPORTER_OTLP_TRACES_HEADERS: "Authorization=Basic%20fromshell" }, root);
  assert.equal(resolveLangfuseTarget(overridden)?.authHeader, "Basic fromshell");
});

test("resolveLangfuseTarget prefers the OTLP endpoint origin over explicit Langfuse URL settings", () => {
  const auth = { LANGFUSE_PUBLIC_KEY: "pk-lf-x", LANGFUSE_SECRET_KEY: "sk-lf-y" };
  // The traces endpoint wins over the generic endpoint and both explicit URL settings.
  assert.equal(resolveLangfuseTarget({
    ...auth,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://otel.example/api/public/otel/v1/traces",
    OTEL_EXPORTER_OTLP_ENDPOINT: "https://generic.example/api/public/otel/v1/traces",
    LANGFUSE_BASE_URL: "https://explicit.example",
    LANGFUSE_HOST: "https://host.example",
  })?.baseUrl, "https://otel.example");
  assert.equal(resolveLangfuseTarget({
    ...auth,
    OTEL_EXPORTER_OTLP_ENDPOINT: "https://generic.example/api/public/otel/v1/traces",
    LANGFUSE_BASE_URL: "https://explicit.example",
  })?.baseUrl, "https://generic.example");
  // Without the Langfuse OTLP path marker there is no derivable origin, so the explicit URL wins.
  assert.equal(resolveLangfuseTarget({
    ...auth,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://otel.example/v1/traces",
    LANGFUSE_BASE_URL: "https://explicit.example/",
    LANGFUSE_HOST: "https://host.example",
  })?.baseUrl, "https://explicit.example");
});

test("buildLangfuseAttributes gates payload capture and postLangfuseScore rejects all-zero traceIds", async () => {
  const skill = { name: "research", description: "Gather primary sources", filePath: "/s/SKILL.md", ref: "skill://research" };
  const attrs = buildLangfuseAttributes({
    host: "laptop-1",
    agentKind: "main",
    agentName: "main",
    cwd: "/work/omp-model-pool",
    threshold: 0.8,
    contextChars: 3400,
    requestText: "Check the docs",
    contextText: "User: Earlier turn",
    shortlist: [skill],
    ranked: [{ skill, p: 0.9123 }],
    picked: [{ skill, p: 0.9123 }],
    noneP: 0.0412,
    confidence: 0.89,
    capturePayload: false,
  });
  assert.deepEqual(attrs["langfuse.trace.tags"], ["skill-hints", "agent:main", "hinted", "host:laptop-1"]);
  assert.equal(attrs["langfuse.observation.input"], undefined);
  assert.equal(attrs["langfuse.trace.metadata.project"], "omp-model-pool");
  assert.equal(attrs["langfuse.observation.metadata.cwd"], "omp-model-pool");
  assert.equal(attrs["langfuse.session.id"], undefined, "no session id given");

  let called = 0;
  const zeroRejected = await postLangfuseScore(
    { traceId: "00000000000000000000000000000000", observationId: "0000000000000000", name: "hint_followed", value: 1 },
    { baseUrl: "https://langfuse.example", authHeader: "Basic xyz" },
    async () => { called++; return { ok: true }; },
  );
  assert.equal(zeroRejected, false);
  assert.equal(called, 0);

  let sent;
  const ok = await postLangfuseScore(
    { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", observationId: "00f067aa0ba902b7", name: "hint_followed", value: 1, comment: "loaded:research" },
    { baseUrl: "https://langfuse.example", authHeader: "Basic xyz" },
    async (url, init) => { sent = { url, init }; return { ok: true }; },
  );
  assert.equal(ok, true);
  assert.equal(sent.url, "https://langfuse.example/api/public/scores");
  assert.equal(sent.init.method, "POST");
  assert.deepEqual(sent.init.headers, { "Content-Type": "application/json", Authorization: "Basic xyz" });
  assert.deepEqual(JSON.parse(sent.init.body), {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    observationId: "00f067aa0ba902b7",
    name: "hint_followed",
    value: 1,
    dataType: "NUMERIC",
    comment: "loaded:research",
  });

  // A score sent with an id carries it, so Langfuse replaces an earlier score for the same hint.
  await postLangfuseScore(
    { id: "skill-hints:hint_followed:00f067aa0ba902b7:research", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", observationId: "00f067aa0ba902b7", name: "hint_followed", value: 0 },
    { baseUrl: "https://langfuse.example", authHeader: "Basic xyz" },
    async (url, init) => { sent = { url, init }; return { ok: true }; },
  );
  assert.deepEqual(JSON.parse(sent.init.body), {
    id: "skill-hints:hint_followed:00f067aa0ba902b7:research",
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    observationId: "00f067aa0ba902b7",
    name: "hint_followed",
    value: 0,
    dataType: "NUMERIC",
  });
});

test("buildLangfuseAttributes sets the Langfuse session from a US-ASCII session id under 200 characters", () => {
  const skill = { name: "research", description: "Gather primary sources", filePath: "/s/SKILL.md", ref: "skill://research" };
  const build = sessionId => buildLangfuseAttributes({
    host: "laptop-1", sessionId, agentKind: "main", agentName: "main", cwd: "/work/my-project", threshold: 0.92, contextChars: 0,
    requestText: "x", shortlist: [skill], ranked: [], picked: [], noneP: 1, confidence: 0, capturePayload: false,
  });
  assert.equal(build("0198f3c2-7d1e-7b3a-9c55-0a1b2c3d4e5f")["langfuse.session.id"], "0198f3c2-7d1e-7b3a-9c55-0a1b2c3d4e5f");
  assert.equal(build("a".repeat(199))["langfuse.session.id"], "a".repeat(199));
  assert.equal(build("a".repeat(200))["langfuse.session.id"], undefined);
  assert.equal(build("sesi\u00f3n")["langfuse.session.id"], undefined);
  assert.equal(build("")["langfuse.session.id"], undefined);
  assert.equal(build(undefined)["langfuse.session.id"], undefined);
  assert.equal(build("s")["langfuse.trace.metadata.project"], "my-project");
  assert.equal(build("s")["langfuse.observation.metadata.cwd"], "my-project");
});
