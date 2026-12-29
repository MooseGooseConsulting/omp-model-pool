// `:fast` on a pool entry: only the child picked from that entry gets the Fast
// tier, and the host never sees the suffix in a model selector.
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createFakeHost, makeModels } from "./helpers/fake-host.mjs";

// The host's stream module does not exist under plain Node. Stand in for it, so a
// direct pool/<name> request shows what the forwarder hands to `streamSimple`.
const PI_AI = `data:text/javascript,${encodeURIComponent(`
  export const calls = [];
  export class AssistantMessageEventStream {
    settled = Promise.withResolvers();
    push() {}
    end() { this.settled.resolve(); }
    fail(err) { this.settled.reject(err); }
  }
  export async function* streamSimple(model, context, options) { calls.push({ model, options }); }
`)}`;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "@oh-my-pi/pi-ai" ? { url: PI_AI, shortCircuit: true } : next(specifier, context),
});

const mod = await import("../dist/index.js");

const ASTRA = "openai-codex/gpt-6.3-astra";
const OPUS = "anthropic/claude-opus-5-6";
const WONDER = "muse-code/muse-wonder";
const ROWS = [ASTRA, OPUS, WONDER];

function setup(pool, { rows = ROWS, tier = true } = {}) {
  const host = createFakeHost();
  const tiers = [];
  if (tier) host.pi.setServiceTier = (family, value) => tiers.push([family, value]);
  mod.default(host.pi, { pools: { reviewers: pool } });
  const spawn = (spawnKey) =>
    host.handlers.before_subagent_spawn(
      { type: "before_subagent_spawn", agent: "reviewer", invocationKind: "task", patterns: ["pool/reviewers"], spawnKey },
      host.mainCtx(makeModels(rows)),
    );
  // The child reports its registry id and the model the host started it on.
  const start = async (id, model) => {
    const before = tiers.length;
    await host.handlers.session_start(
      { type: "session_start" },
      host.subCtx(makeModels(rows, model), { agent: { kind: "sub", name: "reviewer", id } }),
    );
    return tiers.slice(before);
  };
  return { host, tiers, spawn, start };
}

const first = (result) => (Array.isArray(result.model) ? result.model[0] : result.model);

beforeEach(() => mod.resetCounters());

describe("pool entry speed", () => {
  it("speeds up only the child picked from the :fast entry, even for the same model", async () => {
    const { spawn, start } = setup([`${ASTRA}:medium`, `${OPUS}:medium`, `${ASTRA}:medium:fast`, WONDER]);
    const picks = [];
    for (const key of ["R1", "R2", "R3", "R4"]) picks.push(first(await spawn(key)));
    assert.deepEqual(picks, [`${ASTRA}:medium`, `${OPUS}:medium`, `${ASTRA}:medium`, WONDER]);

    // Children can start in any order.
    assert.deepEqual(await start("R4", WONDER), []);
    assert.deepEqual(await start("R3", ASTRA), [["openai", "priority"]]);
    assert.deepEqual(await start("R2", OPUS), []);
    assert.deepEqual(await start("R1", ASTRA), []);
  });

  it("never sets a tier in the spawning session", async () => {
    const { host, tiers, spawn } = setup([`${ASTRA}:fast`]);
    await spawn("R1");
    await host.handlers.session_start({ type: "session_start" }, host.mainCtx(makeModels(ROWS, OPUS)));
    assert.deepEqual(tiers, []);
  });

  it("keeps normal speed when the child started on another model", async () => {
    const { spawn, start } = setup([`${ASTRA}:fast`, OPUS]);
    await spawn("R1");
    assert.deepEqual(await start("R1", OPUS), []);
  });

  it("claims a note once, so a later child reusing the id is not sped up", async () => {
    const { spawn, start } = setup([`${ASTRA}:fast`]);
    await spawn("R1");
    assert.equal((await start("R1", ASTRA)).length, 1);
    assert.deepEqual(await start("R1", ASTRA), []);
  });

  it("does not offer the same model at another speed as a fallback", async () => {
    const { spawn } = setup([`${ASTRA}:medium:fast`, `${ASTRA}:medium`, OPUS]);
    assert.deepEqual((await spawn("R1")).model, [`${ASTRA}:medium`, OPUS]);
  });

  it("still dispatches where Fast cannot be set", async () => {
    const unsupported = setup([`${WONDER}:fast`]);
    assert.equal(first(await unsupported.spawn("R1")), WONDER);
    assert.deepEqual(await unsupported.start("R1", WONDER), []);

    const oldHost = setup([`${ASTRA}:fast`], { tier: false });
    assert.equal(first(await oldHost.spawn("R2")), ASTRA);
    await oldHost.start("R2", ASTRA);
  });

  it("leaves a model whose own id ends in :fast alone", async () => {
    const { spawn, start } = setup(["openai/turbo:fast"], { rows: ["openai/turbo", "openai/turbo:fast"] });
    assert.equal(first(await spawn("R1")), "openai/turbo:fast");
    assert.deepEqual(await start("R1", "openai/turbo:fast"), []);
  });

  it("starts a main session on the plain model", async () => {
    const { host, tiers } = setup([`${ASTRA}:fast`]);
    const models = makeModels([...ROWS, "pool/reviewers"], "pool/reviewers");
    await host.handlers.session_start(
      { type: "session_start" },
      host.mainCtx(models, { sessionManager: { getEntries: () => [], getHeader: () => ({ timestamp: new Date(Date.now() + 1000).toISOString() }) } }),
    );
    assert.equal(host.setModels[0]?.id, "gpt-6.3-astra");
    assert.deepEqual(tiers, []);
  });

  it("reports a :fast entry as usable", () => {
    setup([`${ASTRA}:medium:fast`]);
    assert.equal(mod.diagnosePools(makeModels(ROWS)).pools[0].entries[0].eligible, true);
  });

  it("accepts :fast in the scripted editor and still rejects a bogus suffix", async () => {
    const { host } = setup([OPUS]);
    const run = (args) => host.command.options.handler(args, host.mainCtx(makeModels(ROWS)));
    await run(`add reviewers ${ASTRA}:medium:fast`);
    assert.deepEqual(mod.getPools().reviewers, [OPUS, `${ASTRA}:medium:fast`]);
    await run(`add reviewers ${ASTRA}:bogus:fast`);
    assert.equal(mod.getPools().reviewers.length, 2);
  });
});

