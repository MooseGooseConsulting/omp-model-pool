// Isolated clean install, then per-package upgrade, of every shipped plugin.
// Synthetic local marketplace (inside the sandbox) copied from tracked
// production files; real OMP plugin CLI only — no `-e` source path anywhere,
// so runtime behaviour can only come from the installed plugins. Runtime
// proofs: the installed model-pool pool selector and the installed rules
// prompt marker. Skill-hints/search-guard behaviour lives in extension-host.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createIsolatedEnv, diffManifests, hashOwnerConfig } from "../live/isolated-env.mjs";
import { parseJsonOutput, runOmp } from "../live/omp-runner.mjs";
import { FIXTURE_PROVIDER, startLoopbackFixture, writeModelsYaml } from "./loopback.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const catalog = readJson(path.join(repoRoot, ".omp-plugin", "marketplace.json"));
const MARKETPLACE = catalog.name;
const PLUGINS = catalog.plugins.map(p => p.name);
const REQUIRED = new Map([
  ["model-pool", ["package.json", "src/index.ts", "src/catalog.ts"]],
  ["skill-hints", ["package.json", "src/index.ts"]],
  ["search-guard", ["package.json", "src/index.ts", "src/classify.ts", "src/log.ts"]],
  ["rules", ["package.json", "rules/reply-formatting.md", "rules/commit-message-template.md", "rules/computer-first.md"]],
]);
for (const name of PLUGINS) assert.ok(REQUIRED.has(name), `fixture entrypoints known for shipped plugin ${name}`);

const tokenFor = (role, plugin) => `omp-fixture-${role}-${plugin}`;
const otherRole = role => (role === "v1" ? "v2" : "v1");
function versionsFor(role) {
  return new Map(PLUGINS.map(name => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(readJson(path.join(repoRoot, "packages", name, "package.json")).version ?? "");
    assert.ok(match, `shipped version for ${name} is a semver triple`);
    return [name, `${match[1]}.${Number(match[2]) + (role === "v1" ? 1 : 2)}.0`];
  }));
}
function walkFiles(dir) {
  const out = [], queue = [dir];
  while (queue.length) {
    const current = queue.pop();
    for (const e of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, e.name);
      if (e.isDirectory() && e.name !== ".git" && e.name !== "node_modules") queue.push(full);
      else if (e.isFile()) out.push(full);
    }
  }
  return out;
}
function collectVersions(node, wanted, inherited, out) {
  if (Array.isArray(node)) return node.forEach(n => collectVersions(n, wanted, inherited, out));
  if (!node || typeof node !== "object") return;
  const id = node.id ?? node.pluginId ?? inherited;
  if (id === wanted && typeof node.version === "string") out.add(node.version);
  Object.values(node).forEach(v => collectVersions(v, wanted, id, out));
}

const ownerBefore = hashOwnerConfig();
const isolated = createIsolatedEnv({
  label: "marketplace",
  repoRoot: fileURLToPath(new URL("../../packages/model-pool", import.meta.url)),
  providerEnv: {
    OMP_SKIP_SETUP: "1", HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1",
    ...(process.env.BUN_BIN ? { BUN_BIN: process.env.BUN_BIN } : {}),
  },
});
const fixtureDir = path.join(isolated.root, "marketplace-fixture");
const fixturePrefix = fixtureDir + path.sep;

