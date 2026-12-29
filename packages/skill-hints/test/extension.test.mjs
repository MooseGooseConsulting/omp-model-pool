import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { registerSkillHints } from "../dist/index.js";

function makeHarness(t, { answer, spanContext, recording = true, dotenv = "" }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-hints-ext-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, ".omp", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  if (dotenv) fs.writeFileSync(path.join(agentDir, ".env"), dotenv);

  const handlers = new Map();
  const renderers = new Map();
  const spanAttrs = {};
  const postedScores = [];
  const skills = [
    { name: "pdf", description: "Merge and split PDF files.", filePath: path.join(root, "skills", "pdf", "SKILL.md") },
    { name: "research", description: "Gather primary sources from docs.", filePath: path.join(root, "skills", "research", "SKILL.md") },
  ];

  const pi = {
    pi: {
      settings: {},
      getActiveSkills: () => skills,
      loadSkillsFromDir: async () => ({ skills: [] }),
      getAgentDir: () => agentDir,
    },
    setLabel() {},
    registerMessageRenderer(customType, fn) { renderers.set(customType, fn); },
    sendMessage() {},
    on(event, fn) { handlers.set(event, fn); },
  };

  // Mimics oh-my-pi's exact recordJudgmentTelemetry control flow:
  // nativeJudge fires report(...) synchronously without awaiting, enters onChatUsage up to its first await,
  // and immediately returns `result` to askJudge.
  const loadJudgment = async () => ({
    journalJudgmentUsage: () => undefined,
    resolveJudge: ({ telemetry }) => ({
      withCandidate: async run => {
        const result = await run({ judge: async () => answer }, "native");
        const span = {
          isRecording: () => recording,
          spanContext: () => spanContext,
          setAttribute: (k, v) => { spanAttrs[k] = v; },
        };
        void telemetry?.onChatUsage?.({ span });
        return result;
      },
    }),
  });

  const fetchImpl = async (url, init) => {
    postedScores.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
    return { ok: true };
  };

  registerSkillHints(pi, { loadJudgment, fetchImpl, env: {}, homeDir: root });

  const ctx = {
    agent: { kind: "main", name: "main", id: "main" },
    cwd: root,
    sessionManager: { getSessionId: () => "sess-1", getBranch: () => [] },
    modelRegistry: {},
    isIdle: () => true,
  };

  const readLog = () => {
    const file = path.join(agentDir, "skill-hints", "hints.log");
    return fs.readFileSync(file, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  };

  return { handlers, renderers, spanAttrs, postedScores, ctx, readLog };
}

test("extension logs real traceId synchronously, reads OMP .env for Langfuse, tracks ;-joined loads, and flushes unread hints on shutdown", async t => {
  const validSpan = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
  const h = makeHarness(t, {
    spanContext: validSpan,
    dotenv: [
      "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://langfuse.moosegoose.xyz/api/public/otel/v1/traces",
      "OTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Basic%20testtoken",
      "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=full",
    ].join("\n"),
    answer: {
      provider: "cloudflare-workers-ai",
      model: "clef-flash",
      answers: {
        skill: { type: "choice", choice: "pdf", probabilities: { none: 0.04, pdf: 0.91, research: 0.05 }, confidence: 0.9 },
      },
    },
  });

  assert.ok(h.renderers.has("skill-hint"), "custom TUI renderer registered");

  const result = await h.handlers.get("before_agent_start")({ reason: "prompt", prompt: "Please merge these two PDFs for me" }, h.ctx);
  assert.ok(result?.message);
  assert.equal(result.message.details.judgeModel, "cloudflare-workers-ai/clef-flash");

  // Flush microtask queue so onChatUsage finishes attaching attributes
  await new Promise(r => setImmediate(r));
  assert.equal(h.spanAttrs["langfuse.observation.metadata.topSkill"], "pdf");
  assert.ok(h.spanAttrs["langfuse.observation.input"], "input payload captured from OMP .env");

  const judgeLog = h.readLog().find(e => e.event === "judge");
  assert.equal(judgeLog.traceId, validSpan.traceId, "traceId must be logged synchronously on judge entry");
  assert.equal(judgeLog.spanId, validSpan.spanId);

  // Batched `;`-joined read loads hinted `pdf` AND unhinted `research`
  await h.handlers.get("tool_result")({ toolName: "read", input: { path: "README.md;skill://pdf;skill://research" } }, h.ctx);
  await new Promise(r => setImmediate(r));

  assert.equal(h.postedScores.length, 2);
  assert.deepEqual(
    h.postedScores.map(s => [s.body.name, s.body.value, s.body.traceId, s.auth]),
    [
      ["hint_followed", 1, validSpan.traceId, "Basic testtoken"],
      ["missed_hint", 1, validSpan.traceId, "Basic testtoken"],
    ],
  );
});

test("unread hint flushes hint_followed=0 on session_shutdown and NonRecordingSpan posts nothing", async t => {
  const validSpan = { traceId: "11112222333344445555666677778888", spanId: "9999aaaabbbbcccc" };
  const h = makeHarness(t, {
    spanContext: validSpan,
    dotenv: "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://langfuse.moosegoose.xyz/api/public/otel/v1/traces\nOTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Basic%20abc",
    answer: {
      provider: "cloudflare-workers-ai",
      model: "clef-flash",
      answers: { skill: { type: "choice", choice: "pdf", probabilities: { none: 0.05, pdf: 0.90, research: 0.05 }, confidence: 0.88 } },
    },
  });
  await h.handlers.get("before_agent_start")({ reason: "prompt", prompt: "Please merge these two PDFs for me" }, h.ctx);
  await h.handlers.get("session_shutdown")({}, h.ctx);
  assert.equal(h.postedScores.length, 1);
  assert.equal(h.postedScores[0].body.name, "hint_followed");
  assert.equal(h.postedScores[0].body.value, 0);

  // NonRecordingSpan (all-zero IDs) must never post bogus scores or log fake traceId
  const nonRec = makeHarness(t, {
    recording: false,
    spanContext: { traceId: "00000000000000000000000000000000", spanId: "0000000000000000" },
    dotenv: "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://langfuse.moosegoose.xyz/api/public/otel/v1/traces\nOTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Basic%20abc",
    answer: {
      provider: "cloudflare-workers-ai",
      model: "clef-flash",
      answers: { skill: { type: "choice", choice: "pdf", probabilities: { none: 0.05, pdf: 0.90, research: 0.05 }, confidence: 0.88 } },
    },
  });
  await nonRec.handlers.get("before_agent_start")({ reason: "prompt", prompt: "Please merge these two PDFs for me" }, nonRec.ctx);
  await nonRec.handlers.get("session_shutdown")({}, nonRec.ctx);
  assert.equal(nonRec.postedScores.length, 0);
  assert.equal(nonRec.readLog().find(e => e.event === "judge").traceId, undefined);
});

test("no hint when the judge fails: malformed answers, timeouts, provider errors, non-native fallback, strict mismatch, and offline Langfuse emit zero hints and never throw", async t => {
  const validSpan = { traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", spanId: "bbbbbbbbbbbbbbbb" };

  // 1. Missing "none" in choice probabilities -> zero hints (fails closed, never assumes noneP=0)
  const missingNone = makeHarness(t, {
    spanContext: validSpan,
    answer: {
      provider: "cloudflare-workers-ai",
      model: "clef-flash",
      answers: { skill: { type: "choice", choice: "pdf", probabilities: { pdf: 0.95, research: 0.05 }, confidence: 0.95 } },
    },
  });
  assert.equal(await missingNone.handlers.get("before_agent_start")({ reason: "prompt", prompt: "Please merge these two PDFs for me" }, missingNone.ctx), undefined);
  assert.deepEqual(missingNone.readLog().find(e => e.event === "judge").hinted, []);

  // 2. NaN "none" or wrong answer type (noul instead of choice) -> zero hints
  const badType = makeHarness(t, {
    spanContext: validSpan,
    answer: {
      provider: "cloudflare-workers-ai",
      model: "clef-flash",
      answers: { skill: { type: "noul", noul: 0.99 } },
    },
  });
  assert.equal(await badType.handlers.get("before_agent_start")({ reason: "prompt", prompt: "Please merge these two PDFs for me" }, badType.ctx), undefined);

  // 3. Judge throws provider error -> returns undefined (no hint, no throw), logs judge-failed
  const rootErr = fs.mkdtempSync(path.join(os.tmpdir(), "skill-hints-fc-"));
  t.after(() => fs.rmSync(rootErr, { recursive: true, force: true }));
  const agentDir = path.join(rootErr, ".omp", "agent");
  fs.mkdirSync(path.join(agentDir, "skill-hints"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "skill-hints", "config.json"), JSON.stringify({
    judgeLeadModel: "cloudflare-workers-ai/@cf/cloudflare/clef-flash",
    strictLeadModel: true,
  }));

  const runCustom = async ({ withCandidate, fetchImpl }) => {
    const handlers = new Map();
    const pi = {
      pi: {
        settings: {},
        getActiveSkills: () => [{ name: "pdf", description: "Merge PDFs.", filePath: path.join(rootErr, "pdf", "SKILL.md") }],
        loadSkillsFromDir: async () => ({ skills: [] }),
        getAgentDir: () => agentDir,
      },
      setLabel() {},
      registerMessageRenderer() {},
      sendMessage() {},
      on(event, fn) { handlers.set(event, fn); },
    };
    registerSkillHints(pi, {
      loadJudgment: async () => ({ journalJudgmentUsage: () => undefined, resolveJudge: () => ({ withCandidate }) }),
      fetchImpl,
      env: {},
      homeDir: rootErr,
    });
    const ctx = {
      agent: { kind: "main", name: "main", id: "main" },
      cwd: rootErr,
      sessionManager: { getSessionId: () => "sess-fc", getBranch: () => [] },
      modelRegistry: {},
      isIdle: () => true,
    };
    return { handlers, ctx };
  };

  // 3a. Provider network failure
  const netFail = await runCustom({ withCandidate: async () => { throw new Error("ECONNREFUSED"); } });
  assert.equal(await netFail.handlers.get("before_agent_start")({ reason: "prompt", prompt: "Please merge these two PDFs for me" }, netFail.ctx), undefined);

  // 3b. Non-native chat fallback rejected inside withCandidate
  const chatFallback = await runCustom({
    withCandidate: async run => run({ judge: async () => ({ provider: "openai", model: "gpt-4o", answers: {} }) }, "chat"),
  });
  assert.equal(await chatFallback.handlers.get("before_agent_start")({ reason: "prompt", prompt: "Please merge these two PDFs for me" }, chatFallback.ctx), undefined);

  // 3c. Strict lead model mismatch -> rejected, returns undefined
  const strictMismatch = await runCustom({
    withCandidate: async run => run({
      judge: async () => ({
        provider: "openai",
        model: "gpt-6-luna",
        answers: { skill: { type: "choice", choice: "pdf", probabilities: { none: 0.01, pdf: 0.99 }, confidence: 0.99 } },
      }),
    }, "native"),
  });
  assert.equal(await strictMismatch.handlers.get("before_agent_start")({ reason: "prompt", prompt: "Please merge these two PDFs for me" }, strictMismatch.ctx), undefined);

  // 3d. Timeout exceeding SKILL_HINTS_TIMEOUT_MS -> fails closed to undefined
  const prevTimeout = process.env.SKILL_HINTS_TIMEOUT_MS;
  process.env.SKILL_HINTS_TIMEOUT_MS = "30";
  try {
    const timedOut = await runCustom({
      withCandidate: async (_run, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    });
    assert.equal(await timedOut.handlers.get("before_agent_start")({ reason: "prompt", prompt: "Please merge these two PDFs for me" }, timedOut.ctx), undefined);
  } finally {
    if (prevTimeout === undefined) delete process.env.SKILL_HINTS_TIMEOUT_MS;
    else process.env.SKILL_HINTS_TIMEOUT_MS = prevTimeout;
  }

  // 3e. Offline Langfuse /api/public/scores -> never throws during tool_result or session_shutdown
  fs.writeFileSync(path.join(agentDir, ".env"), "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://langfuse.invalid/api/public/otel/v1/traces\nOTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Basic%20abc");
  const offlineLf = await runCustom({
    withCandidate: async run => run({
      judge: async () => ({
        provider: "cloudflare-workers-ai",
        model: "clef-flash",
        answers: { skill: { type: "choice", choice: "pdf", probabilities: { none: 0.02, pdf: 0.98 }, confidence: 0.98 } },
      }),
    }, "native"),
    fetchImpl: async () => { throw new Error("ENOTFOUND"); },
  });
  const okHint = await offlineLf.handlers.get("before_agent_start")({ reason: "prompt", prompt: "Please merge these two PDFs for me" }, offlineLf.ctx);
  assert.ok(okHint?.message);
  await assert.doesNotReject(() => offlineLf.handlers.get("tool_result")({ toolName: "read", input: { path: "skill://pdf" } }, offlineLf.ctx));
  await assert.doesNotReject(() => offlineLf.handlers.get("session_shutdown")({}, offlineLf.ctx));
});
