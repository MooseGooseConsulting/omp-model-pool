// Real-OMP picker + rotation walkthrough over `omp --mode rpc` and loopback HTTP.
//
// Proves the full loop against a REAL `omp` process with ZERO mocks and ZERO
// external network calls:
//   1. Real `Bun.YAML` + real `Bun.Glob` (including nested brace+bracket globs,
//      unindented YAML sequences, and inline `modelRoles` mappings);
//   2. Named pool creation, with point-and-select member and effort editing,
//      including automatic thinking-picker skip for `reasoning: false` models
//      and `Change thinking level…` on an existing slot;
//   3. Chained real wire rotation: two sequential `omp -p` turns reading the
//      exact `model-pool.json` just saved by the picker (no OMP_MODEL_POOLS_JSON)
//      and asserting on the loopback HTTP server's wire captures that Turn 1
//      sends `b` with `reasoning_effort: "high"` and Turn 2 sends `a`.
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createIsolatedEnv, diffManifests, hashOwnerConfig, sweepAbandonedRoots } from "../live/isolated-env.mjs";
import { findSessionFiles, readTranscript, resolveOmpBin, runOmp } from "../live/omp-runner.mjs";
import { FIXTURE_PROVIDER, startLoopbackFixture } from "./loopback.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const POOL_PACKAGE = path.join(repoRoot, "packages", "model-pool");
const PROVIDER = FIXTURE_PROVIDER;
const STEP_TIMEOUT_MS = 30_000;

const transcript = [];
let failures = 0;

function say(line) {
  transcript.push(line);
  console.log(line);
}

function check(ok, what, detail = "") {
  say(`  [${ok ? "PASS" : "FAIL"}] ${what}${detail ? ` \u2014 ${detail}` : ""}`);
  if (!ok) failures += 1;
  return ok;
}

/** models.yml pointing at the local loopback server. */
function writeModels(agentDir, port) {
  const row = (id, extra = []) => [
    `      - id: ${id}`,
    `        name: ${id}`,
    "        input: [text]",
    "        contextWindow: 64000",
    "        maxTokens: 1024",
    ...extra,
  ];
  const ladder = (efforts, defaultLevel) => [
    "        reasoning: true",
    "        thinking:",
    "          mode: effort",
    `          efforts: [${efforts.join(", ")}]`,
    `          defaultLevel: ${defaultLevel}`,
    "        compat:",
    "          supportsReasoningEffort: true",
    "          thinkingFormat: openai",
  ];
  const yaml = [
    "providers:",
    `  ${PROVIDER}:`,
    `    baseUrl: "http://127.0.0.1:${port}/v1"`,
    "    api: openai-completions",
    "    apiKey: pool-fixture-key",
    "    models:",
    ...row("pin", ["        reasoning: false"]),
    ...row("b", ladder(["low", "medium", "high"], "low")),
    ...row("a", ["        reasoning: false"]),
    ...row("slow-a", ladder(["minimal", "low", "medium", "high", "xhigh", "max"], "low")),
    ...row("claude-opus-5-5", ladder(["low", "high", "max"], "high")),
    ...row("claude-opus-5-4", ladder(["low", "high"], "high")),
    ...row("text-embedding-3-small", ["        reasoning: false"]),
    ...row("gpt-image-1", ["        reasoning: false"]),
    ...row("disabled-model", ["        reasoning: false"]),
    "",
  ].join("\n");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "models.yml"), yaml, "utf8");
}

/** config.yml exercising inline flow `modelRoles`, unindented `enabledModels`, and real nested brace globs under Bun.Glob. */
function writeAgentConfig(agentDir) {
  const yaml = [
    `modelRoles: { default: ${PROVIDER}/b, slow: ${PROVIDER}/slow-a, smol: ${PROVIDER}/a }`,
    "startup:",
    "  showSplash: false",
    "  setupWizard: false",
    "enabledModels:",
    "- pool/*",
    `- ${PROVIDER}/claude-{opus,sonnet,haiku}-{5-[5-9]*,[6-9]*}`,
    `- ${PROVIDER}/{a,b,slow-[a-z]}`,
    `- ${PROVIDER}/text-embedding-3-small`,
    `- ${PROVIDER}/gpt-image-1`,
    "",
  ].join("\n");
  writeFileSync(path.join(agentDir, "config.yml"), yaml, "utf8");
  writeFileSync(
    path.join(agentDir, "model-pool.json"),
    `${JSON.stringify({ pools: {}, persistCounters: true }, null, 2)}\n`,
    "utf8",
  );
}

