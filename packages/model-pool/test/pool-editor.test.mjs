// What the full-screen pool editor highlights and saves for each key, driven
// through `PoolEditor` against an in-memory host. The real screen is covered by
// test/e2e/pool-screen.mjs.

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { PoolEditor } from "../dist/pool-editor.js";

const ladder = (...efforts) => [undefined, "off", ...efforts].map((value) => ({ label: value ?? "Default", value }));
const OPUS = "anthropic/opus";
const ASTRA = "openai/astra";
const WONDER = "other/wonder";
const PLAIN = "other/plain";
const MODELS = {
  [OPUS]: { levels: ladder("low", "medium", "high"), fastTier: true },
  [ASTRA]: { levels: ladder("low", "medium", "high", "xhigh"), fastTier: true },
  [WONDER]: { levels: ladder("low", "high"), fastTier: false },
  [PLAIN]: { fastTier: false },
};

const parse = (slot) => {
  const parts = slot.split(":");
  const fast = parts.length > 1 && parts.at(-1) === "fast";
  if (fast) parts.pop();
  return { model: parts[0], level: parts[1], fast };
};
const join = (model, level, fast) => `${model}${level === undefined ? "" : `:${level}`}${fast ? ":fast" : ""}`;

function memoryHost(initial, roles = { slow: "p/old", task: undefined }) {
  const state = {
    pools: structuredClone(initial),
    roles: { ...roles },
    revision: 0,
    saves: 0,
    /** A promise a save waits on. */
    gate: undefined,
    /** Runs as a save arrives, to change the pools underneath it. */
    race: undefined,
    /** A change made by something other than the editor. */
    outside(change) {
      change(state.pools);
      state.revision += 1;
    },
  };
  state.host = {
    pools: () => state.pools,
    revision: () => state.revision,
    async save(pool, slots, revision) {
      state.saves += 1;
      await state.gate;
      state.race?.();
      if (revision !== state.revision) return { ok: false, error: "stale" };
      if (slots === null) delete state.pools[pool];
      else state.pools[pool] = [...slots];
      state.revision += 1;
      return { ok: true };
    },
    poolName: (text) => (/^[\w.-]+$/.test(text.trim()) ? text.trim() : undefined),
    describe(slot) {
      const { model, level, fast } = parse(slot);
      return { model, fast, ...(level === undefined ? {} : { level }), ...MODELS[model] };
    },
    build: (model, level, fast) => ({ ok: true, slot: join(model, level, fast) }),
    setLevel(slot, level) {
      const { model, fast } = parse(slot);
      return { ok: true, slot: join(model, level, fast) };
    },
    setFast(slot, fast) {
      const { model, level } = parse(slot);
      return fast && !MODELS[model].fastTier ? { ok: false, error: "no Fast tier" } : { ok: true, slot: join(model, level, fast) };
    },
    next: () => 0,
    models: () => Object.entries(MODELS).map(([id, info]) => ({ id, ...(info.levels === undefined ? {} : { levels: info.levels }) })),
    match: (models, query) => models.filter((model) => model.id.includes(query)),
    usedBy: () => [],
    roles: () => Object.entries(state.roles).map(([id, value]) => ({ id, name: id, ...(value === undefined ? {} : { value }) })),
    async setRole(role, value) {
      state.roles[role] = value;
      return { ok: true };
    },
  };
  return state;
}

const keyOf = (id) => ({ id, text: id === "space" ? " " : id.length === 1 ? id : undefined });
const press = async (editor, ...ids) => {
  for (const id of ids) await editor.press(keyOf(id));
};
const type = (editor, text) => press(editor, ...text);

function open(pools, startPool, roles) {
  const state = memoryHost(pools, roles);
  let closed = 0;
  const editor = new PoolEditor(state.host, () => (closed += 1), startPool);
  return { state, editor, closed: () => closed };
}

const slot = (pool, index) => ({ kind: "slot", pool, index });
const header = (pool) => ({ kind: "pool", pool });
const hinted = (editor) => editor.hints().map(([key]) => key);
const TWO = { one: [OPUS, ASTRA], two: [WONDER, PLAIN] };

