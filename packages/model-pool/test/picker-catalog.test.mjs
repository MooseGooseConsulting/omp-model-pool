// Tests for the interactive picker: config.yml parsing, OMP-parity enabledModels
// filtering, role kinds, per-slot thinking levels, the zero-typing editor flow
// and the agent-facing scripting subcommands.
//
// `dist/` is imported as built (`npm test` builds first).

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createFakeHost } from "./helpers/fake-host.mjs";

const mod = await import("../dist/index.js");
const catalog = await import("../dist/catalog.js");

// ---------------------------------------------------------------------------
// config.yml parsing
// ---------------------------------------------------------------------------

describe("parseOmpAgentConfig", () => {
  it("reads modelRoles in order and the enabledModels list, ignoring comments and quotes", () => {
    const parsed = catalog.parseOmpAgentConfig(
      [
        "modelRoles:",
        "  advisor: openai-codex/gpt-6.2-sol:medium",
        "  slow: google/x:medium # trailing comment",
        '  "ChatGPTFast": openai-codex/gpt-6.1-terra:xhigh',
        "  default: anthropic/claude-opus-5-5",
        "enabledModels:",
        "  # a comment line",
        "  - anthropic/claude-{opus,sonnet,haiku}-{5-[5-9]*,[6-9]*}",
        '  - "devin/swe-[2-9]-*"',
        "  - openai/gpt-6.2-astra # inline",
        "symbolPreset: nerd",
        "composer:",
        "  shape: box",
        "",
      ].join("\r\n"),
    );
    assert.deepEqual(parsed.modelRoles, ["advisor", "slow", "ChatGPTFast", "default"]);
    assert.deepEqual(parsed.enabledModels, [
      "anthropic/claude-{opus,sonnet,haiku}-{5-[5-9]*,[6-9]*}",
      "devin/swe-[2-9]-*",
      "openai/gpt-6.2-astra",
    ]);
  });

  it("reads an inline enabledModels list without splitting inside braces", () => {
    const parsed = catalog.parseOmpAgentConfig("enabledModels: [a/{b,c}, d/e]\n");
    assert.deepEqual(parsed.enabledModels, ["a/{b,c}", "d/e"]);
  });

  it("fails open for a missing file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cfg-"));
    try {
      assert.deepEqual(catalog.readOmpAgentConfig(dir), { modelRoles: [], enabledModels: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// enabledModels glob parity
// ---------------------------------------------------------------------------

const row = (provider, id, extra = {}) => ({ provider, id, ...extra });

describe("enabledModels globs (user's real patterns)", () => {
  const cases = [
    ["anthropic/claude-{opus,sonnet,haiku}-{5-[5-9]*,[6-9]*}", "anthropic", "claude-opus-5-5", true],
    ["anthropic/claude-{opus,sonnet,haiku}-{5-[5-9]*,[6-9]*}", "anthropic", "claude-opus-5-9-fast", true],
    ["anthropic/claude-{opus,sonnet,haiku}-{5-[5-9]*,[6-9]*}", "anthropic", "claude-sonnet-6", true],
    ["anthropic/claude-{opus,sonnet,haiku}-{5-[5-9]*,[6-9]*}", "anthropic", "claude-opus-5-4", false],
    ["anthropic/claude-{opus,sonnet,haiku}-{5-[5-9]*,[6-9]*}", "anthropic", "claude-haiku-5", false],
    ["anthropic/claude-{opus,sonnet,haiku}-{5-[5-9]*,[6-9]*}", "anthropic", "claude-opus-4-8", false],
    ["anthropic/claude-fable-{5-[2-9]*,[6-9]*}", "anthropic", "claude-fable-5-2", true],
    ["anthropic/claude-fable-{5-[2-9]*,[6-9]*}", "anthropic", "claude-fable-5-1", false],
    ["anthropic/claude-fable-{5-[2-9]*,[6-9]*}", "anthropic", "claude-fable-7", true],
    ["devin/swe-[2-9]-*", "devin", "swe-2-flash", true],
    ["devin/swe-[2-9]-*", "devin", "swe-1-5", false],
    ["devin/swe-[2-9]-*", "devin", "swe-10-x", false],
    ["muse-code/muse-spark-1.[3-9]*", "muse-code", "muse-spark-1.3", true],
    ["muse-code/muse-spark-1.[3-9]*", "muse-code", "muse-spark-1.2", false],
    ["muse-code/muse-spark-1.[3-9]*", "muse-code", "muse-spark-1.10", false],
    ["openai-codex/gpt-6.[2-9]-*", "openai-codex", "gpt-6.2-astra", true],
    ["openai-codex/gpt-6.[2-9]-*", "openai-codex", "gpt-6.1-terra", false],
    ["openai-codex/gpt-6.[1-9]-terra", "openai-codex", "gpt-6.1-terra", true],
    ["openai-codex/gpt-[7-9]*", "openai-codex", "gpt-7-x", true],
    ["openai-codex/gpt-[7-9]*", "openai-codex", "gpt-6-luna", false],
    ["openai-codex/gpt-6*-luna", "openai-codex", "gpt-6-luna", true],
    ["openai-codex/gpt-6*-luna", "openai-codex", "gpt-6.1-luna", true],
    ["kilo/kilo-auto/free", "kilo", "kilo-auto/free", true],
    ["kilo/kilo-auto/free", "kilo", "kilo-auto/paid", false],
    ["openai/gpt-6.2-astra", "openai", "gpt-6.2-astra", true],
    ["openai/gpt-6.2-astra", "openai-codex", "gpt-6.2-astra", false],
  ];
  for (const [pattern, provider, id, expected] of cases) {
    it(`${pattern} ${expected ? "matches" : "skips"} ${provider}/${id}`, () => {
      const { models } = catalog.filterByEnabledModels([row(provider, id)], [pattern]);
      assert.equal(models.length === 1, expected);
    });
  }

  it("also matches a model's bare id (so deepseek/** reaches an aggregator's deepseek/... ids)", () => {
    const { models } = catalog.filterByEnabledModels([row("kilo", "deepseek/v4"), row("kilo", "other/v1")], ["deepseek/**"]);
    assert.deepEqual(models.map((m) => m.id), ["deepseek/v4"]);
  });

  it("ignores a trailing :thinking suffix on a pattern", () => {
    const { models } = catalog.filterByEnabledModels([row("openai-codex", "gpt-6.2-astra")], ["openai-codex/gpt-6.2-astra:high"]);
    assert.equal(models.length, 1);
  });

  it("no patterns means no filter; patterns that match nothing leave nothing", () => {
    const rows = [row("a", "x"), row("b", "y")];
    assert.deepEqual(catalog.filterByEnabledModels(rows, []), { models: rows, filtered: false });
    assert.deepEqual(catalog.filterByEnabledModels(rows, ["zzz/*"]), { models: [], filtered: true });
  });

  it("keeps the registry order", () => {
    const rows = [row("a", "x"), row("a", "y"), row("a", "z")];
    const { models } = catalog.filterByEnabledModels(rows, ["a/z", "a/x"]);
    assert.deepEqual(models.map((m) => m.id), ["x", "z"]);
  });
});

// ---------------------------------------------------------------------------
// Role kinds
// ---------------------------------------------------------------------------

describe("filterModelsForRole", () => {
  const rows = [
    row("opencode-go", "glm-5.4"),
    row("opencode-go", "text-embedding-3-small"),
    row("opencode-go", "gemini-embedding-2"),
    row("openai-codex", "gpt-image-1"),
    row("muse-code", "assetgen-1"),
    row("p", "tagged-image", { kind: "image" }),
    row("p", "tagged-chat", { kind: "chat" }),
  ];
  it("keeps chat models only for chat roles, even when the host sets no kind", () => {
    assert.deepEqual(
      catalog.filterModelsForRole(rows, "slow").map((m) => m.id),
      ["glm-5.4", "tagged-chat"],
    );
  });
  it("lists image models for the image role", () => {
    assert.deepEqual(
      catalog.filterModelsForRole(rows, "image").map((m) => m.id),
      ["gpt-image-1", "assetgen-1", "tagged-image"],
    );
  });
});

// ---------------------------------------------------------------------------
// Thinking levels
// ---------------------------------------------------------------------------

describe("thinking choices", () => {
  it("offers the model's own ladder after Default and off", () => {
    const choices = catalog.thinkingChoicesForModel({ reasoning: true, thinking: { efforts: ["low", "high", "max"], defaultLevel: "high" } });
    assert.deepEqual(choices.map((c) => c.label), ["Default", "off", "low", "high", "max"]);
    assert.equal(choices[0].description, "model default: high");
    assert.equal(choices[0].value, undefined);
  });
  it("skips the picker for a model that does not reason", () => {
    assert.equal(catalog.thinkingChoicesForModel({ reasoning: false }), undefined);
  });
  it("offers the full ladder when the host gave no metadata", () => {
    assert.deepEqual(
      catalog.thinkingChoicesForModel({}).map((c) => c.label),
      ["Default", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
    );
  });
  it("applies and strips suffixes, including colon-bearing ids", () => {
    assert.equal(catalog.applyThinkingSuffix("p/a", "xhigh"), "p/a:xhigh");
    assert.equal(catalog.applyThinkingSuffix("p/a:high", undefined), "p/a:high");
    const parsed = catalog.parseSlotEffort("p/a:high", false);
    assert.equal(catalog.formatSlotWithEffort(parsed.base, undefined, parsed.route), "p/a");
    assert.equal(catalog.formatSlotWithEffort(parsed.base, "low", parsed.route), "p/a:low");
    assert.deepEqual(catalog.stripThinkingSuffix("openrouter/foo:free:high"), { base: "openrouter/foo:free", level: "high" });
    assert.deepEqual(catalog.stripThinkingSuffix("openrouter/foo:free"), { base: "openrouter/foo:free" });
  });
});

// ---------------------------------------------------------------------------
// The editor, driven like a person: select only, never type
// ---------------------------------------------------------------------------

const ENV_KEYS = ["OMP_MODEL_POOLS_JSON", "OMP_MODEL_POOL_CONFIG", "OMP_MODEL_POOL_STATE", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR"];

let savedEnv;
let agentDir;

beforeEach(() => {
  savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-picker-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  mod.resetCounters();
});

afterEach(() => {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(agentDir, { recursive: true, force: true });
});

const CONFIG_YML = [
  "modelRoles:",
  "  default: anthropic/claude-opus-5-5",
  "  slow: devin/swe-2-flash:high",
  "  ChatGPTFast: anthropic/claude-opus-5-5",
  "enabledModels:",
  "  # curated",
  "  - anthropic/claude-{opus,sonnet,haiku}-{5-[5-9]*,[6-9]*}",
  "  - devin/swe-[2-9]-*",
  "  - opencode-go/text-embedding-3-small",
  "",
].join("\n");

const REGISTRY = [
  row("anthropic", "claude-opus-5-5", { name: "Claude Opus 5.5", reasoning: true, thinking: { efforts: ["low", "high", "max"], defaultLevel: "high" } }),
  row("anthropic", "claude-opus-5-4", { reasoning: true }),
  row("devin", "swe-2-flash", { reasoning: false }),
  row("opencode-go", "text-embedding-3-small", { reasoning: false }),
  row("opencode-go", "glm-5.4", { reasoning: true }),
];

const labelsOf = (call) => call[1].map((o) => (typeof o === "string" ? o : o.label));

describe("/model-pool edit \u2014 selection only", () => {
  it("creates a named pool using the curated catalog and declared thinking ladder", async () => {
    fs.writeFileSync(path.join(agentDir, "config.yml"), CONFIG_YML);
    fs.writeFileSync(path.join(agentDir, "model-pool.json"), JSON.stringify({ pools: {} }));
    const host = createFakeHost();
    mod.default(host.pi);
    const models = host.models(REGISTRY);

    host.pushSelect("Edit Pools");
    host.pushSelect("New pool\u2026");
    host.pushInput("slow");
    host.pushSelect("Add model\u2026");
    host.pushSelect("anthropic/claude-opus-5-5");
    host.pushSelect("max");
    host.pushSelect("Add model\u2026");
    host.pushSelect("devin/swe-2-flash"); // does not reason: no thinking dialog follows
    host.pushSelect("Change thinking level\u2026");
    host.pushSelect("1. anthropic/claude-opus-5-5:max");
    host.pushSelect("high");
    host.pushSelect("Back"); // role menu -> role list
    host.pushSelect("Back"); // role list -> close
    await host.command.options.handler("", host.mainCtx(models));

    assert.equal(host.calls.input.length, 1, "only the new pool name was typed");
    assert.equal(host.queues.select.length, 0, "every scripted choice was consumed in order");

    const [, rolePicker] = [host.calls.select[0], host.calls.select[1]];
    const roleLabels = labelsOf(rolePicker);
    assert.deepEqual(roleLabels, ["New pool\u2026", "Back"]);

    const firstModelList = labelsOf(host.calls.select[3]);
    assert.deepEqual(firstModelList, ["anthropic/claude-opus-5-5", "devin/swe-2-flash"]);

    assert.deepEqual(labelsOf(host.calls.select[4]), ["Default", "off", "low", "high", "max"]);

    const saved = JSON.parse(fs.readFileSync(path.join(agentDir, "model-pool.json"), "utf8"));
    assert.deepEqual(saved, { pools: { slow: ["anthropic/claude-opus-5-5:high", "devin/swe-2-flash"] } });
  });

  it("lists every authenticated model when config.yml has no enabledModels", async () => {
    fs.writeFileSync(path.join(agentDir, "config.yml"), "modelRoles:\n  slow: a/b\n");
    fs.writeFileSync(path.join(agentDir, "model-pool.json"), JSON.stringify({ pools: {} }));
    const host = createFakeHost();
    mod.default(host.pi);
    host.pushSelect("New pool\u2026");
    host.pushInput("slow");
    host.pushSelect("Add model\u2026");
    host.pushSelect(undefined);
    host.pushSelect("Back");
    host.pushSelect("Back");
    await host.command.options.handler("edit", host.mainCtx(host.models(REGISTRY)));
    const modelList = labelsOf(host.calls.select[2]);
    // Chat models only: the embedding model is still hidden.
    assert.deepEqual(modelList, [
      "anthropic/claude-opus-5-5",
      "anthropic/claude-opus-5-4",
      "devin/swe-2-flash",
      "opencode-go/glm-5.4",
    ]);
  });

  it("explains an empty curated list instead of falling back to every model", async () => {
    fs.writeFileSync(path.join(agentDir, "config.yml"), "enabledModels:\n  - nothing/matches-*\n");
    fs.writeFileSync(path.join(agentDir, "model-pool.json"), JSON.stringify({ pools: {} }));
    const host = createFakeHost();
    mod.default(host.pi);
    host.pushSelect("New pool\u2026");
    host.pushInput("slow");
    host.pushSelect("Add model\u2026");
    host.pushSelect("Back");
    host.pushSelect("Back");
    await host.command.options.handler("edit", host.mainCtx(host.models(REGISTRY)));
    assert.ok(host.notified.some(([msg]) => msg.includes("enabledModels")));
    assert.equal(host.calls.select.filter(([title]) => String(title).startsWith("Add a model")).length, 0);
  });

  it("changes a slot's thinking level to Default (bare selector)", async () => {
    fs.writeFileSync(path.join(agentDir, "model-pool.json"), JSON.stringify({ pools: { slow: ["anthropic/claude-opus-5-5:max"] } }));
    const host = createFakeHost();
    mod.default(host.pi);
    host.pushSelect("Change thinking level\u2026");
    host.pushSelect("1. anthropic/claude-opus-5-5:max");
    host.pushSelect("Default");
    host.pushSelect("Back");
    host.pushSelect("Back");
    await host.command.options.handler("edit slow", host.mainCtx(host.models(REGISTRY)));
    const saved = JSON.parse(fs.readFileSync(path.join(agentDir, "model-pool.json"), "utf8"));
    assert.deepEqual(saved, { pools: { slow: ["anthropic/claude-opus-5-5"] } });
  });

  it("does not save anything when the thinking dialog is cancelled", async () => {
    fs.writeFileSync(path.join(agentDir, "model-pool.json"), JSON.stringify({ pools: {} }));
    const host = createFakeHost();
    mod.default(host.pi);
    host.pushSelect("Add model\u2026");
    host.pushSelect("anthropic/claude-opus-5-5");
    host.pushSelect(undefined); // cancel the thinking level
    host.pushSelect("Back");
    host.pushSelect("Back");
    await host.command.options.handler("edit slow", host.mainCtx(host.models(REGISTRY)));
    assert.deepEqual({ ...mod.getPools() }, {});
  });
});

describe("/model-pool pick follows the same rules", () => {
  it("lists only enabled chat models", async () => {
    fs.writeFileSync(path.join(agentDir, "config.yml"), CONFIG_YML);
    const host = createFakeHost();
    mod.default(host.pi, { pools: {} });
    host.pushSelect(undefined);
    await host.command.options.handler("pick", host.mainCtx(host.models(REGISTRY)));
    assert.deepEqual(labelsOf(host.calls.select[0]), ["anthropic/claude-opus-5-5", "devin/swe-2-flash"]);
  });
});

// ---------------------------------------------------------------------------
// Scripting subcommands (for agents)
// ---------------------------------------------------------------------------

describe("scripting subcommands", () => {
  const MODELS = ["p/a", "p/b", "p/c"];
  const run = async (host, args) => host.command.options.handler(args, host.mainCtx(host.models(MODELS)));
  const pools = () => ({ ...mod.getPools() });

  it("add, set, move, remove and delete edit a pool without opening a dialog", async () => {
    const host = createFakeHost();
    mod.default(host.pi, { pools: {} });
    await run(host, "add slow p/a");
    await run(host, "add slow p/b:high");
    assert.deepEqual(pools(), { slow: ["p/a", "p/b:high"] });
    await run(host, "move slow 2 1");
    assert.deepEqual(pools(), { slow: ["p/b:high", "p/a"] });
    await run(host, "remove slow 1");
    assert.deepEqual(pools(), { slow: ["p/a"] });
    await run(host, "set slow p/c p/a");
    assert.deepEqual(pools(), { slow: ["p/c", "p/a"] });
    await run(host, "delete slow");
    assert.deepEqual(pools(), {});
    assert.equal(host.calls.select.length, 0);
    assert.equal(host.calls.input.length, 0);
  });

  it("refuses an unauthenticated selector and saves nothing", async () => {
    const host = createFakeHost();
    const file = path.join(agentDir, "model-pool.json");
    const original = { slow: ["p/b", "p/c"] };
    const bytes = JSON.stringify({ pools: original });
    fs.writeFileSync(file, bytes);
    mod.default(host.pi);
    const models = host.models([...MODELS, "p/unlisted"]);
    models.list = host.models(MODELS).list;
    for (const command of ["add slow p/unlisted", "set slow p/a p/unlisted"]) {
      await host.command.options.handler(command, host.mainCtx(models));
      assert.equal(fs.readFileSync(file, "utf8"), bytes, command);
      assert.deepEqual(pools(), original, command);
    }
    assert.equal(host.notified.filter(([, type]) => type === "error").length, 2);
  });

  it("reports bad slot numbers and bad usage", async () => {
    const host = createFakeHost();
    mod.default(host.pi, { pools: { slow: ["p/a", "p/b"] } });
    await run(host, "remove slow 9");
    await run(host, "move slow 1 5");
    await run(host, "add slow");
    await run(host, "delete nothing");
    assert.deepEqual(pools(), { slow: ["p/a", "p/b"] });
    assert.equal(host.notified.filter(([, type]) => type === "warning").length, 4);
  });

  it("is refused outside the main session", async () => {
    const host = createFakeHost();
    mod.default(host.pi, { pools: {} });
    await host.command.options.handler("add slow p/a", host.subCtx(host.models(MODELS)));
    assert.deepEqual(pools(), {});
  });

  it("is documented as a scripting surface and kept out of the interactive menu", async () => {
    const host = createFakeHost();
    mod.default(host.pi, { pools: {} });
    await run(host, "help");
    const help = host.notified.map(([msg]) => msg).join("\n");
    assert.ok(help.includes("Scripting subcommands (for agents"));
    host.pushSelect(undefined);
    await run(host, "");
    assert.deepEqual(labelsOf(host.calls.select[0]), ["Switch Current Model", "Edit Pools", "Status", "Doctor", "Help"]);
  });
});

// ---------------------------------------------------------------------------
// Regression tests for P1/P2 review findings
// ---------------------------------------------------------------------------

describe("review regressions", () => {
  it("parses unindented enabledModels sequences, multiline flow lists, and inline/multiline modelRoles maps", () => {
    const unindented = catalog.parseOmpAgentConfig("enabledModels:\n- p/a\n- p/b\nother: 1\n");
    assert.deepEqual(unindented.enabledModels, ["p/a", "p/b"]);

    const multilineFlow = catalog.parseOmpAgentConfig('enabledModels: [\n  "p/a",\n  p/b, # comment\n  "p/c # literal"\n]\n');
    assert.deepEqual(multilineFlow.enabledModels, ["p/a", "p/b", "p/c # literal"]);

    const inlineMap = catalog.parseOmpAgentConfig("modelRoles: { custom: p/a, slow: p/b }\n");
    assert.deepEqual(inlineMap.modelRoles, ["custom", "slow"]);

    const multilineMap = catalog.parseOmpAgentConfig('modelRoles: {\n  "custom": p/a,\n  fast: p/b\n}\n');
    assert.deepEqual(multilineMap.modelRoles, ["custom", "fast"]);
  });

  it("does not throw on malformed glob bracket ranges", () => {
    const { models } = catalog.filterByEnabledModels([row("p", "a")], ["p/[z-a]"]);
    assert.deepEqual(models, []);
  });

  it("preserves literal model IDs like p/b:high when Default is chosen, and blocks reverse collision", async () => {
    fs.writeFileSync(path.join(agentDir, "model-pool.json"), JSON.stringify({ pools: {} }));
    const host = createFakeHost();
    mod.default(host.pi);
    const models = host.models([
      row("p", "b", { reasoning: true, thinking: { efforts: ["low", "high"] } }),
      row("p", "b:high", { reasoning: true, thinking: { efforts: ["low", "high"] } }),
    ]);

    // Forward: picking literal `p/b:high` + Default must save `p/b:high`, NOT `p/b`.
    host.pushSelect("Add model\u2026");
    host.pushSelect("p/b:high");
    host.pushSelect("Default");
    // Reverse: picking `p/b` + `high` -> `p/b:high` collides with the other registered row and must be refused.
    host.pushSelect("Add model\u2026");
    host.pushSelect("p/b");
    host.pushSelect("high");
    host.pushSelect("Back");
    host.pushSelect("Back");
    await host.command.options.handler("edit slow", host.mainCtx(models));

    assert.equal(host.queues.select.length, 0);
    const saved = JSON.parse(fs.readFileSync(path.join(agentDir, "model-pool.json"), "utf8"));
    assert.deepEqual(saved, { pools: { slow: ["p/b:high"] } });
    assert.ok(host.notified.some(([msg, type]) => type === "warning" && msg.includes("resolves to p/b:high instead of p/b")));
  });

  it("replaces effort in routed (p/b:high@upstream) and abbreviated (p/b:hi) slots and marks Default current", async () => {
    fs.writeFileSync(
      path.join(agentDir, "model-pool.json"),
      JSON.stringify({ pools: { slow: ["p/b:high@upstream", "p/b:hi", "p/b"] } }),
    );
    const host = createFakeHost();
    mod.default(host.pi);
    const models = host.models([row("p", "b", { reasoning: true, thinking: { efforts: ["low", "medium", "high"] } })]);

    // 1. p/b:high@upstream -> Default => p/b@upstream
    host.pushSelect("Change thinking level\u2026");
    host.pushSelect("1. p/b:high@upstream");
    host.pushSelect("Default");
    // 2. p/b@upstream -> low => p/b:low@upstream
    host.pushSelect("Change thinking level\u2026");
    host.pushSelect("1. p/b@upstream");
    host.pushSelect("low");
    // 3. p/b:hi -> Default => p/b
    host.pushSelect("Change thinking level\u2026");
    host.pushSelect("2. p/b:hi");
    host.pushSelect("Default");
    // 4. Bare slot 3 (`p/b`) should mark Default as `current`
    host.pushSelect("Change thinking level\u2026");
    host.pushSelect("3. p/b");
    host.pushSelect(undefined);
    host.pushSelect("Back");
    host.pushSelect("Back");
    await host.command.options.handler("edit slow", host.mainCtx(models));

    assert.equal(host.queues.select.length, 0);
    const saved = JSON.parse(fs.readFileSync(path.join(agentDir, "model-pool.json"), "utf8"));
    assert.deepEqual(saved, { pools: { slow: ["p/b:low@upstream", "p/b", "p/b"] } });
    const bareThinkingCall = host.calls.select.find(
      ([title, opts]) => title === "Thinking level for p/b" && opts[0]?.description?.includes("current"),
    );
    assert.ok(bareThinkingCall, "Default option is marked current for a bare slot");
  });

  it("handles custom role names __proto__ and constructor without prototype lookup crashes", async () => {
    const rows = [row("p", "a"), row("p", "img", { kind: "image" })];
    assert.deepEqual(catalog.filterModelsForRole(rows, "__proto__").map((m) => m.id), ["a"]);
    assert.deepEqual(catalog.filterModelsForRole(rows, "constructor").map((m) => m.id), ["a"]);

    fs.writeFileSync(path.join(agentDir, "model-pool.json"), JSON.stringify({ pools: {} }));
    const host = createFakeHost();
    mod.default(host.pi);
    host.pushSelect("Add model\u2026");
    host.pushSelect("p/a");
    host.pushSelect("Default");
    host.pushSelect("Back");
    host.pushSelect("Back");
    await host.command.options.handler("edit constructor", host.mainCtx(host.models(rows)));
    assert.equal(host.queues.select.length, 0);
    assert.deepEqual(mod.getPools()["constructor"], ["p/a"]);
  });

  it("matches OMP real role kinds (tts, stt, search/webSearch, tiny)", () => {
    const rows = [
      row("p", "chat-1", { kind: "chat" }),
      row("p", "chat-web", { kind: "chat", webSearch: true }),
      row("p", "tts-1", { kind: "tts" }),
      row("p", "stt-1", { kind: "stt" }),
      row("web", "searxng", { kind: "search" }),
      row("p", "tiny-1", { kind: "tiny" }),
    ];
    assert.deepEqual(catalog.filterModelsForRole(rows, "speech").map((m) => m.id), ["tts-1"]);
    assert.deepEqual(catalog.filterModelsForRole(rows, "dictation").map((m) => m.id), ["stt-1"]);
    assert.deepEqual(catalog.filterModelsForRole(rows, "web").map((m) => m.id), ["chat-web", "searxng"]);
    assert.deepEqual(catalog.filterModelsForRole(rows, "tiny").map((m) => m.id), ["chat-1", "chat-web", "tiny-1"]);
    assert.deepEqual(catalog.filterModelsForRole(rows, "memory").map((m) => m.id), ["chat-1", "chat-web", "tiny-1"]);
  });

  it("rejects extra args on delete/remove/move, invalid :bogus suffixes, and empty-pool remove/move", async () => {
    const host = createFakeHost();
    mod.default(host.pi, { pools: { slow: ["p/a", "p/b"] } });
    const ctx = host.mainCtx(host.models(["p/a", "p/b"]));

    await host.command.options.handler("delete slow 2", ctx);
    await host.command.options.handler("remove slow 1 extra", ctx);
    await host.command.options.handler("move slow 1 2 extra", ctx);
    assert.deepEqual({ ...mod.getPools() }, { slow: ["p/a", "p/b"] }, "destructive commands with extra args must not mutate");

    await host.command.options.handler("add slow p/a:bogus", ctx);
    assert.deepEqual({ ...mod.getPools() }, { slow: ["p/a", "p/b"] }, "invalid :thinking suffix must be rejected");
    assert.ok(host.notified.some(([msg, type]) => type === "error" && msg.includes('invalid thinking level "bogus"')));

    await host.command.options.handler("remove empty 1", ctx);
    await host.command.options.handler("move empty 1 2", ctx);
    assert.ok(!host.notified.some(([msg]) => msg.includes("1 to 0")), "never prints 1 to 0 for empty roles");
  });

  it("applies path-scoped enabledModels only inside their directory", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "omp-scope-"));
    try {
      const priv = path.join(base, "private");
      const pub = path.join(base, "public");
      fs.mkdirSync(path.join(priv, "sub"), { recursive: true });
      fs.mkdirSync(pub);
      const yml = [
        "enabledModels:",
        "  - p/a",
        `  - path: ${JSON.stringify(priv)}`,
        "    models:",
        "      - p/b",
        `  - paths: [${JSON.stringify(path.join(base, "elsewhere"))}]`,
        "    models: [p/c]",
        "",
      ].join("\n");
      // Pure-JS fallback (no Bun under node --test) and a parsed object document.
      assert.deepEqual(catalog.parseOmpAgentConfig(yml, path.join(priv, "sub")).enabledModels, ["p/a", "p/b"]);
      assert.deepEqual(catalog.parseOmpAgentConfig(yml, pub).enabledModels, ["p/a"]);
      assert.deepEqual(catalog.parseOmpAgentConfig(yml).enabledModels, ["p/a"], "no cwd: scoped entries stay out");
      fs.writeFileSync(path.join(base, "config.yml"), yml);
      assert.deepEqual(catalog.readOmpAgentConfig(base, priv).enabledModels, ["p/a", "p/b"]);
      assert.deepEqual(catalog.readOmpAgentConfig(base, pub).enabledModels, ["p/a"]);
      assert.equal(catalog.cwdWithinScope(priv, path.join(priv, "sub")), true);
      assert.equal(catalog.cwdWithinScope(priv, `${priv}-other`), false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("matches thinking suffixes case-sensitively, like rotation", () => {
    assert.equal(catalog.canonicalEffortToken("high"), "high");
    assert.equal(catalog.canonicalEffortToken("hi"), "high");
    assert.equal(catalog.canonicalEffortToken("HIGH"), undefined);
    assert.equal(catalog.findInvalidThinkingSuffix("p/a:HIGH", "p/a"), "HIGH");
  });

  it("rejects a numeric suffix unless it is part of the resolved literal id", () => {
    assert.equal(catalog.findInvalidThinkingSuffix("p/a:123", "p/a"), "123");
    assert.equal(catalog.findInvalidThinkingSuffix("p/a:123", "p/a:123"), undefined);
    assert.equal(catalog.findInvalidThinkingSuffix("ollama/qwen3:8b", "ollama/qwen3:8b"), undefined);
    assert.equal(catalog.findInvalidThinkingSuffix("qwen3:8b", "ollama/qwen3:8b"), undefined);
  });

  it("keeps webSearch: false models out of the web role", () => {
    const rows = [row("p", "a", { webSearch: false }), row("p", "b", { webSearch: true })];
    assert.deepEqual(catalog.filterModelsForRole(rows, "web").map((m) => m.id), ["b"]);
  });

  it("resolves non-glob enabledModels entries with the host resolver (fuzzy), globs locally", () => {
    const rows = [row("p", "chat-standard"), row("p", "other")];
    const resolve = (spec) => (spec === "chat-stand" ? rows[0] : undefined);
    assert.deepEqual(catalog.filterByEnabledModels(rows, ["chat-stand"], resolve).models.map((m) => m.id), ["chat-standard"]);
    assert.deepEqual(catalog.filterByEnabledModels(rows, ["p/oth*"], resolve).models.map((m) => m.id), ["other"]);
    assert.deepEqual(catalog.filterByEnabledModels(rows, ["p/other"]).models.map((m) => m.id), ["other"], "exact without a resolver");
  });

  it("validates each fallback alternative's thinking suffix on its own", async () => {
    const host = createFakeHost();
    mod.default(host.pi, { pools: { slow: ["p/a"] } });
    // OMP resolves a comma list to its first resolvable alternative; the fake
    // host resolves single selectors only, so split here the way OMP does.
    const base = host.models(["p/a", "p/b"]);
    const models = {
      ...base,
      resolve: (spec) => {
        for (const part of String(spec).split(",")) {
          const hit = base.resolve(part.trim());
          if (hit !== undefined) return hit;
        }
        return undefined;
      },
    };
    const ctx = host.mainCtx(models);
    await host.command.options.handler("set slow p/a:bogus,p/b", ctx);
    assert.deepEqual({ ...mod.getPools() }, { slow: ["p/a"] }, "an invalid suffix on the first alternative is refused");
    assert.ok(host.notified.some(([msg, type]) => type === "error" && msg.includes('invalid thinking level "bogus"')));
    await host.command.options.handler("set slow p/a:high,p/b", ctx);
    assert.deepEqual({ ...mod.getPools() }, { slow: ["p/a:high,p/b"] }, "a valid fallback list is kept intact");
  });

  it("offers New pool… only when the host can take typed input", async () => {
    fs.writeFileSync(path.join(agentDir, "model-pool.json"), JSON.stringify({ pools: { slow: ["p/a"] } }));
    const host = createFakeHost();
    mod.default(host.pi);
    host.pushSelect("Back");
    const ui = { ...host.ui, input: undefined };
    await host.command.options.handler("edit", host.mainCtx(host.models(["p/a"]), { ui }));
    const labels = labelsOf(host.calls.select[0]);
    assert.ok(!labels.includes("New pool…"), "no text input: no New pool action");
    assert.ok(labels.includes("pool/slow"), "existing pools stay selectable");
  });

  it("changes the thinking level of a bare literal colon id (b:high) without losing the literal", async () => {
    fs.writeFileSync(path.join(agentDir, "model-pool.json"), JSON.stringify({ pools: { slow: ["b:high"] } }));
    const host = createFakeHost();
    mod.default(host.pi);
    const models = host.models([row("p", "b:high", { reasoning: true, thinking: { efforts: ["low", "high"] } })]);
    host.pushSelect("Change thinking level\u2026");
    host.pushSelect("1. b:high");
    host.pushSelect("low");
    host.pushSelect("Back");
    host.pushSelect("Back");
    await host.command.options.handler("edit slow", host.mainCtx(models));
    const saved = JSON.parse(fs.readFileSync(path.join(agentDir, "model-pool.json"), "utf8"));
    assert.deepEqual(saved, { pools: { slow: ["b:high:low"] } });
  });

  // `p/b:hi` resolving to a literal `p/b:high` row (OMP's fuzzy match): the
  // suffix belongs to the id, so it is never treated as a thinking level.
  const absorbingModels = (host) => {
    const base = host.models([row("p", "b:high", { reasoning: true, thinking: { efforts: ["low", "high"] } })]);
    return { ...base, resolve: (spec) => (String(spec).trim() === "p/b:hi" ? base.resolve("p/b:high") : base.resolve(spec)) };
  };

  it("edits an abbreviated slot that names a literal id against that id (p/b:hi -> p/b:high:low)", async () => {
    fs.writeFileSync(path.join(agentDir, "model-pool.json"), JSON.stringify({ pools: { slow: ["p/b:hi"] } }));
    const host = createFakeHost();
    mod.default(host.pi);
    host.pushSelect("Change thinking level…");
    host.pushSelect("1. p/b:hi");
    host.pushSelect("low");
    host.pushSelect("Back");
    host.pushSelect("Back");
    await host.command.options.handler("edit slow", host.mainCtx(absorbingModels(host)));
    const saved = JSON.parse(fs.readFileSync(path.join(agentDir, "model-pool.json"), "utf8"));
    assert.deepEqual(saved.pools, { slow: ["p/b:high:low"] });
  });

  it("refuses a scripted selector whose effort suffix is swallowed by a literal id", async () => {
    const host = createFakeHost();
    mod.default(host.pi, { pools: { slow: ["p/b:high"] } });
    await host.command.options.handler("add slow p/b:hi", host.mainCtx(absorbingModels(host)));
    assert.deepEqual({ ...mod.getPools() }, { slow: ["p/b:high"] }, "nothing was saved");
    assert.ok(host.notified.some(([msg, type]) => type === "error" && msg.includes("resolves to the literal model p/b:high")));
  });
});
