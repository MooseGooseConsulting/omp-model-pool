// Real-host exercises for the *installed* search-guard and skill-hints.
// marketplace.mjs is the only caller: it installs the shipped plugins into
// an isolated profile and passes that profile here. No `-e` source override
// is used, so these prove the installed copies load and behave in OMP.
// This module has no standalone entry point.
//
// Host shape: { agentDir, workDir, rootDir, sessionDir, overlayFile, env,
// timeoutMs? }. `overlayFile` is the profile's baseline overlay; each
// exercise derives its own overlay by appending its extra keys to a copy,
// leaving the baseline untouched for the next exercise.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runOmp } from "../live/omp-runner.mjs";
import { FIXTURE_PROVIDER, startLoopbackFixture, writeModelsYaml } from "./loopback.mjs";

const skill = "fixture-calibration";
const skillPrompt = "Explain the steps for checking a thermocouple against a reference thermometer.";
const searchTool = "mcp__tavily_search";
const rejectedQuery = "thermocouple calibration reference laboratory sensor accuracy procedure";
const allowedQuery = "How can I calibrate a thermocouple against a reference thermometer?";
const searchPrompt = "Search the synthetic calibration fixture.";

function overlayFor(host, fileName, overlayExtra) {
  const file = path.join(host.rootDir, fileName);
  writeFileSync(file, `${readFileSync(host.overlayFile, "utf8")}\n${overlayExtra.join("\n")}\n`);
  return file;
}

// Installed extensions load from the profile registry: no --no-extensions/-e.
function promptArgs(host, overlayFile, { tools = true } = {}) {
  return [
    "--config", overlayFile,
    "--session-dir", host.sessionDir,
    "--no-prewalk", "--no-title", "--no-context-files", "--no-lsp", "--no-skills", "--no-rules",
    ...(tools ? ["--tools", "read"] : []),
  ];
}

async function prompt(host, args, text) {
  const run = await runOmp([...args, "--model", `${FIXTURE_PROVIDER}/pin`, "-p", text], {
    env: host.env,
    cwd: host.workDir,
    timeoutMs: host.timeoutMs ?? 30_000,
  });
  assert.equal(run.code, 0, run.stderr || "OMP did not exit normally");
  assert.match(run.stdout, /fixture done/, run.stderr || "OMP did not finish the turn");
}

