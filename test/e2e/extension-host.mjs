import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createIsolatedEnv } from "../live/isolated-env.mjs";
import { runOmp } from "../live/omp-runner.mjs";
import { FIXTURE_PROVIDER, startLoopbackFixture, writeModelsYaml } from "./loopback.mjs";

const packageRoot = (name) => fileURLToPath(new URL(`../../packages/${name}/`, import.meta.url));
const skill = "fixture-calibration";
const skillPrompt = "Explain the steps for checking a thermocouple against a reference thermometer.";
const searchTool = "mcp__tavily_search";
const rejectedQuery = "thermocouple calibration reference laboratory sensor accuracy procedure";
const allowedQuery = "How can I calibrate a thermocouple against a reference thermometer?";
const searchPrompt = "Search the synthetic calibration fixture.";

async function withHost(name, fixture, test, overlayExtra = []) {
  const root = createIsolatedEnv({
    repoRoot: packageRoot(name),
    label: name,
    providerEnv: { HTTP_PROXY: fixture.url, HTTPS_PROXY: fixture.url, NO_PROXY: "127.0.0.1" },
    overlayExtra,
  });
  try {
    writeModelsYaml(root.agentDir, fixture.port);
    await test(root);
  } finally {
    if (!await root.cleanup()) console.warn(`Temporary OMP profile still in use: ${root.root}`);
  }
}

async function prompt(root, args, text) {
  const run = await runOmp([...args, "--model", `${FIXTURE_PROVIDER}/pin`, "-p", text], {
    env: root.env,
    cwd: root.workDir,
    timeoutMs: 30_000,
  });
  assert.equal(run.code, 0, run.stderr || "OMP did not exit normally");
  assert.match(run.stdout, /fixture done/, run.stderr || "OMP did not finish the turn");
}

async function searchGuard({ mounted = false } = {}) {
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
    await withHost("search-guard", fixture, async root => {
      const journal = path.join(root.root, "mcp-calls.jsonl");
      writeFileSync(journal, "");
      writeFileSync(path.join(root.workDir, ".mcp.json"), JSON.stringify({
        mcpServers: {
          tavily: {
            type: "stdio",
            command: process.execPath,
            args: [fileURLToPath(new URL("./extension-mcp.mjs", import.meta.url)), journal],
          },
        },
      }));
      const args = [...root.ompArgs.slice(0, -2), "--only-mcp", "tavily"];
      await prompt(root, args, searchPrompt);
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
    }, [
      "mcp:", "  shared: false", "  evalNamespaces: false", "  startupTimeoutMs: 0",
      ...(mounted ? [] : ["tools:", "  commands: false"]),
    ]);
  } finally {
    await fixture.close();
  }
  console.log(`PASS search-guard: real OMP intercepted the ${mounted ? "mounted command" : "direct tool"} before MCP`);
}

async function skillHints() {
  const judgments = [];
  const turns = [];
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
    const probabilities = Object.fromEntries(
      Object.keys(body.questions?.skill?.criteria ?? {}).map(key => [key, key === skill ? 1 : 0]),
    );
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      answers: { skill: { type: "choice", choice: skill, confidence: 1, probabilities } },
      usage: { input_tokens: 5, output_tokens: 1 },
    }));
  });
  try {
    await new Promise((resolve, reject) => {
      judge.once("error", reject);
      judge.listen(0, "127.0.0.1", resolve);
    });
    await withHost("skill-hints", fixture, async root => {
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
      await prompt(root, root.ompArgs.filter(arg => arg !== "--no-skills"), skillPrompt);
      assert.equal(judgments.length, 1, "OMP sent one native judgment request");
      const [judgment] = judgments;
      assert.equal(judgment.state.request, skillPrompt);
      assert.equal(judgment.questions.skill.type, "choice");
      assert.ok(Object.hasOwn(judgment.questions.skill.criteria, skill), "the installed synthetic skill was offered to the judge");
      assert.equal(turns.length, 1, "OMP completed one chat request");
      assert.match(JSON.stringify(turns[0].messages), /read skill:\/\/fixture-calibration/, "OMP forwarded the selected hint to the chat model");
    }, ["skillful: false", "modelRoles:", "  judge: judge-fixture/select"]);
  } finally {
    judge.closeAllConnections();
    await new Promise(resolve => judge.close(resolve));
    await fixture.close();
  }
  console.log("PASS skill-hints: real OMP resolved a native choice and sent the hint");
}

const version = await runOmp(["--version"], { timeoutMs: 5_000 });
if (version.code === 0) {
  await skillHints();
  await searchGuard();
  await searchGuard({ mounted: true });
} else if (process.env.CI || process.env.OMP_BIN) {
  throw new Error("OMP is required for the extension host E2E");
} else {
  console.log("SKIP extension host E2E: no OMP binary available");
}