describe("opening and selecting", () => {
  it("lands on the first model of the first pool, or of the named pool", () => {
    assert.deepEqual(open(TWO).editor.cursor, slot("one", 0));
    assert.deepEqual(open(TWO, "two").editor.cursor, slot("two", 0));
  });

  it("creates a pool named at opening by choosing its first model", async () => {
    const { state, editor } = open(TWO, "fresh");
    assert.equal(editor.mode.kind, "search");
    assert.equal(state.saves, 0);
    await press(editor, "enter");
    assert.deepEqual(state.pools.fresh, [OPUS]);
    assert.deepEqual(editor.cursor, slot("fresh", 0));
  });

  it("wraps up/down and jumps between pools with tab and shift+tab", async () => {
    const { editor } = open(TWO);
    await press(editor, "up");
    assert.deepEqual(editor.cursor, header("one"));
    await press(editor, "up");
    assert.deepEqual(editor.cursor, { kind: "new" });
    await press(editor, "down");
    assert.deepEqual(editor.cursor, header("one"));
    await press(editor, "down", "down", "tab");
    assert.deepEqual(editor.cursor, slot("two", 0));
    await press(editor, "tab");
    assert.deepEqual(editor.cursor, slot("one", 0));
    await press(editor, "shift+tab");
    assert.deepEqual(editor.cursor, slot("two", 0));
  });
});

describe("moving", () => {
  const POOLS = { one: [OPUS, ASTRA, WONDER], two: [PLAIN] };

  it("keeps the entry in its pool and saves only when dropped", async () => {
    for (const drop of ["space", "enter"]) {
      const { state, editor } = open(POOLS);
      await press(editor, "space", "down", "down", "down", "down");
      assert.deepEqual(editor.slots("one"), [ASTRA, WONDER, OPUS]);
      assert.equal(state.saves, 0);
      await press(editor, drop);
      assert.deepEqual(state.pools, { one: [ASTRA, WONDER, OPUS], two: [PLAIN] });
      assert.deepEqual(editor.cursor, slot("one", 2));
    }
  });

  it("restores order and highlight on esc and saves nothing", async () => {
    const { state, editor, closed } = open(POOLS);
    await press(editor, "down", "space", "up", "escape");
    assert.deepEqual(editor.slots("one"), POOLS.one);
    assert.deepEqual(editor.cursor, slot("one", 1));
    assert.equal(state.saves, 0);
    assert.equal(closed(), 0);
  });
});

describe("adding and swapping", () => {
  it("adds below a model with a, and at the end from the pool name with a or enter", async () => {
    const { state, editor } = open({ one: [OPUS, ASTRA] });
    await press(editor, "a");
    await type(editor, "wonder");
    await press(editor, "enter");
    assert.deepEqual(state.pools.one, [OPUS, WONDER, ASTRA]);
    assert.deepEqual(editor.cursor, slot("one", 1));
    for (const [key, model] of [["a", "plain"], ["enter", "opus"]]) {
      await press(editor, "home", key);
      await type(editor, model);
      await press(editor, "enter");
    }
    assert.deepEqual(state.pools.one, [OPUS, WONDER, ASTRA, PLAIN, OPUS]);
  });

  const swap = async (from, to) => {
    const { state, editor } = open({ one: [PLAIN, from, PLAIN] });
    await press(editor, "down", "enter");
    await type(editor, to);
    await press(editor, "enter");
    assert.deepEqual(editor.cursor, slot("one", 1));
    assert.equal(state.pools.one.length, 3);
    return state.pools.one[1];
  };

  it("swaps in place, keeping the level and :fast the new model supports", async () => {
    assert.equal(await swap(`${OPUS}:medium:fast`, ASTRA), `${ASTRA}:medium:fast`);
    // `wonder` offers no medium and has no Fast tier.
    assert.equal(await swap(`${OPUS}:medium:fast`, WONDER), WONDER);
    assert.equal(await swap(`${OPUS}:high`, WONDER), `${WONDER}:high`);
  });

  it("saves nothing and adds no undo step when a model is swapped for itself", async () => {
    const { state, editor } = open({ one: [`${OPUS}:medium:fast`, PLAIN] });
    await press(editor, "enter", "enter");
    assert.equal(state.saves, 0);
    assert.ok(!hinted(editor).includes("u"), "there is nothing to undo");
    assert.equal(editor.mode.kind, "list");
  });

  it("saves a swap to the same model at another thinking level", async () => {
    const { state, editor } = open({ one: [`${OPUS}:medium:fast`, PLAIN] });
    await press(editor, "enter", "right", "enter");
    assert.deepEqual(state.pools.one, [`${OPUS}:high:fast`, PLAIN]);
    assert.equal(editor.mode.kind, "list");
  });
});

