import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import searchGuard, { createSearchGuard, DEFAULT_CONFIG, parseConfig } from "../dist/index.js";
import { appendDecision, settleDecisionLog } from "../dist/log.js";

const SOUP = "agentic robot cockpit ROS 2 MCP dashboard";
const SENTENCE = "A web dashboard that lets an AI agent and a human drive the same mobile robot";

test("recreates a log removed just before rotation", async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "search-guard-removed-"));
  try {
    const logFile = path.join(agentDir, "search-guard", "decisions.jsonl");
    await appendDecision(agentDir, { decision: "x".repeat(5 * 1024 * 1024) });
    rmSync(logFile);
    await appendDecision(agentDir, { decision: "replacement" });
    assert.equal(JSON.parse(readFileSync(logFile, "utf8")).decision, "replacement");
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("retries log rotation when the rotated destination becomes available", async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "search-guard-rotation-"));
  try {
    const logDir = path.join(agentDir, "search-guard");
    mkdirSync(logDir);
    const logFile = path.join(logDir, "decisions.jsonl");
    writeFileSync(logFile, "x".repeat(5 * 1024 * 1024));
    mkdirSync(`${logFile}.1`);
    await appendDecision(agentDir, { decision: "first" });
    assert.equal(readFileSync(logFile).length, 5 * 1024 * 1024);
    rmSync(`${logFile}.1`, { recursive: true });
    await appendDecision(agentDir, { decision: "second" });
    assert.equal(readFileSync(`${logFile}.1`).length, 5 * 1024 * 1024);
    assert.equal(JSON.parse(readFileSync(logFile, "utf8")).decision, "second");
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

function load({ agentDir = "/nonexistent-agent-dir", config, clock = { now: 0 }, context } = {}) {
  const decisions = [];
  let handler;
  createSearchGuard({ ...(config ? { config } : {}), log: entry => decisions.push(entry), now: () => clock.now })(
    { pi: { getAgentDir: () => agentDir }, on: (_event, fn) => { handler = fn; } },
  );
  const ctx = context ?? { agent: { kind: "main", name: "main", id: "Main" }, sessionManager: { getSessionId: () => "session-1" } };
  return { decisions, clock, call: (toolName, input, callCtx = ctx) => handler({ toolName, input }, callCtx) };
}

test("tools outside the guard are not touched or logged", async () => {
  const { call, decisions } = load();
  assert.equal(await call("web_search", { query: SOUP }), undefined);
  assert.equal(await call("mcp__firecrawl_scrape", { url: "https://example.com" }), undefined);
  assert.deepEqual(decisions, []);
});

test("a keyword list is stopped with a rewrite and a sentence runs", async () => {
  const { call, decisions } = load();
  const blocked = await call("mcp__exa_web_search_exa", { query: SOUP });
  assert.equal(blocked.block, true);
  assert.ok(blocked.reason.includes(SOUP), "the stop message echoes the query it stopped");
  assert.equal(await call("mcp__exa_web_search_exa", { query: SENTENCE }), undefined);
  assert.deepEqual(decisions.map(({ decision, class: name, reason }) => [decision, name, reason]), [
    ["block", "keyword_list", "keyword_list"],
    ["allow", "semantic", undefined],
  ]);
  assert.equal(decisions[0].query, SOUP);
  assert.equal(decisions[0].sessionId, "session-1");
});

test("site: runs on Firecrawl and Tavily and is stopped on Exa", async () => {
  const { call, decisions } = load();
  const query = "AI agent controlling a mobile robot from a web dashboard site:reddit.com";
  assert.equal(await call("mcp__firecrawl_search", { query }), undefined);
  assert.equal(await call("mcp__tavily_search", { query }), undefined);
  const exa = await call("mcp__exa_web_search_advanced_exa", { query });
  assert.equal(exa.block, true);
  assert.match(exa.reason, /includeDomains/);
  assert.deepEqual(decisions.map(entry => entry.decision), ["allow", "allow", "block"]);
  assert.deepEqual(decisions[2].operators, ["site:reddit.com"]);
});

test("an empty query is always stopped and only argument names are logged", async () => {
  const { call, decisions, clock } = load();
  for (let round = 0; round < 4; round++) {
    clock.now += 10_000;
    const result = await call("mcp__firecrawl_search", { objective: "private objective text" });
    assert.equal(result.block, true);
  }
  assert.deepEqual(decisions[0].inputKeys, ["objective"]);
  assert.equal(JSON.stringify(decisions).includes("private objective text"), false);
});

test("an agent is stopped at most twice in a row; a parallel batch counts once", async () => {
  const { call, decisions, clock } = load();
  const tool = "mcp__exa_web_search_exa";
  // Round one: three parallel calls, all stopped, one strike.
  for (let i = 0; i < 3; i++) assert.equal((await call(tool, { query: SOUP })).block, true);
  clock.now += 10_000;
  // Round two: stopped again, second strike.
  for (let i = 0; i < 3; i++) assert.equal((await call(tool, { query: SOUP })).block, true);
  clock.now += 10_000;
  // Round three: the whole batch runs, and its first call says why.
  const first = await call(tool, { query: SOUP });
  assert.equal(first.block, undefined);
  assert.ok(first.additionalContext.includes(tool), "the first call of the batch that runs carries a note");
  for (let i = 0; i < 2; i++) assert.equal(await call(tool, { query: SOUP }), undefined);
  assert.deepEqual(decisions.slice(6).map(entry => entry.decision), ["allow_after_teach", "allow_after_teach", "allow_after_teach"]);
  clock.now += 10_000;
  // The count starts over afterwards.
  assert.equal((await call(tool, { query: SOUP })).block, true);
});

test("quick sequential retries still reach the block limit", async () => {
  const { call, decisions, clock } = load();
  const outcomes = [];
  // Eight retries two seconds apart: each is inside three seconds of the one before it.
  for (let i = 0; i < 8; i++) {
    outcomes.push((await call("mcp__firecrawl_search", { query: SOUP }))?.block === true ? "block" : "run");
    clock.now += 2000;
  }
  assert.deepEqual(outcomes, ["block", "block", "block", "block", "run", "run", "block", "block"]);
  assert.deepEqual(decisions.map(entry => entry.decision), ["block", "block", "block", "block", "allow_after_teach", "allow_after_teach", "block", "block"]);
});

test("a good query resets the count, and agents are counted separately", async () => {
  const { call, clock } = load();
  const tool = "mcp__firecrawl_search";
  const other = { agent: { kind: "sub", name: "scout", id: "Scout1" }, sessionManager: { getSessionId: () => "session-1" } };
  assert.equal((await call(tool, { query: SOUP })).block, true);
  clock.now += 10_000;
  assert.equal((await call(tool, { query: SOUP })).block, true);
  clock.now += 10_000;
  assert.equal((await call(tool, { query: SOUP }, other)).block, true);
  assert.equal(await call(tool, { query: SENTENCE }), undefined);
  clock.now += 10_000;
  assert.equal((await call(tool, { query: SOUP })).block, true);
});

test("a host without session or agent details still gets the check", async () => {
  const throwing = { get agent() { throw new Error("no agent"); }, sessionManager: { getSessionId() { throw new Error("no session"); } } };
  const { call, decisions } = load({ context: throwing });
  assert.equal((await call("mcp__exa_web_search_exa", { query: SOUP })).block, true);
  assert.equal((await call("mcp__exa_web_search_exa", { query: SOUP }, {})).block, true);
  assert.deepEqual(decisions[0].agent, { kind: "", name: "", id: "" });
});

test("config: disabled, thresholds, added and removed tools", async () => {
  assert.deepEqual(parseConfig(undefined), DEFAULT_CONFIG);
  assert.deepEqual(parseConfig({ ratioThreshold: 5, minWords: 0, enabled: "yes", blockMinWords: 0, notes: "no", noteCooldownMs: -1 }), DEFAULT_CONFIG);
  assert.deepEqual(
    (({ blockMinWords, notes, noteCooldownMs }) => ({ blockMinWords, notes, noteCooldownMs }))(parseConfig({ blockMinWords: 4, notes: false, noteCooldownMs: 0 })),
    { blockMinWords: 4, notes: false, noteCooldownMs: 0 },
  );
  const custom = parseConfig({ ratioThreshold: 0.2, minWords: 3, tools: { mcp__custom_search: "exa", mcp__tavily_search: false, mcp__bad: "nope" } });
  assert.equal(custom.ratioThreshold, 0.2);
  assert.equal(custom.minWords, 3);
  assert.equal(custom.tools.mcp__custom_search, "exa");
  assert.equal("mcp__tavily_search" in custom.tools, false);
  assert.equal("mcp__bad" in custom.tools, false);
  assert.equal(custom.tools.mcp__firecrawl_search, "web");

  const { call } = load({ config: custom });
  assert.equal((await call("mcp__custom_search", { query: SOUP })).block, true);
  assert.equal(await call("mcp__tavily_search", { query: SOUP }), undefined);
  assert.equal(await load({ config: { ...DEFAULT_CONFIG, enabled: false } }).call("mcp__exa_web_search_exa", { query: SOUP }), undefined);
  assert.equal(await call("constructor", { query: SOUP }), undefined);
});

test("search-guard.json and SEARCH_GUARD_DISABLED are read from the agent dir", async t => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "search-guard-"));
  // One hook, in this order: hooks run first in, first out, so separate ones removed the directory while decision
  // writes were still landing in it, and a failure there left SEARCH_GUARD_DISABLED set for every later test.
  t.after(async () => {
    delete process.env.SEARCH_GUARD_DISABLED;
    await settleDecisionLog(agentDir);
    rmSync(agentDir, { recursive: true, force: true });
  });
  let handler;
  // The default export is what OMP loads; a second argument from the host is ignored.
  searchGuard({ pi: { getAgentDir: () => agentDir }, on: (_event, fn) => { handler = fn; } }, { config: { enabled: false } });
  const call = query => handler({ toolName: "mcp__exa_web_search_exa", input: { query } }, {});
  assert.equal((await call(SOUP)).block, true);
  writeFileSync(path.join(agentDir, "search-guard.json"), JSON.stringify({ enabled: false }));
  assert.equal(await call(SOUP), undefined);
  writeFileSync(path.join(agentDir, "search-guard.json"), "{ not json");
  assert.equal((await call(SOUP)).block, true);
  process.env.SEARCH_GUARD_DISABLED = "1";
  assert.equal(await call(SOUP), undefined);
});