// Materialize one fixture version from tracked production files (fresh copy
// each role, so markers never stack), then point the catalog at it.
function buildFixture(role) {
  const versions = versionsFor(role);
  for (const plugin of PLUGINS) {
    const listed = spawnSync("git", ["ls-files", "-z", "--", `packages/${plugin}`],
      { cwd: repoRoot, env: isolated.env, encoding: "utf8", shell: false });
    assert.equal(listed.status, 0, `git ls-files for ${plugin}: ${(listed.stderr ?? "").slice(-500)}`);
    const copied = new Set();
    for (const file of listed.stdout.split("\0").filter(Boolean).map(f => f.replaceAll("\\", "/"))) {
      const rel = file.slice(`packages/${plugin}/`.length);
      if (["test", "dist", "node_modules"].includes(rel.split("/")[0])) continue;
      const dest = path.join(fixtureDir, "packages", plugin, ...rel.split("/"));
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(path.join(repoRoot, ...file.split("/")), dest);
      copied.add(rel);
    }
    for (const required of REQUIRED.get(plugin)) assert.ok(copied.has(required), `${plugin} fixture includes shipped ${required}`);
    const manifestPath = path.join(fixtureDir, "packages", plugin, "package.json");
    const manifest = readJson(manifestPath);
    manifest.version = versions.get(plugin);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(path.join(fixtureDir, "packages", plugin, "marketplace-fixture.json"),
      `${JSON.stringify({ plugin, role, version: manifest.version, marker: tokenFor(role, plugin) })}\n`);
    if (plugin === "rules") {
      const rule = path.join(fixtureDir, "packages", plugin, "rules", "reply-formatting.md");
      writeFileSync(rule, `${readFileSync(rule, "utf8")}${tokenFor(role, plugin)}\n`);
    } else {
      const entry = path.join(fixtureDir, "packages", plugin, "src", "index.ts");
      writeFileSync(entry, `// omp-fixture-marker: ${tokenFor(role, plugin)}\n${readFileSync(entry, "utf8")}`);
    }
  }
  mkdirSync(path.join(fixtureDir, ".omp-plugin"), { recursive: true });
  writeFileSync(path.join(fixtureDir, ".omp-plugin", "marketplace.json"), `${JSON.stringify({
    name: MARKETPLACE, owner: catalog.owner,
    metadata: { description: "Synthetic disposable marketplace fixture." },
    plugins: catalog.plugins.map(p => ({ ...p, version: versions.get(p.name) })),
  }, null, 2)}\n`);
  return versions;
}

async function omp(args, timeoutMs = 30_000) {
  const r = await runOmp(args, { cwd: isolated.workDir, env: isolated.env, timeoutMs });
  assert.equal(r.code, 0, `omp ${args.join(" ")} exited ${r.code}: ${r.stderr.slice(-1500)}`);
  return r.stdout;
}
// Public version proof + installed marker bytes found under the sandbox
// (deduped by realpath; fixture tree excluded). No cache-layout assumptions.
async function assertInstalled(role) {
  const versions = versionsFor(role);
  const listed = parseJsonOutput(await omp(["plugin", "list", "--json"]));
  assert.ok(listed !== undefined, "plugin list --json returned a document");
  for (const plugin of PLUGINS) {
    const seen = new Set();
    collectVersions(listed, `${plugin}@${MARKETPLACE}`, undefined, seen);
    assert.deepEqual([...seen], [versions.get(plugin)], `${plugin} installed version at ${role}`);
  }
  const markers = new Map();
  for (const file of walkFiles(isolated.root)) {
    if (path.basename(file) === "marketplace-fixture.json" && !file.startsWith(fixturePrefix)) {
      const marker = readJson(file);
      const relative = marker.plugin === "rules" ? "rules/reply-formatting.md" : "src/index.ts";
      const installedFile = path.join(path.dirname(file), relative);
      const sourceFile = path.join(fixtureDir, "packages", marker.plugin, relative);
      assert.ok(readFileSync(installedFile).equals(readFileSync(sourceFile)), `${marker.plugin}: stale installed ${relative}`);
      markers.set(realpathSync(file), marker);
    }
  }
  const installed = [...markers.values()];
  assert.equal(installed.length, PLUGINS.length, `one installed marker file per plugin at ${role}`);
  for (const plugin of PLUGINS) {
    assert.ok(installed.some(m => m.plugin === plugin && m.role === role && m.version === versions.get(plugin) && m.marker === tokenFor(role, plugin)),
      `${plugin} installed bytes identify ${role}`);
    assert.ok(!installed.some(m => m.marker === tokenFor(otherRole(role), plugin)), `${plugin} has no ${otherRole(role)} installed bytes`);
  }
}