/** The person's choices, strictly by selecting from real `omp` dialogs. */
function script() {
  const labels = (req) => req.options.map((o) => (typeof o === "string" ? o : o.label));
  const sorted = (xs) => [...xs].sort();
  const expectedModels = sorted([`${PROVIDER}/a`, `${PROVIDER}/b`, `${PROVIDER}/claude-opus-5-5`, `${PROVIDER}/slow-a`]);
  return [
    {
      name: "menu",
      expect: (req) => req.method === "select" && req.title === "Model pool",
      detail: (req) => labels(req).join(" | "),
      answer: "Edit Pools",
    },
    {
      name: "role list",
      expect: (req) => {
        const l = labels(req);
        return req.method === "select" && ["New pool\u2026", "Back"].every((x) => l.includes(x));
      },
      detail: (req) => `${labels(req).slice(0, 6).join(" | ")} … (${labels(req).length} total)`,
      answer: "New pool\u2026",
    },
    {
      name: "new pool name",
      expect: (req) => req.method === "input" && req.title === "New pool name",
      detail: (req) => req.title,
      answer: "cheap-coders",
    },
    {
      name: "role menu",
      expect: (req) => req.method === "select" && labels(req).includes("Add model\u2026"),
      detail: (req) => labels(req).join(" | "),
      answer: "Add model\u2026",
    },
    {
      name: "model list (slot 1 — real Bun.Glob)",
      expect: (req) => req.method === "select" && JSON.stringify(sorted(labels(req))) === JSON.stringify(expectedModels),
      detail: (req) => `${labels(req).join(", ")} (claude-opus-5-5 matched; 5-4/disabled/embedding/image excluded)`,
      answer: `${PROVIDER}/b`,
    },
    {
      name: "thinking ladder (slot 1)",
      expect: (req) =>
        req.method === "select" && JSON.stringify(labels(req)) === JSON.stringify(["Default", "off", "low", "medium", "high"]),
      detail: (req) => labels(req).join(" | "),
      answer: "medium",
    },
    {
      name: "role menu",
      expect: (req) => req.method === "select" && labels(req).includes("Change thinking level\u2026"),
      detail: (req) => labels(req).join(" | "),
      answer: "Add model\u2026",
    },
    {
      name: "model list (slot 2 — non-reasoning)",
      expect: (req) => req.method === "select" && labels(req).includes(`${PROVIDER}/a`),
      detail: (req) => labels(req).join(", "),
      answer: `${PROVIDER}/a`,
    },
    // `a` has `reasoning: false`, so NO thinking dialog is shown; we return straight to the role menu!
    {
      name: "role menu (thinking skipped for reasoning:false)",
      expect: (req) => req.method === "select" && req.title.startsWith("pool/cheap-coders (2 "),
      detail: (req) => `${req.title.split(" — ")[0]} (thinking step skipped automatically)`,
      answer: "Change thinking level\u2026",
    },
    {
      name: "slot list",
      expect: (req) =>
        req.method === "select" &&
        JSON.stringify(labels(req)) === JSON.stringify([`1. ${PROVIDER}/b:medium`, `2. ${PROVIDER}/a`]),
      detail: (req) => labels(req).join(" | "),
      answer: `1. ${PROVIDER}/b:medium`,
    },
    {
      name: "thinking ladder (change slot 1)",
      expect: (req) =>
        req.method === "select" && JSON.stringify(labels(req)) === JSON.stringify(["Default", "off", "low", "medium", "high"]),
      detail: (req) => labels(req).join(" | "),
      answer: "high",
    },
    {
      name: "role menu",
      expect: (req) => req.method === "select" && labels(req).includes("Back"),
      detail: (req) => labels(req).join(" | "),
      answer: "Back",
    },
    {
      name: "role list",
      expect: (req) => req.method === "select" && labels(req).includes("pool/cheap-coders"),
      detail: (req) => `${labels(req).slice(0, 4).join(" | ")} …`,
      answer: "Back",
    },
  ];
}