describe("pool entry speed: notes and lookups", () => {
  it("does not let a later child inherit the speed of a refused spawn with its id", async () => {
    const { spawn, start } = setup([`${ASTRA}:fast`, ASTRA]);
    await spawn("R1"); // Refused by the host: this child never starts.
    await spawn("R1");
    assert.deepEqual(await start("R1", ASTRA), []);
  });

  it("does not let a child outside the pool inherit it either", async () => {
    const { host, spawn, start } = setup([`${ASTRA}:fast`]);
    await spawn("R1");
    await host.handlers.before_subagent_spawn(
      { type: "before_subagent_spawn", agent: "scout", invocationKind: "task", patterns: [ASTRA], spawnKey: "R1" },
      host.mainCtx(makeModels(ROWS)),
    );
    assert.deepEqual(await start("R1", ASTRA), []);
  });

  it("never hands the host a selector that still carries :fast", async () => {
    const { host } = setup([`${ASTRA}:medium:fast`, OPUS]);
    const models = makeModels(ROWS);
    const looked = [];
    const resolve = models.resolve;
    models.resolve = (spec) => {
      looked.push(spec);
      return resolve(spec);
    };
    await host.handlers.before_subagent_spawn(
      { type: "before_subagent_spawn", agent: "reviewer", invocationKind: "task", patterns: ["pool/reviewers"], spawnKey: "R1" },
      host.mainCtx(models),
    );
    mod.diagnosePools(models);
    assert.ok(looked.includes(`${ASTRA}:medium`));
    assert.deepEqual(looked.filter((spec) => spec.includes(":fast")), []);
  });
});

describe("pool entry speed: direct pool requests", () => {
  // What `pool/reviewers` hands to the host stream when the caller asked for high.
  async function forward(entry, rows = ROWS) {
    const { host } = setup([entry], { rows });
    const { calls } = await import("@oh-my-pi/pi-ai");
    const modelRegistry = { getApiKey: async () => "key" };
    await host.handlers.session_start({ type: "session_start" }, host.mainCtx(makeModels(rows), { modelRegistry }));
    const [, provider] = host.providers.at(-1);
    await provider.streamSimple({ provider: "pool", id: "reviewers" }, {}, { reasoning: "high" }).settled.promise;
    const { model, options } = calls.pop();
    return [`${model.provider}/${model.id}`, options.reasoning, options.disableReasoning];
  }

  it("forwards a :fast entry with the entry's own thinking level", async () => {
    assert.deepEqual(await forward(`${ASTRA}:medium`), [ASTRA, "medium", false]);
    assert.deepEqual(await forward(`${ASTRA}:medium:fast`), [ASTRA, "medium", false]);
    assert.deepEqual(await forward(`${ASTRA}:off`), [ASTRA, undefined, true]);
    assert.deepEqual(await forward(`${ASTRA}:off:fast`), [ASTRA, undefined, true]);
  });

  it("forwards a model whose own id ends in :fast as that model", async () => {
    const rows = ["openai/turbo", "openai/turbo:fast"];
    assert.deepEqual(await forward("openai/turbo:fast", rows), ["openai/turbo:fast", "high", undefined]);
    assert.deepEqual(await forward("openai/turbo:fast:medium", rows), ["openai/turbo:fast", "medium", false]);
  });
});
