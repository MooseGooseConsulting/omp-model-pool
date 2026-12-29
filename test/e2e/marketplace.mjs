// Exercise the installed plugins, never a source override (-e). The target is
// the same immutable archive for a clean install and for an in-place upgrade.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createIsolatedEnv, diffManifests, hashOwnerConfig } from "../live/isolated-env.mjs";
import { parseJsonOutput, runOmp } from "../live/omp-runner.mjs";
import { FIXTURE_PROVIDER, startLoopbackFixture, writeModelsYaml } from "./loopback.mjs";
import { exerciseSearchGuard, exerciseSkillHints } from "./extension-host.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const baseline = "6e735648d3d9c858140bdc964319615d9a3a7a67"; // all three extensions at 0.3.0
const marker = "omp-fixture-rules-predecessor";
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const catalogPath = dir => path.join(dir, ".omp-plugin", "marketplace.json");
const packagePath = (dir, name) => path.join(dir, "packages", name);
// Independent of the shipped catalog: deriving membership from the catalog
// would let a dropped plugin shrink the install silently.
const EXPECTED_PLUGINS = [
  { name: "model-pool", source: "./packages/model-pool" },
  { name: "rules", source: "./packages/rules" },
  { name: "search-guard", source: "./packages/search-guard" },
  { name: "skill-hints", source: "./packages/skill-hints" },
];
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function assertCatalog(catalog) {
  assert.equal(catalog.name, "omp-model-pool", "marketplace name");
  assert.deepEqual(
    catalog.plugins.map(({ name, source }) => ({ name, source })).sort(byName),
    [...EXPECTED_PLUGINS].sort(byName),
    "marketplace catalog must list exactly the four canonical plugins",
  );
}
const discovery = new Set(["/", "/live", "/version", "/v1/models", "/v1/cluster/auth", "/v1/system/info",
  "/.well-known/serviceinfo"].map(url => `unexpected request GET ${url}`));

function archive(profile, revision, dest) {
  // Relative archive path for both Windows tar and GNU tar. Never copy build
  // products, untracked files, or dirty sources from the working directory.
  const tar = `${revision}.tar`;
  execFileSync("git", ["archive", "--format=tar", `--output=${path.join(profile.root, tar)}`,
    revision, "--", ".omp-plugin", "packages"], { cwd: repoRoot, env: profile.env });
  mkdirSync(dest);
  execFileSync("tar", ["-xf", tar, "-C", path.basename(dest)], { cwd: profile.root, env: profile.env });
}

function stageBaseline(profile, market, target, catalog) {
  archive(profile, baseline, market);
  const old = readJson(catalogPath(market));
  assert.equal(old.name, catalog.name);
  for (const { name } of old.plugins) {
    assert.equal(readJson(path.join(packagePath(market, name), "package.json")).version, "0.3.0");
  }
  // Rules did not exist in that release. Only the starting copy is synthetic;
  // the target catalog, manifests, entry points and rules are never rewritten.
  const rules = catalog.plugins.find(p => p.name === "rules");
  assert.ok(rules && !old.plugins.some(p => p.name === "rules"));
  const dir = packagePath(market, "rules");
  cpSync(packagePath(target, "rules"), dir, { recursive: true });
  const manifest = path.join(dir, "package.json");
  writeFileSync(manifest, JSON.stringify({ ...readJson(manifest), version: "0.0.1" }));
  appendFileSync(path.join(dir, "rules", "reply-formatting.md"), `\n${marker}\n`);
  old.plugins.push({ ...rules, version: "0.0.1" });
  writeFileSync(catalogPath(market), JSON.stringify(old));
}

function shippedFiles(dir, patterns) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .filter(file => file === "package.json" || patterns.some(pattern => path.matchesGlob(file, pattern)))
    .sort();
}

function collectVersions(node, wanted, inherited, out) {
  if (!node || typeof node !== "object") return;
  const id = node.id ?? node.pluginId ?? inherited;
  if (id === wanted && typeof node.version === "string") out.add(node.version);
  for (const child of Object.values(node)) collectVersions(child, wanted, id, out);
}