test("decisions are appended to the log file in order", async t => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "search-guard-log-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  await Promise.all([1, 2, 3].map(n => appendDecision(agentDir, { n })));
  const lines = readFileSync(path.join(agentDir, "search-guard", "decisions.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(lines.map(line => line.n), [1, 2, 3]);
  assert.match(lines[0].ts, /^\d{4}-\d\d-\d\dT/);
});

test("settleDecisionLog resolves only once every queued decision is on disk", async t => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "search-guard-settle-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const file = path.join(agentDir, "search-guard", "decisions.jsonl");
  // The tool-call path does not await these, so the directory is not written yet.
  for (let n = 1; n <= 5; n++) void appendDecision(agentDir, { n });
  assert.equal(existsSync(file), false, "nothing is on disk before the queue is awaited");
  await settleDecisionLog(agentDir);
  assert.deepEqual(readFileSync(file, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line).n), [1, 2, 3, 4, 5]);
  await settleDecisionLog(path.join(agentDir, "unused"));
});

test("an empty query neither counts as a strike nor ends a batch that is being let through", async () => {
  const { call, decisions, clock } = load();
  for (const at of [0, 10_000]) {
    clock.now = at;
    assert.equal((await call("mcp__firecrawl_search", { query: SOUP })).block, true);
  }
  // Third batch: the limit is reached, so the batch runs. An empty call in the middle is stopped on its own.
  clock.now = 20_000;
  assert.equal((await call("mcp__firecrawl_search", { query: SOUP })).block, undefined);
  assert.equal((await call("mcp__firecrawl_search", { query: "" })).block, true);
  clock.now = 20_500;
  assert.equal(await call("mcp__firecrawl_search", { query: SOUP }), undefined, "the rest of the batch still runs");
  assert.deepEqual(decisions.map(entry => entry.decision), ["block", "block", "allow_after_teach", "block", "allow_after_teach"]);

  // Empty calls alone never use up the two blocks a keyword list gets.
  const fresh = load();
  for (let i = 0; i < 3; i++) {
    fresh.clock.now = i * 10_000;
    assert.equal((await fresh.call("mcp__firecrawl_search", {})).block, true);
  }
  fresh.clock.now = 40_000;
  assert.equal((await fresh.call("mcp__firecrawl_search", { query: SOUP })).block, true);
});