describe("thinking and speed", () => {
  it("steps default, off, then the model's levels, stopping at the ends, and undoes the run as one", async () => {
    const { state, editor } = open({ one: [WONDER, PLAIN] });
    await press(editor, "left");
    assert.equal(state.saves, 0);
    const seen = [];
    for (let i = 0; i < 4; i += 1) {
      await press(editor, "right");
      seen.push(state.pools.one[0]);
    }
    assert.deepEqual(seen, ["off", "low", "high", "high"].map((level) => `${WONDER}:${level}`));
    await press(editor, "left");
    assert.equal(state.pools.one[0], `${WONDER}:low`);
    await press(editor, "u");
    assert.deepEqual(state.pools.one, [WONDER, PLAIN]);
    assert.deepEqual(editor.cursor, slot("one", 0));
    assert.ok(!hinted(editor).includes("u"), "one undo consumed the whole run");
  });

  it("toggles :fast with f only where the model has a Fast tier, and hints it only there", async () => {
    const { state, editor } = open({ one: [`${OPUS}:low`, WONDER] });
    assert.ok(hinted(editor).includes("f"));
    await press(editor, "f");
    assert.equal(state.pools.one[0], `${OPUS}:low:fast`);
    await press(editor, "f");
    assert.equal(state.pools.one[0], `${OPUS}:low`);
    await press(editor, "down");
    assert.ok(!hinted(editor).includes("f"));
    const saves = state.saves;
    await press(editor, "f");
    assert.equal(state.saves, saves);
  });
});

describe("hints", () => {
  it("does not offer to move the only model of a pool", () => {
    const { editor } = open({ one: [OPUS] });
    assert.ok(!hinted(editor).includes("space"), `space cannot move anything here, yet it is hinted: ${hinted(editor)}`);
  });
});

describe("deleting", () => {
  it("asks before removing a pool's last model or a pool, and only y deletes", async () => {
    for (const start of [[], ["up"]]) {
      const { state, editor } = open({ one: [OPUS], two: [PLAIN] });
      await press(editor, ...start, "d", "n", "enter", "d");
      assert.equal(editor.mode.kind, "delete");
      await press(editor, "escape");
      assert.equal(editor.mode.kind, "list");
      assert.equal(state.saves, 0);
      await press(editor, "d", "y");
      assert.deepEqual(state.pools, { two: [PLAIN] });
    }
  });
});

describe("undo", () => {
  it("undoes newest first, through removal, role assignment and pool deletion", async () => {
    const pools = { one: [OPUS, ASTRA], two: [PLAIN] };
    const { state, editor } = open(pools);
    await press(editor, "d");
    await press(editor, "up", "r", "enter");
    assert.equal(state.roles.slow, "pool/one");
    await press(editor, "d", "y");
    assert.deepEqual(state.pools, { two: [PLAIN] });

    await press(editor, "u");
    assert.deepEqual(state.pools.one, [ASTRA]);
    assert.equal(state.roles.slow, "pool/one");
    await press(editor, "u");
    assert.equal(state.roles.slow, "p/old");
    await press(editor, "u");
    assert.deepEqual(state.pools.one, [OPUS, ASTRA]);
  });

  it("refuses when something else changed the pool or role since", async () => {
    const pool = open({ one: [OPUS, ASTRA] });
    await press(pool.editor, "d");
    pool.state.outside((pools) => pools.one.push(PLAIN));
    await press(pool.editor, "u");
    assert.deepEqual(pool.state.pools.one, [ASTRA, PLAIN]);
    assert.equal(pool.editor.status?.tone, "warning");

    const role = open({ one: [OPUS] });
    await press(role.editor, "up", "r", "enter");
    role.state.roles.slow = "p/elsewhere";
    await press(role.editor, "u");
    assert.equal(role.state.roles.slow, "p/elsewhere");
    assert.equal(role.editor.status?.tone, "warning");
  });

  it("does not undo an outside change that fell between two level changes", async () => {
    const { state, editor } = open({ one: [WONDER, OPUS] });
    await press(editor, "right");
    state.outside((pools) => pools.one.push(ASTRA));
    await press(editor, "right", "u");
    assert.ok(state.pools.one.includes(ASTRA), `the model added elsewhere is gone: ${JSON.stringify(state.pools.one)}`);
  });
});