export async function exerciseSearchGuard(host, { mounted = false } = {}) {
  const expectedQueries = [rejectedQuery, allowedQuery];
  const turns = [];
  const fixture = await startLoopbackFixture({
    scriptedReply(body, { tools }) {
      if (!JSON.stringify(body.messages).includes(searchPrompt)) return;
      turns.push(body);
      const query = expectedQueries[turns.length - 1];
      if (query && mounted && tools.includes("bash")) {
        return { tool: { name: "bash", args: { command: `${searchTool} -j '${JSON.stringify({ query })}'` } } };
      }
      if (query && tools.includes(searchTool)) return { tool: { name: searchTool, args: { query } } };
      return { text: "fixture done" };
    },
  });
  try {
    writeModelsYaml(host.agentDir, fixture.port);
    const journal = path.join(host.rootDir, "mcp-calls.jsonl");
    writeFileSync(journal, "");
    writeFileSync(path.join(host.workDir, ".mcp.json"), JSON.stringify({
      mcpServers: {
        tavily: {
          type: "stdio",
          command: process.execPath,
          args: [fileURLToPath(new URL("./extension-mcp.mjs", import.meta.url)), journal],
        },
      },
    }));
    const args = [
      ...promptArgs(host, overlayFor(host, mounted ? "overlay-search-guard-mounted.yml" : "overlay-search-guard-direct.yml", [
        "mcp:", "  shared: false", "  evalNamespaces: false", "  startupTimeoutMs: 0",
        ...(mounted ? [] : ["tools:", "  commands: false"]),
      ]), { tools: false }),
      "--only-mcp", "tavily",
    ];
    await prompt(host, args, searchPrompt);
    assert.equal(turns.length, 3, "OMP called chat after each MCP tool attempt");
    const toolResults = turn => JSON.stringify(turn.messages.filter(message => message.role === "tool"));
    if (mounted) {
      assert.ok(JSON.stringify(turns[0].messages).includes(searchTool), "OMP advertised the mounted MCP command");
    } else {
      assert.ok(turns[0].tools?.some(tool => tool.function?.name === searchTool), "OMP advertised the fixture MCP tool");
    }
    const calls = readFileSync(journal, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    assert.deepEqual(calls.map(call => call.arguments.query), [allowedQuery], "only the accepted query reached MCP");
    assert.match(toolResults(turns[1]), /Blocked mcp__tavily_search/, "OMP delivered the guard's rewrite to the model");
    assert.match(toolResults(turns[2]), /fixture search reached the MCP handler/);
  } finally {
    assert.equal(await fixture.close(), true, "loopback fixture closed");
  }
  console.log(`PASS search-guard: real OMP intercepted the ${mounted ? "mounted command" : "direct tool"} before MCP`);
}

export async function exerciseSkillHints(host) {
  const judgments = [];
  const turns = [];
  let judgePicksNone = false;
  const fixture = await startLoopbackFixture({
    scriptedReply(body) {
      if (JSON.stringify(body.messages).includes(skillPrompt)) {
        turns.push(body);
        return { text: "fixture done" };
      }
    },
  });
  const judge = createServer(async (request, response) => {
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
    const winner = judgePicksNone ? noneKey : skill;
    const probabilities = Object.fromEntries(
      Object.keys(criteria).map(key => [key, key === winner ? 1 : 0]),
    );
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      answers: { skill: { type: "choice", choice: winner, confidence: 1, probabilities } },
      usage: { input_tokens: 5, output_tokens: 1 },
    }));
  });
  try {
    await new Promise((resolve, reject) => {
      judge.once("error", reject);
      judge.listen(0, "127.0.0.1", resolve);
    });
    writeModelsYaml(host.agentDir, fixture.port);
    appendFileSync(path.join(host.agentDir, "models.yml"), [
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
    const skillDir = path.join(host.agentDir, "skills", skill);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, "SKILL.md"), [
      "---",
      `name: ${skill}`,
      "description: A workflow for comparing thermocouples against a reference thermometer.",
      "---",
      "",
      "Fixture skill body.",
    ].join("\n"));
    const args = promptArgs(host, overlayFor(host, "overlay-skill-hints.yml", [
      "skillful: false", "modelRoles:", "  judge: judge-fixture/select",
    ])).filter(arg => arg !== "--no-skills");
    // Positive control, then a true negative: the same prompt and judge
    // request, but the fixture puts probability 1 on "none" instead of the
    // skill. The judge is consulted exactly once per prompt either way;
    // only the injected hint differs.
    const exercise = async expectedHint => {
      judgePicksNone = !expectedHint;
      const judgmentsBefore = judgments.length;
      const turnsBefore = turns.length;
      await prompt(host, args, skillPrompt);
      assert.equal(judgments.length, judgmentsBefore + 1, "OMP consulted the judge for this prompt");
      const judgment = judgments[judgmentsBefore];
      assert.equal(judgment.state.request, skillPrompt);
      assert.equal(judgment.questions.skill.type, "choice");
      assert.ok(Object.hasOwn(judgment.questions.skill.criteria, skill), "the installed synthetic skill was offered to the judge");
      const noneKey = Object.hasOwn(judgment.questions.skill.criteria, "none") ? "none" : "__no_skill__";
      assert.ok(Object.hasOwn(judgment.questions.skill.criteria, noneKey), "the judge was offered an explicit none option");
      assert.equal(turns.length, turnsBefore + 1, "OMP completed one chat request");
      const chat = JSON.stringify(turns[turnsBefore].messages);
      if (expectedHint) {
        assert.match(chat, /read skill:\/\/fixture-calibration/, "OMP forwarded the selected hint to the chat model");
        assert.match(chat, /Matched skill\(s\) for this turn/, "the hint intro reached the chat model");
      } else {
        assert.doesNotMatch(chat, /read skill:\/\/fixture-calibration/, "no hint was injected when the judge chose none");
        assert.doesNotMatch(chat, /Matched skill\(s\) for this turn/, "no hint intro was injected when the judge chose none");
      }
    };
    await exercise(true);
    await exercise(false);
  } finally {
    judge.closeAllConnections();
    const judgeError = await new Promise(resolve => judge.close(error => resolve(error)));
    assert.equal(judgeError, undefined, "judge fixture closed");
    assert.equal(await fixture.close(), true, "loopback fixture closed");
  }
  console.log("PASS skill-hints: real OMP resolved a native choice, sent the hint, and withheld it when the judge chose none");
}
