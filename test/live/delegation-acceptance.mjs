import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FIXTURE_PROVIDER, startLoopbackFixture, writeModelsYaml } from "../e2e/loopback.mjs";
import { makeChallenge, matchesChallenge } from "./challenge.mjs";
import { catalogEntryVerdict } from "./free-routes.mjs";
import { createFreeGateway, renderSmokeProvidersYaml, toSmokeSelector } from "./free-gateway.mjs";
import { createIsolatedEnv } from "./isolated-env.mjs";
import { findSessionFiles, parseJsonOutput, readTranscript, runOmp } from "./omp-runner.mjs";

// Buffer the bounded child reply before delivery. A provider asking to invoke
// tools is a failed test, never a reason to rewrite the finish reason to stop.
export function requireTextStream(body) {
  let stopped = false;
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith(":")) continue;
    if (!line.startsWith("data:")) throw Error("unexpected child stream framing");
    const data = line.slice(5).trim();
    if (data === "[DONE]") break;
    const frame = JSON.parse(data);
    if (frame.error || !Array.isArray(frame.choices)) throw Error("invalid child stream");
    for (const choice of frame.choices) {
      if (choice.delta?.tool_calls || choice.delta?.function_call || choice.message || choice.error ||
          (choice.finish_reason != null && choice.finish_reason !== "stop")) throw Error("unexpected child action");
      if (choice.finish_reason === "stop") stopped = true;
    }
  }
  if (!stopped) throw Error("incomplete child stream");
}

export async function verifyDelegatedRecovery(route, apiKey) {
  if (route?.provider !== "openrouter" || route.entry?.id !== route.catalogId ||
      route.selector !== `openrouter/${route.catalogId}` || !catalogEntryVerdict(route.entry, "openrouter").free) {
    throw Error("invalid delegated free route");
  }
  if (!apiKey?.trim()) throw Error("missing delegated credential");
  const target = toSmokeSelector(route.selector);
  const first = `${FIXTURE_PROVIDER}/slow-a`;
  const pin = `${FIXTURE_PROVIDER}/pin`;
  const challenge = makeChallenge();
  const root = createIsolatedEnv({
    repoRoot: fileURLToPath(new URL("../../packages/model-pool", import.meta.url)),
    label: "delegated-recovery", poolConfig: { slow: [first, target], persistCounters: true },
    overlayExtra: ["modelRoles:", "  slow: pool/slow"],
  });
  const options = { cwd: root.workDir, env: root.env, timeoutMs: 120_000 };
  let fixture, gateway, delegated = false, calls = 0;
  try {
    assert.ok(!Object.values(root.env).includes(apiKey), "credential leaked to OMP");
    fixture = await startLoopbackFixture({ scriptedReply(body, { model, tools }) {
      if (model !== "pin" || !tools.includes("task")) return;
      if (delegated) return { text: "OK" };
      delegated = true;
      return { tool: { name: "task", args: {
        name: "recovery", agent: "scout", task: challenge.prompt, solutionSpace: "exact text only, no tools",
      } } };
    } });
    fixture.failModel("slow-a", { status: 400 });
    gateway = await createFreeGateway({ routes: [route], providerKeys: { openrouter: apiKey },
      async fetchImpl(url, init) {
        assert.ok(delegated && fixture.captures.some(c => c.model === "slow-a" && c.status === 400), "missing first failure");
        assert.ok(init.body.includes(challenge.expected), "missing child request");
        assert.equal(++calls, 1, "duplicate child request");
        const response = await fetch(url, init);
        if (!response.ok) return response;
        const body = await response.text();
        requireTextStream(body);
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const models = writeModelsYaml(root.agentDir, fixture.port);
    const yaml = renderSmokeProvidersYaml({ routes: [route], bearer: gateway.bearer, port: gateway.port });
    appendFileSync(models, yaml.split("\nproviders:\n")[1]);
    const agents = path.join(root.agentDir, "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(path.join(agents, "scout.md"), '---\nname: scout\ndescription: Synthetic reply only\nmodel: "@slow"\ntools: []\n---\nReturn exactly the requested text. Do not use tools.\n');
    const overlay = readFileSync(root.overlayFile, "utf8");
    const retry = overlay.replace("enabled: false\n  modelFallback: false\n  fallbackChains: {}", "enabled: true\n  modelFallback: true\n  fallbackOn: any");
    assert.notEqual(retry, overlay, "model fallback was not enabled");
    writeFileSync(root.overlayFile, retry);
    const listing = await runOmp(["models", "--json", "--no-extensions", "--config", root.overlayFile], options);
    const listed = parseJsonOutput(listing.stdout)?.models;
    assert.ok(listing.code === 0 && [first, target, pin].every(id => listed?.some(m => m.selector === id)), "missing recovery routes");
    const args = root.ompArgs.slice();
    args[args.indexOf("--tools") + 1] = "task";
    const run = await runOmp([...args, "--model", pin, "--thinking", "low", "-p", "Delegate the fixture task."], options);
    assert.equal(run.code, 0, "delegation host failed");
    const sessions = findSessionFiles(root.sessionDir).map(s => readTranscript(s.file));
    const parent = sessions.find(t => !t.header?.parentSession);
    const child = sessions.find(t => t.header?.parentSession);
    assert.ok(sessions.length === 2 && parent && child?.header.parentSession === parent.file, "expected one linked child");
    assert.equal(child.assistantModels[0], first, "child did not attempt the failing route");
    assert.ok(matchesChallenge(child, target, challenge.expected),
      `wrong child response (${child.lastAssistant?.stopReason}, ${child.lastAssistant?.text.length} chars)`);
    const results = readFileSync(parent.file, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line))
      .filter(e => e.customType === "async-result" || e.message?.role === "toolResult")
      .map(e => e.message?.content ?? e.content)
      .map(content => typeof content === "string" ? content : content.map(block => block.text).join(""))
      .filter(text => text.includes('status="completed"') && text.includes(challenge.expected));
    assert.ok(results.length === 1 && matchesChallenge(parent, pin, "OK"), "child result was not delivered to parent");
    assert.equal(calls, 1, "expected one live child request");
    assert.equal(JSON.parse(readFileSync(root.stateFile, "utf8")).counters.slow, 1, "fallback consumed the wrong slot");
  } finally {
    await Promise.all([gateway?.close(), fixture?.close(), root.cleanup().then(ok => assert.ok(ok, "child sandbox cleanup"))]);
  }
}