async function verifyInstall(profile, omp, catalog, reference, chat, { predecessor = false, rotated = false } = {}) {
  const listed = parseJsonOutput(await omp("plugin", "list", "--json"));
  const files = readdirSync(profile.homeDir, { recursive: true }).filter(f => path.basename(f) === "installed_plugins.json");
  assert.equal(files.length, 1, "expected a single installed-plugin registry");
  const registry = readJson(path.join(profile.homeDir, files[0])).plugins;
  assert.deepEqual(
    Object.keys(registry).sort(),
    EXPECTED_PLUGINS.map(p => `${p.name}@${catalog.name}`).sort(),
    "installed registry must contain exactly the four plugins",
  );
  const home = realpathSync(profile.homeDir) + path.sep;
  for (const { name } of EXPECTED_PLUGINS) {
    const id = `${name}@${catalog.name}`;
    const source = packagePath(reference, name);
    const { version, files: declared } = readJson(path.join(source, "package.json"));
    // Match the source manifest on both sides, including root docs and examples.
    // The marketplace ships Git files, not a locally generated npm dist tree.
    const patterns = declared.map(file => file.endsWith("/") ? `${file}**` : file);
    const versions = new Set();
    collectVersions(listed, id, undefined, versions);
    assert.deepEqual([...versions], [version], `${id}: version reported by OMP`);
    assert.equal(registry[id]?.length, 1, `${id}: expected one active installation`);
    const [entry] = registry[id];
    assert.equal(entry.version, version);
    const installed = realpathSync(entry.installPath);
    assert.ok(installed.startsWith(home), `${id}: install must be inside the isolated home, not linked to the archive`);
    const expected = shippedFiles(source, patterns);
    assert.ok(expected.length > 1, `${id}: missing plugin files`);
    assert.deepEqual(shippedFiles(installed, patterns), expected, `${id}: stale or missing files`);
    for (const file of expected) {
      assert.ok(readFileSync(path.join(installed, file)).equals(readFileSync(path.join(source, file))), `${id}: stale ${file}`);
    }
  }
  const prompt = await omp("render-system", "--no-skills", "--no-project");
  assert.match(prompt, /<generic-rules>[\s\S]*# Reply formatting/);
  assert.match(prompt, /<domain-rules>[\s\S]*computer-first/);
  assert.equal(prompt.includes(marker), predecessor, "rules must render from the active version");
  const before = chat.captures.length;
  const result = await omp("--mode", "json", "--config", profile.overlayFile, "--session-dir", profile.sessionDir,
    "--no-prewalk", "--no-title", "--no-context-files", "--no-lsp", "--no-skills", "--tools", "read",
    "--model", "pool/duo", "-p", "Reply with exactly: OK");
  assert.match(result, /fixture done/);
  const captures = chat.captures.slice(before);
  assert.ok(captures.length, "installed pool must reach the chat fixture");
  for (const c of captures) assert.equal(c.model, rotated ? "a" : "b", "pool/duo rotation");
  assert.equal(readJson(profile.stateFile).counters.duo, rotated ? 0 : 1, "durable cursor");
  assert.equal(chat.stats().overrun, false);
  assert.deepEqual(chat.rejections.filter(r => !discovery.has(r.reason)), [], "unexpected inference requests");
}

async function exercise(upgrade) {
  const profile = createIsolatedEnv({
    label: "marketplace", repoRoot: packagePath(repoRoot, "model-pool"),
    providerEnv: {
      OMP_SKIP_SETUP: "1", HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1",
      ...(process.env.BUN_BIN ? { BUN_BIN: process.env.BUN_BIN } : {}),
    },
  });
  const omp = async (...args) => {
    const run = await runOmp(args, { cwd: profile.workDir, env: profile.env, timeoutMs: 60_000 });
    assert.equal(run.code, 0, `omp ${args.join(" ")}: ${run.stderr.slice(-1000)}`);
    return run.stdout;
  };
  let chat;
  try {
    const target = path.join(profile.root, "target");
    const market = path.join(profile.root, "market");
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, env: profile.env, encoding: "utf8" }).trim();
    archive(profile, revision, target);
    const catalog = readJson(catalogPath(target));
    assertCatalog(catalog);
    const ids = EXPECTED_PLUGINS.map(p => `${p.name}@${catalog.name}`);
    if (upgrade) stageBaseline(profile, market, target, catalog);
    else cpSync(target, market, { recursive: true });
    chat = await startLoopbackFixture({ maxCapturedRequests: 60, scriptedReply: () => ({ text: "fixture done" }) });
    writeModelsYaml(profile.agentDir, chat.port);
    writeFileSync(path.join(profile.agentDir, "model-pool.json"), JSON.stringify({
      pools: { duo: [`${FIXTURE_PROVIDER}/b:high`, `${FIXTURE_PROVIDER}/a`] }, persistCounters: true,
    }));
    await omp("plugin", "marketplace", "add", market);
    await omp("plugin", "install", ...ids);
    if (upgrade) {
      await verifyInstall(profile, omp, catalog, market, chat, { predecessor: true });
      const state = readFileSync(profile.stateFile);
      rmSync(market, { recursive: true });
      cpSync(target, market, { recursive: true });
      await omp("plugin", "marketplace", "update", catalog.name);
      for (const id of ids) await omp("plugin", "upgrade", id);
      assert.ok(state.equals(readFileSync(profile.stateFile)), "pool state must survive upgrade byte for byte");
    }
    await verifyInstall(profile, omp, catalog, target, chat, { rotated: upgrade });
    // Installed (never `-e` source) search-guard and skill-hints, in this
    // same profile, after both the clean install and the upgraded install.
    const host = {
      agentDir: profile.agentDir, workDir: profile.workDir, rootDir: profile.root,
      sessionDir: profile.sessionDir, overlayFile: profile.overlayFile, env: profile.env, timeoutMs: 60_000,
    };
    await exerciseSkillHints(host);
    await exerciseSearchGuard(host);
    await exerciseSearchGuard(host, { mounted: true });
    console.log(`PASS ${upgrade ? "upgrade from 0.3.0 + predecessor rules" : "clean install"} to ${revision}: installed versions, manifest and declared Git files, rules, pool rotation, installed skill-hints and search-guard`);
  } finally {
    const closed = await chat?.close();
    assert.ok(await profile.cleanup(), "marketplace profile cleanup");
    assert.notEqual(closed, false, "marketplace fixture teardown");
  }
}

const ownerBefore = hashOwnerConfig();
await exercise(false);
await exercise(true);
assert.deepEqual(diffManifests(ownerBefore, hashOwnerConfig()), [], "owner OMP config untouched");