test("a very long query is logged in part, with its full length", async () => {
  const { call, decisions } = load();
  const long = `${SENTENCE} `.repeat(100).trim();
  assert.equal(await call("mcp__firecrawl_search", { query: long }), undefined);
  assert.equal(decisions[0].query.length, 2000);
  assert.equal(decisions[0].queryChars, long.length);
  assert.equal(decisions[0].class, "semantic", "the whole query is classified, not the logged part");
});

const HALF = "ROS 2 MCP server with built-in web UI visualization for AI agents controlling real robots 2026";

test("a partly-keyword query runs and the agent gets a note, at most once per cooldown", async () => {
  const { call, decisions, clock } = load();
  const tool = "mcp__exa_web_search_exa";
  const noted = await call(tool, { query: HALF });
  assert.equal(noted.block, undefined, "the call is not stopped");
  assert.ok(noted.additionalContext.includes("mcp__exa_web_search_exa"));
  assert.ok(noted.additionalContext.includes(`Your query: "${HALF}"`));
  // Inside the cooldown the same kind of query runs with nothing attached.
  clock.now += 60_000;
  assert.equal(await call(tool, { query: HALF }), undefined);
  // Another agent has its own cooldown.
  const other = { agent: { kind: "sub", name: "scout", id: "Scout1" }, sessionManager: { getSessionId: () => "session-1" } };
  assert.ok((await call(tool, { query: HALF }, other)).additionalContext.includes(tool));
  // After the cooldown the note comes again.
  clock.now += 10 * 60_000;
  assert.ok((await call(tool, { query: HALF })).additionalContext.includes(tool));
  assert.deepEqual(decisions.map(entry => [entry.decision, entry.note, entry.noteSkipped]), [
    ["allow_with_note", "few_connecting_words", undefined],
    ["allow", "few_connecting_words", "cooldown"],
    ["allow_with_note", "few_connecting_words", undefined],
    ["allow_with_note", "few_connecting_words", undefined],
  ]);
});