/** Drive one `/model-pool` session over RPC; resolves on completion frame or short fallback. */
function drive(isolated, steps) {
  return new Promise((resolve) => {
    const bin = resolveOmpBin();
    const child = spawn(bin, ["--mode", "rpc", ...isolated.ompArgs], {
      cwd: isolated.workDir,
      env: isolated.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    let stderr = "";
    let index = 0;
    let done = false;
    let promptSent = false;
    const notices = [];
    let timer;

    const finish = (reason) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      resolve({ reason, notices, stderr });
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => finish(`timed out after ${STEP_TIMEOUT_MS / 1000}s waiting for step ${index + 1} (${steps[index]?.name ?? "end"})`),
        STEP_TIMEOUT_MS,
      );
    };
    const send = (frame) => child.stdin.write(`${JSON.stringify(frame)}\n`);

    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => finish(`could not execute omp (${err.message})`));
    child.on("close", () => finish(done ? "closed" : "omp exited early"));

    const handle = (msg) => {
      if (msg.type === "ready" && !promptSent) {
        promptSent = true;
        send({ id: "walk-1", type: "prompt", message: "/model-pool" });
        return;
      }
      // The walkthrough passes only when `/model-pool` itself reports success
      // after every scripted step: an extension command is acknowledged when
      // admitted and completes with one `prompt_result` carrying its id.
      if (msg.id === "walk-1" && msg.type === "response" && msg.success === false) {
        finish(`/model-pool was refused: ${msg.error ?? "unknown error"}`);
        return;
      }
      if (msg.id === "walk-1" && msg.type === "prompt_result") {
        if (msg.status !== "completed") {
          finish(`/model-pool ended with status ${msg.status}${msg.error?.message ? `: ${msg.error.message}` : ""}`);
        } else {
          finish(index === steps.length ? "script complete" : `/model-pool completed before step ${index + 1}`);
        }
        return;
      }
      if (msg.id === "walk-1" && msg.type === "response" && msg.data?.agentInvoked === false) {
        finish(index === steps.length ? "script complete" : `/model-pool completed before step ${index + 1}`);
        return;
      }
      if (msg.type !== "extension_ui_request") return;
      if (msg.method === "notify") {
        notices.push(msg.message);
        return;
      }
      if (!["select", "input", "confirm", "editor"].includes(msg.method)) return;
      arm();
      const step = steps[index];
      if (step === undefined) {
        finish(`unexpected extra ${msg.method} dialog: ${msg.title}`);
        return;
      }
      if (msg.method === "input" && step.name !== "new pool name") {
        say(`  ! host asked for TYPED input ("${msg.title}") \u2014 the picker must never need typing`);
        failures += 1;
        send({ type: "extension_ui_response", id: msg.id, cancelled: true });
        finish("typed input requested");
        return;
      }
      say(`  ${index + 1}. [${step.name}] ${msg.title}`);
      say(`       shows: ${step.detail(msg)}`);
      const ok = check(step.expect(msg), `${step.name} is what a person should see`);
      if (!ok) {
        send({ type: "extension_ui_response", id: msg.id, cancelled: true });
        finish(`step ${index + 1} (${step.name}) showed the wrong dialog`);
        return;
      }
      if (msg.method === "select") {
        const offered = (Array.isArray(msg.options) ? msg.options : []).map((o) => (typeof o === "string" ? o : o.label));
        if (!check(offered.includes(step.answer), `${step.name} offers the scripted answer`, `offered: ${offered.join(" | ")}; wanted: ${step.answer}`)) {
          send({ type: "extension_ui_response", id: msg.id, cancelled: true });
          finish(`step ${index + 1} (${step.name}) answer was not among the offered options`);
          return;
        }
      }
      say(`       selects: ${step.answer}`);
      send({ type: "extension_ui_response", id: msg.id, value: step.answer });
      index += 1;
    };

    // Decode as a stream so a multi-byte character split across chunks
    // (the "…" in "Add model…") is not corrupted.
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      buffer += d;
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length === 0) continue;
        try {
          handle(JSON.parse(line));
        } catch {
          // Non-JSON output is not a frame.
        }
      }
    });

    arm();
    setTimeout(() => {
      if (!promptSent && !done) {
        promptSent = true;
        send({ id: "walk-1", type: "prompt", message: "/model-pool" });
      }
    }, 8000);
  });
}

