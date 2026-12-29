import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { registerSkillHints } from "../dist/index.js";

const SPAN = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
const LANGFUSE = "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://langfuse.example/api/public/otel/v1/traces\nOTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Basic%20abc";
const PDF_HINT = { type: "choice", choice: "pdf", probabilities: { none: 0.03, pdf: 0.95, research: 0.02 }, confidence: 0.95 };
const clef = { provider: "cloudflare-workers-ai", model: "clef-flash" };
const luna = { provider: "openai", model: "gpt-6-luna" };
const PROMPT = "Please merge these two PDFs for me";

function readTurn(id, ref) {
  return [
    { type: "message", id, message: { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path: ref } }] } },
    { type: "message", id: `${id}-result`, message: { role: "toolResult", toolCallId: id, toolName: "read", isError: false } },
  ];
}

function harness(t, { served = clef, files = {}, branch = [], dotenv = LANGFUSE, skills, choice = PDF_HINT } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-hints-scores-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, ".omp", "agent");
  fs.mkdirSync(path.join(agentDir, "skill-hints"), { recursive: true });
  if (dotenv) fs.writeFileSync(path.join(agentDir, ".env"), dotenv);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(agentDir, name), typeof content === "string" ? content : JSON.stringify(content));

  const handlers = new Map();
  const spanAttrs = {};
  const posts = [];
  const notices = [];
  let judged = 0;
  const catalog = skills ?? [
    { name: "pdf", description: "Merge and split PDF files.", filePath: path.join(root, "skills", "pdf", "SKILL.md") },
    { name: "research", description: "Gather primary sources from docs.", filePath: path.join(root, "skills", "research", "SKILL.md") },
  ];
  const pi = {
    pi: { settings: {}, getActiveSkills: () => catalog, loadSkillsFromDir: async () => ({ skills: [] }), getAgentDir: () => agentDir },
    setLabel() {},
    registerMessageRenderer() {},
    sendMessage() {},
    on(event, fn) { handlers.set(event, fn); },
  };
  const loadJudgment = async () => ({
    journalJudgmentUsage: () => undefined,
    resolveJudge: ({ telemetry }) => ({
      withCandidate: async run => {
        const result = await run({ judge: async () => { judged++; return { ...served, answers: { skill: choice } }; } }, "native");
        const span = { isRecording: () => true, spanContext: () => SPAN, setAttribute: (k, v) => { spanAttrs[k] = v; } };
        void telemetry?.onChatUsage?.({ span });
        return result;
      },
    }),
  });
  const fetchImpl = async (url, init) => {
    posts.push(JSON.parse(init.body));
    return { ok: true };
  };
  registerSkillHints(pi, { loadJudgment, fetchImpl, env: {}, homeDir: root });
  const ctx = {
    agent: { kind: "main", name: "main", id: "main" },
    cwd: root,
    sessionManager: { getSessionId: () => "sess-1", getBranch: () => branch },
    modelRegistry: {},
    isIdle: () => true,
    ui: { notify: (text, level) => notices.push({ text, level }) },
  };
  const prompt = text => handlers.get("before_agent_start")({ reason: "prompt", prompt: text }, ctx);
  const read = ref => handlers.get("tool_result")({ toolName: "read", input: { path: ref } }, ctx);
  const fire = name => handlers.get(name)({}, ctx);
  const readLog = () => {
    const file = path.join(agentDir, "skill-hints", "hints.log");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line)) : [];
  };
  const scores = name => posts.filter(post => post.name === name);
  return { posts, notices, spanAttrs, prompt, read, fire, readLog, scores, judged: () => judged };
}

test("a hinted skill gets one final hint_followed score however many times the turn is flushed", async t => {
  const h = harness(t);
  assert.ok((await h.prompt(PROMPT))?.message);
  await h.fire("agent_end");
  await h.prompt("thanks");
  await h.fire("session_shutdown");
  await h.fire("session_shutdown");
  assert.equal(h.posts.length, 1);
  assert.deepEqual([h.posts[0].name, h.posts[0].value, h.posts[0].id], ["hint_followed", 0, `skill-hints:hint_followed:${SPAN.spanId}:pdf`]);
});

