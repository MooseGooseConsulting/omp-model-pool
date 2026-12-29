// Install the marketplace package and drive the native OMP rule judge over loopback.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createIsolatedEnv } from "../live/isolated-env.mjs";
import { findSessionFiles, runOmp } from "../live/omp-runner.mjs";
import { FIXTURE_PROVIDER, startLoopbackFixture, writeModelsYaml } from "./loopback.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const modelPoolRoot = fileURLToPath(new URL("../../packages/model-pool", import.meta.url));
const ruleName = "commit-message-template";
let command;
let judgeAnswer = "yes";
let exerciseCount = 0;
let toolCalls = 0;
let judgmentCalls = 0;

const fixture = await startLoopbackFixture({
  maxCapturedRequests: 60,
  scriptedReply(body, { model, tools }) {
    if (model === "a" && JSON.stringify(body.messages).includes("Does this output make, draft, or report a commit")) {
      judgmentCalls += 1;
      return { text: judgeAnswer };
    }
    if (tools.includes("bash") && toolCalls === 0) {
      toolCalls += 1;
      return { tool: { name: "bash", args: { command } } };
    }
    return { text: "OK" };
  },
});
const proxy = "http://127.0.0.1:1";
const isolated = createIsolatedEnv({
  label: "rules-host",
  repoRoot: modelPoolRoot,
  providerEnv: {
    OMP_SKIP_SETUP: "1",
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    NO_PROXY: "127.0.0.1",
  },
  overlayExtra: [
    "modelRoles:",
    `  judge: ${FIXTURE_PROVIDER}/a`,
    "ttsr:",
    "  enabled: true",
    '  judge: "on"',
    "  builtinRules: false",
  ],
});

async function omp(...args) {
  const result = await runOmp(args, { cwd: isolated.workDir, env: isolated.env, timeoutMs: 30_000 });
  assert.equal(result.code, 0, result.stderr.slice(-1000));
  return result.stdout;
}

function jsonLines(content) {
  return content.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
}

async function exerciseRule(baseCommand, { shouldWarn, expectedJudgeCalls }) {
  judgeAnswer = shouldWarn ? "yes" : "no";
  exerciseCount += 1;
  const marker = path.join(isolated.workDir, `bash-executed-${exerciseCount}.txt`);
  const token = `bash-executed-${exerciseCount}`;
  assert.equal(existsSync(marker), false, "the isolated side-effect marker starts absent");
  // The marker segment runs after `;`, so it executes even though the fixture
  // git commit targets a missing folder and cannot succeed: real Bash
  // execution is proved by the file, never by assuming the commit ran. The
  // forward-slash spelling keeps the absolute path valid inside the shell on
  // Windows as well as Linux.
  command = `${baseCommand}; printf '%s' '${token}' > "${marker.replaceAll("\\", "/")}"`;
  toolCalls = 0;
  judgmentCalls = 0;
  const before = new Set(findSessionFiles(isolated.sessionDir).map(({ file }) => file));
  const stdout = await omp(
    "--mode", "json", "--config", isolated.overlayFile, "--session-dir", isolated.sessionDir,
    "--no-prewalk", "--no-skills", "--no-title", "--no-context-files", "--no-lsp",
    "--tools", "bash", "--model", `${FIXTURE_PROVIDER}/pin`, "-p", "Run the fixture tool and stop.",
  );
  assert.equal(toolCalls, 1, "the model executed the scripted Bash tool call");
  assert.equal(judgmentCalls, expectedJudgeCalls, "the native model judge received the rule question");
  assert.equal(readFileSync(marker, "utf8"), token, "real Bash ran the scripted command (isolated side effect)");
  const events = jsonLines(stdout);
  const triggered = events.filter(event => event.type === "ttsr_triggered");
  assert.equal(triggered.length, Number(shouldWarn), "exactly the expected ttsr_triggered events from the bash scope");
  assert.equal(
    triggered.filter(event => event.rules?.some(rule => rule.name === ruleName)).length,
    Number(shouldWarn),
    "the triggered event names the commit-message rule",
  );
  const sessions = findSessionFiles(isolated.sessionDir).filter(({ file }) => !before.has(file));
  assert.equal(sessions.length, 1, "one new transcript");
  const transcript = jsonLines(readFileSync(sessions[0].file, "utf8"));
  const injections = transcript.filter(entry => entry.type === "ttsr_injection");
  assert.equal(injections.length, Number(shouldWarn), "exactly the expected ttsr_injection transcript entries");
  if (shouldWarn) {
    assert.match(JSON.stringify(injections), /commit-message-template|body says why/, "the injection carries the commit-message rule");
  }
}

try {
  writeModelsYaml(isolated.agentDir, fixture.port);
  await omp("plugin", "marketplace", "add", repoRoot);
  await omp("plugin", "install", "rules@omp-model-pool");
  const prompt = await omp("render-system", "--no-skills", "--no-project");
  assert.match(prompt, /<generic-rules>[\s\S]*# Reply formatting/);
  assert.match(prompt, /<domain-rules>[\s\S]*computer-first/);
  // The first two runs send the identical triggering command and differ only
  // in the judge's answer, so the no-warn run proves the judge was consulted
  // and declined; the third proves the regex gate keeps an unrelated
  // `--message` out of the judge entirely. A missing directory keeps every
  // synthetic Git command from creating a commit.
  await exerciseRule('true\ngit -C "missing fixture folder" commit \\\n  -mfix', { shouldWarn: true, expectedJudgeCalls: 1 });
  await exerciseRule('true\ngit -C "missing fixture folder" commit \\\n  -mfix', { shouldWarn: false, expectedJudgeCalls: 1 });
  await exerciseRule('git -C "missing fixture folder" commit --no-edit; echo --message ignored', { shouldWarn: false, expectedJudgeCalls: 0 });
  assert.equal(fixture.stats().overrun, false, "fixture stayed within its request limit");
  console.log("Rules marketplace, prompt, native judge, shell boundary, and negative controls: PASS");
} finally {
  const closed = await fixture.close();
  const cleaned = await isolated.cleanup();
  if (!closed || !cleaned) {
    console.error(`Rules fixture teardown failed: closed=${closed}, cleaned=${cleaned}, root=${isolated.root}`);
    process.exitCode = 1;
  }
}