const chat = await startLoopbackFixture({ maxCapturedRequests: 60, scriptedReply: () => ({ text: "fixture done" }) });
async function exerciseRules(role) {
  const prompt = await omp(["render-system", "--no-skills", "--no-project"]);
  assert.ok(prompt.includes(tokenFor(role, "rules")), `installed rules render the ${role} marker`);
  assert.ok(!prompt.includes(tokenFor(otherRole(role), "rules")), `installed rules lack the ${otherRole(role)} marker`);
}
async function exercisePool(role) {
  const before = chat.captures.length;
  const args = ["--mode", "json", "--config", isolated.overlayFile, "--session-dir", isolated.sessionDir,
    "--no-prewalk", "--no-title", "--no-context-files", "--no-lsp", "--no-skills", "--tools", "read",
    "--model", "pool/duo", "-p", "Reply with exactly: OK"];
  assert.match(await omp(args), /fixture done/);
  const chatCaptures = chat.captures.slice(before).filter(c => String(c.path ?? "").includes("chat"));
  assert.ok(chatCaptures.length >= 1, `pool session reached the chat fixture (${role})`);
  for (const c of chatCaptures) {
    const model = String(c.model ?? "").split("/").pop().split(":")[0];
    assert.equal(model, role === "v1" ? "b" : "a", `pool/duo rotation after ${role}`);
  }
  const state = readFileSync(isolated.stateFile, "utf8");
  assert.equal(JSON.parse(state).counters.duo, role === "v1" ? 1 : 0, `durable cursor at ${role}`);
  return state;
}

try {
  buildFixture("v1");
  writeModelsYaml(isolated.agentDir, chat.port);
  writeFileSync(path.join(isolated.agentDir, "model-pool.json"),
    `${JSON.stringify({ pools: { duo: [`${FIXTURE_PROVIDER}/b:high`, `${FIXTURE_PROVIDER}/a`] }, persistCounters: true })}\n`);
  await omp(["plugin", "marketplace", "add", fixtureDir], 120_000);
  await omp(["plugin", "install", ...PLUGINS.map(n => `${n}@${MARKETPLACE}`)], 180_000);
  await assertInstalled("v1");
  await exerciseRules("v1");
  const poolStateV1 = await exercisePool("v1");
  console.log("PASS install v1: versions, installed bytes, rules marker, pool selector");

  buildFixture("v2");
  await omp(["plugin", "marketplace", "update", MARKETPLACE], 120_000);
  for (const name of PLUGINS) await omp(["plugin", "upgrade", `${name}@${MARKETPLACE}`], 180_000);
  await assertInstalled("v2");
  assert.equal(readFileSync(isolated.stateFile, "utf8"), poolStateV1, "pool state survives upgrade byte for byte");
  await exerciseRules("v2");
  await exercisePool("v2");
  assert.equal(chat.stats().overrun, false, "chat fixture stayed within its ceiling");
  // OMP probes local services with GETs (e.g. /v1/models, /live, /version).
  // This fixture implements chat only. No generation may have been rejected.
  const discovery = new Set(["/", "/live", "/version", "/v1/models", "/v1/cluster/auth", "/v1/system/info",
    "/.well-known/serviceinfo"].map(url => `unexpected request GET ${url}`));
  const rejected = chat.rejections.filter(r => !discovery.has(r.reason));
  assert.deepEqual(rejected, [], "no malformed, misrouted or rejected inference requests");
  assert.deepEqual(diffManifests(ownerBefore, hashOwnerConfig()), [], "owner OMP config untouched");
  console.log("PASS upgrade v2: per-package CLI upgrades, exact versions, no stale bytes, durable pool state: PASS");
} finally {
  const closed = await chat.close();
  const cleaned = await isolated.cleanup();
  if (!closed || !cleaned) {
    console.error(`Marketplace teardown failed: closed=${closed}, cleaned=${cleaned}, root=${isolated.root}`);
    process.exitCode = 1;
  }
}