async function pickerFrame(isolated, args, request, accept) {
  const child = spawn(resolveOmpBin(), ["--mode", "rpc", ...isolated.ompArgs, ...args], {
    cwd: isolated.workDir, env: isolated.env, windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill(), STEP_TIMEOUT_MS);
  try {
    child.stdin.write(JSON.stringify({ id: "probe", ...request }) + "\n");
    for await (const line of lines) {
      if (!line.startsWith("{")) continue;
      const frame = JSON.parse(line);
      if (accept(frame)) return frame;
    }
    throw Error("OMP closed before answering " + request.type);
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill();
  }
}

async function reviewer(isolated, fixture, want) {
  const files = () => findSessionFiles(isolated.sessionDir).map(row => row.file);
  const before = new Set(files());
  const start = fixture.captures.length;
  fixture.setDelegationScript([{ name: "pool-review", agent: "reviewer" }]);
  const args = [...isolated.ompArgs];
  args[args.indexOf("--tools") + 1] = "task";
  const run = await runOmp([...args, "--model", `${PROVIDER}/pin`, "-p", "E2E_DELEGATE"], {
    cwd: isolated.workDir, env: isolated.env, timeoutMs: STEP_TIMEOUT_MS,
  });
  const fresh = files().filter(f => !before.has(f));
  const child = fresh.find(f => readTranscript(f).header?.parentSession);
  const turns = fixture.captures.slice(start).filter(c => c.tools.length && c.model !== "pin");
  check(run.code === 0 && turns.length === 1 && turns[0].model === want &&
    (want !== "b" || turns[0].reasoningEffort === "high") && child &&
    readTranscript(child).assistantModels.at(-1) === `${PROVIDER}/${want}`,
    "fresh reviewer used its configured member and effort", JSON.stringify(turns.map(c => [c.model, c.reasoningEffort])));
  if (!child) throw Error("missing reviewer transcript");
  return { child, parent: readTranscript(child).header.parentSession };
}

async function main() {
  say("picker + wire rotation walkthrough: real `omp`, selection only, loopback HTTP");
  const beforeHashes = hashOwnerConfig();
  sweepAbandonedRoots();

  const bin = resolveOmpBin();
  // Probe the binary with an allow-listed environment and a deadline, like
  // run-e2e.mjs: the operator's credentials and proxies never reach it.
  const probeEnv = {};
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    if (process.env[key] !== undefined) probeEnv[key] = process.env[key];
  }
  const probe = await runOmp(["--version"], { cwd: process.cwd(), env: probeEnv, timeoutMs: 30_000 });
  const version = probe.code === 0 ? probe.stdout.trim() : undefined;
  if (version === undefined) {
    check(false, "omp binary available", `could not execute ${bin}`);
    process.exitCode = 1;
    return;
  }
  check(true, "omp binary available", version);

  const fixture = await startLoopbackFixture();
  const isolated = createIsolatedEnv({
    poolConfig: undefined,
    repoRoot: POOL_PACKAGE,
    label: "picker-rpc",
    providerEnv: { HTTP_PROXY: fixture.url, HTTPS_PROXY: fixture.url, NO_PROXY: "127.0.0.1" },
  });
  try {
    writeModels(isolated.agentDir, fixture.port);
    writeAgentConfig(isolated.agentDir);
    const poolFile = path.join(isolated.agentDir, "model-pool.json");

    const outcome = await drive(isolated, script());
    check(outcome.reason === "script complete", "named pool editor completed", outcome.reason);

    const saved = existsSync(poolFile) ? JSON.parse(readFileSync(poolFile, "utf8")) : undefined;
    const expected = { pools: { "cheap-coders": [`${PROVIDER}/b:high`, `${PROVIDER}/a`] }, persistCounters: true };
    say(`\n  model-pool.json on disk: ${JSON.stringify(saved)}`);
    check(JSON.stringify(saved) === JSON.stringify(expected), "pool saved with per-slot thinking level", JSON.stringify(expected));
    if (outcome.reason !== "script complete") throw Error(outcome.stderr.slice(0, 800) || outcome.reason);
    await reviewer(isolated, fixture, "slow-a");

    const assigner = fileURLToPath(new URL("./model-hub-assign.mjs", import.meta.url));
    const assignment = spawn(process.env.BUN_BIN || "bun", [assigner, path.join(isolated.agentDir, "config.yml"), bin, ...isolated.ompArgs], {
      cwd: isolated.workDir, env: isolated.env, stdio: "inherit", windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      assignment.once("error", reject);
      assignment.once("exit", (code) => code === 0 ? resolve() : reject(Error(`Native role assignment exited ${code}`)));
    });
    // The assigner exits 0 only after its persisted-config poll sees
    // modelRoles.slow on the pool, with a pre-navigation snapshot proving
    // it was not already there. Reopen host state in a fresh RPC process
    // and require exactly one matching row carrying exactly one slow role,
    // rather than any row/role that happens to match.
    const reopened = await pickerFrame(isolated, [], { type: "get_model_picker", query: "cheap-coders" }, frame => frame.id === "probe");
    const matchingRows = (Array.isArray(reopened.data?.rows) ? reopened.data.rows : []).filter(r => r.provider === "pool" && r.id === "cheap-coders");
    const slowRoles = matchingRows.length === 1 ? (matchingRows[0].roles ?? []).filter(r => r.role === "slow") : [];
    check(
      matchingRows.length === 1 && slowRoles.length === 1 && !slowRoles[0].auto,
      "reopened native picker shows exactly one slow role on the pool",
      JSON.stringify(reopened.data?.rows),
    );
    const first = await reviewer(isolated, fixture, "b");
    await reviewer(isolated, fixture, "a");
    const status = await pickerFrame(isolated, ["--resume", first.parent], { type: "prompt", message: "/model-pool status" },
      frame => frame.type === "extension_ui_request" && frame.method === "notify" && frame.message.includes("current model:"));
    const dispatch = status.message.split("\n").find(line => line.includes("dispatch reviewer"));
    check(dispatch?.includes("@slow") && dispatch.includes("pool/cheap-coders") && dispatch.includes(PROVIDER + "/b") && dispatch.includes("slot 1 of 2"),
      "first reviewer's status still explains its own wire identity after the second pick", dispatch);
    const resumeStart = fixture.captures.length;
    const resume = await runOmp([...isolated.ompArgs, "--resume", first.child, "-p", "Reply with exactly: OK"], {
      cwd: isolated.workDir, env: isolated.env, timeoutMs: STEP_TIMEOUT_MS,
    });
    const resumed = fixture.captures.slice(resumeStart).filter(c => c.tools.length);
    check(resume.code === 0 && resumed.length === 1 && resumed[0].model === "b", "first reviewer kept its model on a resumed turn", JSON.stringify(resumed.map(c => c.model)));

    // Chain real wire rotation using ONLY the `model-pool.json` just saved by the picker!
    for (const [turnNo, wantModel, wantHigh] of [
      [1, "b", true],
      [2, "a", false],
    ]) {
      const capStart = fixture.captures.length;
      const res = await runOmp(
        [...isolated.ompArgs, "--model", "pool/cheap-coders", "--thinking", "low", "-p", "Reply with exactly: OK"],
        { cwd: isolated.workDir, env: isolated.env, timeoutMs: STEP_TIMEOUT_MS },
      );
      check(res.code === 0 && !res.timedOut, `chained rotation turn ${turnNo} completed`, `exit=${String(res.code)}`);
      const turns = fixture.captures.slice(capStart).filter((c) => Array.isArray(c.tools) && c.tools.length > 0);
      check(
        turns.length === 1 && turns[0].model === wantModel,
        `chained rotation turn ${turnNo} routed to ${wantModel} on wire`,
        turns.map((c) => `${c.model}@effort=${String(c.reasoningEffort)}`).join(", ") || "(none)",
      );
      if (wantHigh) {
        check(
          turns[0]?.reasoningEffort === "high",
          `chained rotation turn ${turnNo} applied :high effort on wire`,
          `effort=${String(turns[0]?.reasoningEffort)}`,
        );
      } else {
        check(
          turns[0]?.reasoningEffort !== "high",
          `chained rotation turn ${turnNo} did not apply :high to bare slot`,
          `effort=${String(turns[0]?.reasoningEffort)}`,
        );
      }
    }

    // The full-screen editor needs its own pools and agents, so it isolates itself.
    const screen = fileURLToPath(new URL("./pool-screen.mjs", import.meta.url));
    check(spawnSync(process.env.BUN_BIN || "bun", [screen], { stdio: "inherit", windowsHide: true, timeout: 180_000 }).status === 0,
      "full-screen pool editor walkthrough");

    if (failures > 0 && outcome.stderr.trim().length > 0) say(`  omp stderr (first 800 chars): ${outcome.stderr.trim().slice(0, 800)}`);
  } finally {
    await fixture.close();
    await isolated.cleanup();
  }

  const changed = diffManifests(beforeHashes, hashOwnerConfig());
  check(changed.length === 0, "owner configuration untouched", changed.length === 0 ? "all hashes unchanged" : changed.join(", "));
  say(`\npicker + wire rotation walkthrough: ${failures === 0 ? "PASS" : `${failures} FAILED`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`picker walkthrough crashed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 2;
});