test("a short keyword string gets the note instead of a stop, and a stop starts the cooldown", async () => {
  const { call, decisions, clock } = load();
  const short = await call("mcp__firecrawl_search", { query: "agent-first robotics cockpit launched 2026" });
  assert.equal(short.block, undefined);
  assert.ok(short.additionalContext.includes("mcp__firecrawl_search"), "the note names the tool");
  assert.ok(short.additionalContext.includes('Your query: "agent-first robotics cockpit launched 2026"'), "the note echoes the query");
  assert.ok(short.additionalContext.includes("terms with no connecting words"), "the note says why it was flagged");
  assert.ok(short.additionalContext.includes("Instead of:") && short.additionalContext.includes("Write:"), "the note shows how to write the next query");
  assert.deepEqual([decisions[0].decision, decisions[0].note], ["allow_with_note", "short_keyword_string"]);

  const fresh = load();
  assert.equal((await fresh.call("mcp__firecrawl_search", { query: SOUP })).block, true);
  fresh.clock.now += 30_000;
  // The stop already explained how to write a query; a note seconds later would repeat it.
  assert.equal(await fresh.call("mcp__firecrawl_search", { query: HALF }), undefined);
  assert.equal(fresh.decisions[1].noteSkipped, "cooldown");
  assert.equal(decisions.length, 1);
  assert.equal(clock.now, 0);
});

test("an operator let through after the block limit is named as an operator", async () => {
  const { call, clock } = load();
  const query = "robot dashboards for AI agents site:github.com";
  for (const at of [0, 10_000]) {
    clock.now = at;
    assert.equal((await call("mcp__exa_web_search_exa", { query })).block, true);
  }
  clock.now = 20_000;
  const passed = await call("mcp__exa_web_search_exa", { query });
  assert.ok(passed.additionalContext.includes("site:github.com"), "the operator is named");
});

test("notes can be turned off or sent every time", async () => {
  const off = load({ config: { ...DEFAULT_CONFIG, notes: false } });
  assert.equal(await off.call("mcp__exa_web_search_exa", { query: HALF }), undefined);
  assert.equal(off.decisions[0].decision, "allow");
  // With notes off the call after the block limit runs silently, as before.
  for (const at of [10_000, 20_000]) {
    off.clock.now = at;
    assert.equal((await off.call("mcp__exa_web_search_exa", { query: SOUP })).block, true);
  }
  off.clock.now = 30_000;
  assert.equal(await off.call("mcp__exa_web_search_exa", { query: SOUP }), undefined);

  const always = load({ config: { ...DEFAULT_CONFIG, noteCooldownMs: 0 } });
  for (let i = 0; i < 3; i++) assert.ok((await always.call("mcp__tavily_search", { query: HALF })).additionalContext.includes("mcp__tavily_search"));
});