test("a hint read before the turn ends is scored followed once, and the later flushes add nothing", async t => {
  const h = harness(t);
  await h.prompt(PROMPT);
  await h.read("skill://pdf");
  await h.read("skill://pdf/SKILL.md");
  await h.fire("agent_end");
  await h.prompt("thanks");
  await h.fire("session_shutdown");
  assert.deepEqual(h.posts.map(post => [post.id, post.traceId, post.observationId, post.name, post.value, post.dataType, post.comment]), [[`skill-hints:hint_followed:${SPAN.spanId}:pdf`, SPAN.traceId, SPAN.spanId, "hint_followed", 1, "NUMERIC", "loaded:pdf"]]);
});

test("a retried prompt reuses its judgment, and a read on the retry scores the hint followed, once", async t => {
  const h = harness(t);
  await h.prompt(PROMPT);
  assert.equal(h.judged(), 1);
  // A retry of the same prompt is the same turn: its hint is not scored unread before the retry runs.
  assert.ok((await h.prompt(PROMPT))?.message);
  assert.equal(h.judged(), 1, "the retry reuses the judgment");
  await h.read("skill://pdf");
  await h.fire("agent_end");
  await h.fire("session_shutdown");
  assert.deepEqual(h.posts.map(post => [post.name, post.value, post.id]), [["hint_followed", 1, `skill-hints:hint_followed:${SPAN.spanId}:pdf`]]);
});

test("a retry that reaches its read before any flush scores followed once", async t => {
  const h = harness(t);
  await h.prompt(PROMPT);
  await h.read("skill://pdf");
  assert.ok((await h.prompt(PROMPT))?.message);
  assert.equal(h.judged(), 1, "the retry reuses the judgment even after the read, before any flush");
  await h.read("skill://pdf");
  await h.fire("session_shutdown");
  assert.deepEqual(h.posts, [{
    id: `skill-hints:hint_followed:${SPAN.spanId}:pdf`,
    traceId: SPAN.traceId,
    observationId: SPAN.spanId,
    name: "hint_followed",
    value: 1,
    dataType: "NUMERIC",
    comment: "loaded:pdf",
  }]);
});