describe("saving", () => {
  it("never overwrites pools changed since the list was read", async () => {
    const moving = open({ one: [OPUS, ASTRA] });
    await press(moving.editor, "space", "down");
    moving.state.outside((pools) => pools.one.push(PLAIN));
    await press(moving.editor, "space");
    assert.deepEqual(moving.state.pools.one, [OPUS, ASTRA, PLAIN]);

    const racing = open({ one: [OPUS, ASTRA] });
    racing.state.race = () => {
      racing.state.race = undefined;
      racing.state.outside((pools) => pools.one.push(PLAIN));
    };
    await press(racing.editor, "d");
    assert.deepEqual(racing.state.pools.one, [OPUS, ASTRA, PLAIN]);
    assert.equal(racing.editor.status?.tone, "error");
  });

  it("ends a swap whose save is refused because the pools changed", async () => {
    const { state, editor } = open({ one: [OPUS, ASTRA] });
    await press(editor, "enter");
    await type(editor, "wonder");
    state.race = () => {
      state.race = undefined;
      state.outside((pools) => pools.one.reverse());
    };
    await press(editor, "enter");
    assert.deepEqual(editor.status, { text: "stale", tone: "error" });
    await press(editor, "enter");
    assert.deepEqual(state.pools.one, [ASTRA, OPUS], "the model now at that place was replaced");
    assert.equal(state.saves, 1);
  });

  it("keeps a swap open to retry when its save fails and the pools did not change", async () => {
    const { state, editor } = open({ one: [OPUS, ASTRA] });
    await press(editor, "enter");
    await type(editor, "wonder");
    const { save } = state.host;
    state.host.save = async () => ({ ok: false, error: "disk full" });
    await press(editor, "enter");
    assert.deepEqual(editor.status, { text: "disk full", tone: "error" });
    state.host.save = save;
    await press(editor, "enter");
    assert.deepEqual(state.pools.one, [WONDER, ASTRA]);
  });

  it("spends the next key on ending a step the outside change interrupted", async () => {
    // Each key would save, open another step or close if it reached the list.
    const steps = [
      { open: ["space", "down"], key: "space" },
      { open: ["enter"], key: "enter" },
      { open: ["up", "r"], key: "enter" },
      { open: ["up", "d"], key: "y" },
      { open: ["up", "d"], key: "escape" },
    ];
    for (const step of steps) {
      const what = `${step.open.join(" ")}, outside change, ${step.key}`;
      const { state, editor, closed } = open({ one: [OPUS, ASTRA] });
      await press(editor, ...step.open);
      state.outside((pools) => pools.one.push(PLAIN));
      await press(editor, step.key);
      assert.equal(editor.mode.kind, "list", what);
      assert.match(editor.status?.text ?? "", /changed/, what);
      assert.deepEqual(state.pools, { one: [OPUS, ASTRA, PLAIN] }, what);
      assert.equal(state.saves, 0, what);
      assert.equal(state.roles.slow, "p/old", what);
      assert.equal(closed(), 0, what);
    }

    const { state, editor, closed } = open({ one: [OPUS, ASTRA] });
    await press(editor, "space");
    state.outside((pools) => pools.one.push(PLAIN));
    await press(editor, "ctrl+c");
    assert.equal(closed(), 1);
  });

  it("applies keys pressed during a save in order afterwards", async () => {
    const { state, editor } = open({ one: [OPUS, ASTRA, WONDER, PLAIN] });
    const gate = Promise.withResolvers();
    state.gate = gate.promise;
    const pressed = ["d", "down", "d"].map((id) => editor.press(keyOf(id)));
    await new Promise(setImmediate);
    assert.equal(state.saves, 1);
    gate.resolve();
    await Promise.all(pressed);
    assert.deepEqual(state.pools.one, [ASTRA, PLAIN]);
  });
});

describe("search list", () => {
  it("filters as you type, clears on the first esc and goes back on the second", async () => {
    const { state, editor } = open({ one: [OPUS] });
    await press(editor, "a");
    await type(editor, "wond");
    assert.deepEqual(editor.found().map((model) => model.id), [WONDER]);
    await press(editor, "escape");
    assert.equal(editor.mode.kind, "search");
    assert.equal(editor.found().length, 4);
    await press(editor, "escape");
    assert.equal(editor.mode.kind, "list");
    assert.equal(state.saves, 0);
  });

  it("leaves the highlight where it is on backspace with nothing typed", async () => {
    const { state, editor } = open({ one: [OPUS] });
    await press(editor, "a", "down", "down", "backspace", "enter");
    assert.deepEqual(state.pools.one, [OPUS, WONDER]);
  });

  it("uses the thinking level set with left/right on enter", async () => {
    const { state, editor } = open({ one: [OPUS] });
    await press(editor, "a");
    await type(editor, "wonder");
    await press(editor, "right", "right", "right", "left", "right", "enter");
    assert.deepEqual(state.pools.one, [OPUS, `${WONDER}:high`]);
  });
});
