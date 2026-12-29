// Install the marketplace package and drive the native OMP rule judge over loopback.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createIsolatedEnv } from "../live/isolated-env.mjs";
import { findSessionFiles, runOmp } from "../live/omp-runner.mjs";
import { FIXTURE_PROVIDER, startLoopbackFixture, writeModelsYaml } from "./loopback.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const modelPoolRoot = fileURLToPath(new URL("../../packages/model-pool", import.meta.url));
const ruleName = "commit-message-template";
let command;
let toolCalls = 0;
let judgmentCalls = 0;

const fixture = await startLoopbackFixture({
  maxCapturedRequests: 60,
  scriptedReply(body, { model, tools }) {
    if (model === "a" && JSON.stringify(body.messages).includes("Does this output make, draft, or report a commit")) {
      judgmentCalls += 1;
      return { text: "yes" };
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

async function exerciseRule(nextCommand, shouldWarn) {
  command = nextCommand;
  toolCalls = 0;
  judgmentCalls = 0;
  const before = new Set(findSessionFiles(isolated.sessionDir).map(({ file }) => file));
  const stdout = await omp(
    "--mode", "json", "--config", isolated.overlayFile, "--session-dir", isolated.sessionDir,
    "--no-prewalk", "--no-skills", "--no-title", "--no-context-files", "--no-lsp",
    "--tools", "bash", "--model", `${FIXTURE_PROVIDER}/pin`, "-p", "Run the fixture tool and stop.",
  );
  assert.equal(toolCalls, 1, "the model executed the scripted Bash tool call");
  assert.equal(judgmentCalls, Number(shouldWarn), "the native model judge received the rule question");
  const events = jsonLines(stdout);
  assert.equal(events.some(event => event.type === "ttsr_triggered" && event.rules?.some(rule => rule.name === ruleName)), shouldWarn);
  const sessions = findSessionFiles(isolated.sessionDir).filter(({ file }) => !before.has(file));
  assert.equal(sessions.length, 1, "one new transcript");
  const transcript = jsonLines(readFileSync(sessions[0].file, "utf8"));
  assert.equal(transcript.some(entry => entry.type === "ttsr_injection"), shouldWarn);
}

try {
  writeModelsYaml(isolated.agentDir, fixture.port);
  await omp("plugin", "marketplace", "add", repoRoot);
  await omp("plugin", "install", "rules@omp-model-pool");
  const prompt = await omp("render-system", "--no-skills", "--no-project");
  assert.match(prompt, /<generic-rules>[\s\S]*# Reply formatting/);
  assert.match(prompt, /<domain-rules>[\s\S]*computer-first/);
  // A missing directory keeps the synthetic Git command from creating a commit.
  await exerciseRule('true\ngit -C "missing fixture folder" commit \\\n  -mfix', true);
  await exerciseRule('git -C "missing fixture folder" commit --no-edit; echo --message ignored', false);
  assert.equal(fixture.stats().overrun, false, "fixture stayed within its request limit");
  console.log("Rules marketplace, prompt, native judge, and shell boundary: PASS");
} finally {
  assert.equal(await fixture.close(), true, "loopback fixture closed");
  if (!await isolated.cleanup()) {
    console.warn(`Temporary OMP profile still in use: ${isolated.root}`);
  }
}