test("missed_hint is posted once per skill with a stable id", async t => {
  const h = harness(t);
  await h.prompt(PROMPT);
  await h.read("skill://research");
  await h.read("skill://research");
  assert.deepEqual(h.scores("missed_hint").map(post => [post.id, post.traceId, post.observationId, post.name, post.value, post.dataType]), [[`skill-hints:missed_hint:${SPAN.spanId}:research`, SPAN.traceId, SPAN.spanId, "missed_hint", 1, "NUMERIC"]]);
  assert.match(h.scores("missed_hint")[0].comment, /^research \(/);
});

test("missed_hint is not posted for a skill named in the prompt, already in context, or excluded", async t => {
  const named = harness(t);
  assert.ok((await named.prompt(`${PROMPT}, and skill://research is open already`))?.message);
  await named.read("skill://research");
  assert.equal(named.scores("missed_hint").length, 0, "named in the prompt as skill://");

  const inContext = harness(t, { branch: readTurn("earlier", "skill://research") });
  assert.ok((await inContext.prompt(PROMPT))?.message);
  await inContext.read("skill://research");
  assert.equal(inContext.scores("missed_hint").length, 0, "re-read of a skill already in context");

  const excluded = harness(t, { files: { "skill-hints/config.json": { exclude: ["research"] } } });
  assert.ok((await excluded.prompt(PROMPT))?.message);
  await excluded.read("skill://research");
  assert.equal(excluded.scores("missed_hint").length, 0, "excluded by config");

  // Each of those still logs the load.
  assert.ok(named.readLog().some(entry => entry.event === "load" && entry.name === "research"));
});

test("a skill with a slash in its name is seen as read and scored followed", async t => {
  const skills = [{ name: "docs/pdf", description: "Merge and split PDF files.", filePath: path.join(os.tmpdir(), "nope", "SKILL.md") }];
  const choice = { type: "choice", choice: "docs/pdf", probabilities: { none: 0.03, "docs/pdf": 0.97 }, confidence: 0.97 };
  const h = harness(t, { skills, choice });
  assert.ok((await h.prompt(PROMPT))?.message);
  await h.read("skill://docs/pdf");
  assert.deepEqual(h.readLog().filter(entry => entry.event === "load").map(entry => [entry.name, entry.wasHinted]), [["docs/pdf", true]]);
  assert.deepEqual(h.posts.map(post => [post.name, post.value, post.comment]), [["hint_followed", 1, "loaded:docs/pdf"]]);
  // A file inside the skill is not a read of the skill.
  await h.read("skill://docs/pdf/forms.md");
  assert.equal(h.readLog().filter(entry => entry.event === "load").length, 1);
});

test("without a lead model configured, the judge role in config.yml is the lead model", async t => {
  const files = { "config.yml": "modelRoles:\n  judge: cloudflare-workers-ai/@cf/cloudflare/clef-flash\n" };
  const served = harness(t, { files, served: clef });
  assert.ok((await served.prompt(PROMPT))?.message, "the lead model answered");
  assert.equal(served.readLog().find(entry => entry.event === "judge").judgeLeadModel, "cloudflare-workers-ai/@cf/cloudflare/clef-flash");

  const fallback = harness(t, { files, served: luna });
  assert.equal(await fallback.prompt(PROMPT), undefined, "a fallback model gives no hint");
  const skip = fallback.readLog().find(entry => entry.event === "skip" && entry.reason === "judge-model-mismatch");
  assert.equal(skip.servedModel, "openai/gpt-6-luna");
  assert.equal(skip.judgeLeadModel, "cloudflare-workers-ai/@cf/cloudflare/clef-flash");
  assert.equal(fallback.readLog().some(entry => entry.event === "judge"), false);
  await fallback.fire("session_shutdown");
  assert.equal(fallback.posts.length, 0, "a discarded judgment scores nothing");
});

test("judgeLeadModel in the config wins over the judge role, and strictLeadModel false lets a fallback hint", async t => {
  const role = "modelRoles:\n  judge: cloudflare-workers-ai/@cf/cloudflare/clef-flash\n";
  const configured = harness(t, { files: { "config.yml": role, "skill-hints/config.json": { judgeLeadModel: "openai/gpt-6-luna" } }, served: luna });
  assert.ok((await configured.prompt(PROMPT))?.message);

  const lenient = harness(t, { files: { "config.yml": role, "skill-hints/config.json": { strictLeadModel: false } }, served: luna });
  assert.ok((await lenient.prompt(PROMPT))?.message);
  assert.equal(lenient.readLog().filter(entry => entry.event === "lead-model-substituted").length, 1);
});

test("with no lead model known, hints are given as before and one notice says the check is off", async t => {
  const h = harness(t, { served: luna });
  await h.fire("session_start");
  await h.fire("session_start");
  const notices = h.notices.filter(notice => /could not find which model is the judge/.test(notice.text));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "warning");
  assert.equal(h.readLog().filter(entry => entry.event === "lead-model-unknown").length, 1);
  assert.ok((await h.prompt(PROMPT))?.message);

  const known = harness(t, { files: { "config.yml": "modelRoles:\n  judge: openai/gpt-6-luna\n" } });
  await known.fire("session_start");
  assert.equal(known.notices.length, 0);

  const off = harness(t, { files: { "skill-hints/config.json": { strictLeadModel: false } } });
  await off.fire("session_start");
  assert.equal(off.notices.length, 0, "the check was turned off on purpose");
});

test("a threshold below 0.85 gets one notice and keeps its value", async t => {
  const h = harness(t, { files: { "config.yml": "modelRoles:\n  judge: cloudflare-workers-ai/@cf/cloudflare/clef-flash\n", "skill-hints/config.json": { threshold: 0.8 } } });
  await h.fire("session_start");
  await h.fire("session_start");
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /threshold 0\.8/);
  assert.equal(h.notices[0].level, "warning");
  await h.prompt(PROMPT);
  assert.equal(h.spanAttrs["skill_hints.threshold"], 0.8, "the configured value is used unchanged");

  const fine = harness(t, { files: { "config.yml": "modelRoles:\n  judge: cloudflare-workers-ai/@cf/cloudflare/clef-flash\n", "skill-hints/config.json": { threshold: 0.9 } } });
  await fine.fire("session_start");
  assert.equal(fine.notices.length, 0);
});

test("the judgment span carries the OMP session id and the project folder", async t => {
  const h = harness(t);
  await h.prompt(PROMPT);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.spanAttrs["langfuse.session.id"], "sess-1");
  assert.match(h.spanAttrs["langfuse.trace.metadata.project"], /^skill-hints-scores-/);
  assert.equal(h.spanAttrs["langfuse.trace.metadata.project"], h.spanAttrs["langfuse.observation.metadata.cwd"]);
});
