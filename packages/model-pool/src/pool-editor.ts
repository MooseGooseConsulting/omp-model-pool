// Behaviour of the full-screen pool editor: what is highlighted, what a key
// does, and what is saved. Drawing lives in `pool-editor-view.tsx` and all
// access to pools, models and OMP settings goes through `EditorHost`, so this
// file runs without OMP.

import type { ThinkingChoice } from "./catalog.js";

export type Outcome = { ok: true } | { ok: false; error: string };
export type SlotResult = { ok: true; slot: string } | { ok: false; error: string };

/** One pool entry, described for display and editing. */
export interface SlotInfo {
  /** `provider/id` of the model, without thinking level or speed. */
  model: string;
  level?: string;
  fast: boolean;
  /** Whether OMP has a Fast tier for the model. */
  fastTier: boolean;
  /** Levels the model offers; absent when there is nothing to choose. */
  levels?: ThinkingChoice[];
  /** Why the entry cannot be used right now. */
  problem?: string;
}

/** A model the search list offers. */
export interface ModelChoice {
  id: string;
  name?: string;
  levels?: ThinkingChoice[];
}

export interface RoleChoice {
  id: string;
  name: string;
  value?: string;
}

export interface EditorHost {
  pools(): Record<string, string[]>;
  /** Changes whenever the pools change; a save names the revision it was based on. */
  revision(): number;
  /** Save one pool; `null` deletes it. */
  save(pool: string, slots: string[] | null, revision: number): Promise<Outcome>;
  /** The usable pool name for typed text, or undefined. */
  poolName(text: string): string | undefined;
  describe(slot: string): SlotInfo;
  /** Entry for a model from the search list, checked against the live registry. */
  build(model: string, level: string | undefined, fast: boolean): SlotResult;
  setLevel(slot: string, level: string | undefined): SlotResult;
  setFast(slot: string, fast: boolean): SlotResult;
  /** Index of the entry the next pick starts on. */
  next(pool: string): number | undefined;
  models(): ModelChoice[];
  match(models: ModelChoice[], query: string): ModelChoice[];
  /** Where a pool is selected: role and agent names. */
  usedBy(pool: string): string[];
  roles(): RoleChoice[];
  setRole(role: string, value: string | undefined): Promise<Outcome>;
}

export type Row =
  | { kind: "pool"; pool: string }
  | { kind: "slot"; pool: string; index: number }
  | { kind: "new" };

export interface EditorKey {
  id: string;
  text?: string | undefined;
}

export type Mode =
  | { kind: "list" }
  /** A picked-up entry: `to` is where it would land. */
  | { kind: "move"; pool: string; from: number; to: number }
  | { kind: "search"; pool: string; index: number; swap: boolean; query: string; at: number; level: string | undefined }
  | { kind: "name"; text: string }
  | { kind: "role"; pool: string; at: number }
  | { kind: "delete"; pool: string };

interface UndoStep {
  what: string;
  row: Row;
  run(): Promise<Outcome>;
  /** Repeated changes of one entry's level undo as one: the list before the first and after the last. */
  merge?: { tag: string; before: string[] | null; after: string[] | null };
}

const same = (a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const moved = (slots: readonly string[], from: number, to: number): string[] => {
  const next = [...slots];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
};

const sameRow = (a: Row, b: Row): boolean =>
  a.kind === b.kind &&
  (a.kind === "new" ||
    (a.pool === (b as { pool: string }).pool && (a.kind === "pool" || a.index === (b as { index: number }).index)));

/** `level` when the model offers it, else the model's default. */
export function offeredLevel(levels: ThinkingChoice[] | undefined, level: string | undefined): string | undefined {
  return levels?.some((choice) => choice.value === level) === true ? level : undefined;
}

/** The level `delta` steps along the model's ladder, stopping at the ends. */
function stepLevel(levels: ThinkingChoice[], level: string | undefined, delta: number): string | undefined {
  const at = Math.max(0, levels.findIndex((choice) => choice.value === level));
  return levels[Math.max(0, Math.min(levels.length - 1, at + delta))]?.value;
}

export class PoolEditor {
  mode: Mode = { kind: "list" };
  cursor: Row = { kind: "new" };
  status: { text: string; tone: "success" | "warning" | "error" | "muted" } | undefined;
  /** Rows a page key moves by; the view sets it to what it shows. */
  page = 10;
  readonly #host: EditorHost;
  readonly #close: () => void;
  readonly #undo: UndoStep[] = [];
  #revision: number;
  #tail: Promise<void> = Promise.resolve();

  constructor(host: EditorHost, close: () => void, startPool?: string) {
    this.#host = host;
    this.#close = close;
    this.#revision = host.revision();
    const start = startPool === undefined || startPool.length === 0 ? undefined : startPool;
    if (start !== undefined && host.pools()[start] === undefined) {
      this.cursor = this.rows()[0] as Row;
      this.#startPool(start);
      return;
    }
    const pool = start ?? Object.keys(host.pools())[0];
    if (pool !== undefined) this.cursor = { kind: "slot", pool, index: 0 };
  }

  // ── What is on screen ────────────────────────────────────────────────────

  rows(): Row[] {
    const rows: Row[] = [];
    for (const [pool, slots] of Object.entries(this.#host.pools())) {
      rows.push({ kind: "pool", pool });
      slots.forEach((_, index) => rows.push({ kind: "slot", pool, index }));
    }
    rows.push({ kind: "new" });
    return rows;
  }

  /** A pool's entries as shown: a picked-up entry is already in its new place. */
  slots(pool: string): string[] {
    const slots = this.#host.pools()[pool] ?? [];
    return this.mode.kind === "move" && this.mode.pool === pool ? moved(slots, this.mode.from, this.mode.to) : slots;
  }

  /** The models the search list shows for its query. */
  found(): ModelChoice[] {
    if (this.mode.kind !== "search") return [];
    const models = this.#host.models();
    const query = this.mode.query.trim();
    return query.length === 0 ? models : this.#host.match(models, query);
  }

  /** The keys that do something right now, for the bottom line. */
  hints(): [key: string, what: string][] {
    switch (this.mode.kind) {
      case "move":
        return [["↑/↓", "carry"], ["space", "drop"], ["esc", "put back"]];
      case "search": {
        const levels = this.found()[this.mode.at]?.levels;
        return [
          ["type", "search"],
          ...(levels === undefined ? [] : ([["←/→", "thinking"]] as [string, string][])),
          ["enter", this.mode.swap ? "swap" : "add"],
          ["esc", this.mode.query.length > 0 ? "clear" : "back"],
        ];
      }
      case "name":
        return [["enter", "choose its first model"], ["esc", "back"]];
      case "role":
        return [["↑/↓", "choose"], ["enter", "assign"], ["esc", "back"]];
      case "delete":
        return [["y", "delete"], ["esc", "keep"]];
      case "list":
    }
    const undo: [string, string][] = this.#undo.length > 0 ? [["u", "undo"]] : [];
    const row = this.cursor;
    if (row.kind === "new") return [["enter", "new pool"], ...undo, ["esc", "close"]];
    if (row.kind === "pool") {
      return [["a", "add model"], ["r", "use for a role"], ["d", "delete pool"], ...undo, ["esc", "close"]];
    }
    const info = this.#host.describe(this.slots(row.pool)[row.index] ?? "");
    return [
      ["enter", "swap"],
      ["a", "add below"],
      ...(this.slots(row.pool).length > 1 ? ([["space", "move"]] as [string, string][]) : []),
      ...(info.levels === undefined ? [] : ([["←/→", "thinking"]] as [string, string][])),
      ...(info.fastTier ? ([["f", info.fast ? "normal speed" : "fast"]] as [string, string][]) : []),
      ["d", "remove"],
      ...undo,
      ["esc", "close"],
    ];
  }

  // ── Keys ─────────────────────────────────────────────────────────────────

  /** Handle one key. Keys wait for the save before them, so none is applied to an older list. */
  press(key: EditorKey): Promise<void> {
    this.#tail = this.#tail
      .then(() => this.#press(key))
      .catch((error: unknown) => this.#say(error instanceof Error ? error.message : String(error), "error"));
    return this.#tail;
  }

  /** Pasted text goes into the field being typed in. */
  paste(text: string): Promise<void> {
    this.#tail = this.#tail.then(() => this.#type(text.replace(/\s+/g, " ").trim()));
    return this.#tail;
  }

  async #press(key: EditorKey): Promise<void> {
    this.status = undefined;
    if (key.id === "ctrl+c") return this.#close();
    // The key was meant for the step the outside change ended, not for the list.
    if (this.#follow()) return;
    const mode = this.mode;
    if (mode.kind === "list") return this.#pressList(key);
    if (key.id === "escape") {
      if (mode.kind === "search" && mode.query.length > 0) this.mode = { ...mode, query: "", at: 0 };
      else {
        if (mode.kind === "move") this.cursor = { kind: "slot", pool: mode.pool, index: mode.from };
        this.mode = { kind: "list" };
      }
      return;
    }
    switch (mode.kind) {
      case "move":
        return this.#pressMove(key, mode);
      case "search":
        return this.#pressSearch(key, mode);
      case "role":
        return this.#pressRole(key, mode);
      case "delete":
        if (key.id === "y") {
          this.mode = { kind: "list" };
          await this.#save(mode.pool, null, `deleted ${mode.pool}`, { kind: "pool", pool: mode.pool });
        }
        return;
      case "name":
        if (key.id === "enter") return this.#nameDone(mode.text);
        if (key.id === "backspace") this.mode = { kind: "name", text: mode.text.slice(0, -1) };
        else this.#type(key.text);
    }
  }

  async #pressList(key: EditorKey): Promise<void> {
    const rows = this.rows();
    const at = rows.findIndex((row) => sameRow(row, this.cursor));
    const to = this.#navigate(key.id, at, rows.length);
    if (to !== undefined) {
      this.cursor = rows[to] as Row;
      return;
    }
    const row = this.cursor;
    if (key.id === "escape") return this.#close();
    if (key.id === "tab" || key.id === "shift+tab") return this.#jumpPool(key.id === "tab" ? 1 : -1);
    if (key.id === "u") return this.#runUndo();
    if (row.kind === "new") {
      if (key.id === "enter" || key.id === "a") this.mode = { kind: "name", text: "" };
      return;
    }
    const slots = this.slots(row.pool);
    if (row.kind === "pool") {
      if (key.id === "a" || key.id === "enter") this.#search(row.pool, slots.length, false);
      else if (key.id === "d") this.mode = { kind: "delete", pool: row.pool };
      else if (key.id === "r") {
        const roles = this.#host.roles();
        const used = roles.findIndex((role) => role.value?.split(":")[0] === `pool/${row.pool}`);
        this.mode = { kind: "role", pool: row.pool, at: Math.max(0, used) };
      }
      return;
    }
    const slot = slots[row.index] as string;
    switch (key.id) {
      case "enter":
        return this.#search(row.pool, row.index, true);
      case "a":
        return this.#search(row.pool, row.index + 1, false);
      case "space":
        if (slots.length < 2) return this.#say("this pool has only one model, so there is nowhere to move it", "muted");
        this.mode = { kind: "move", pool: row.pool, from: row.index, to: row.index };
        return;
      case "d": {
        if (slots.length === 1) {
          this.mode = { kind: "delete", pool: row.pool };
          return;
        }
        const next = slots.filter((_, index) => index !== row.index);
        await this.#save(row.pool, next, `removed ${this.#host.describe(slot).model}`, {
          ...row,
          index: Math.min(row.index, next.length - 1),
        });
        return;
      }
      case "left":
      case "right": {
        const info = this.#host.describe(slot);
        if (info.levels === undefined) return this.#say(`${info.model} has no thinking levels to choose from`, "muted");
        const level = stepLevel(info.levels, info.level, key.id === "left" ? -1 : 1);
        if (level !== info.level) await this.#replace(row, this.#host.setLevel(slot, level), `level:${row.pool}:${row.index}`);
        return;
      }
      case "f":
        return this.#replace(row, this.#host.setFast(slot, !this.#host.describe(slot).fast));
    }
  }

  async #pressMove(key: EditorKey, mode: Extract<Mode, { kind: "move" }>): Promise<void> {
    const slots = this.#host.pools()[mode.pool] ?? [];
    if (key.id === "space" || key.id === "enter") {
      this.mode = { kind: "list" };
      if (mode.to === mode.from) return;
      const name = this.#host.describe(slots[mode.from] as string).model;
      await this.#save(mode.pool, moved(slots, mode.from, mode.to), `moved ${name} to ${mode.to + 1}`, this.cursor, mode.from);
      return;
    }
    const delta = key.id === "up" ? -1 : key.id === "down" ? 1 : key.id === "home" ? -slots.length : key.id === "end" ? slots.length : 0;
    const to = Math.max(0, Math.min(slots.length - 1, mode.to + delta));
    this.mode = { ...mode, to };
    this.cursor = { kind: "slot", pool: mode.pool, index: to };
  }

  async #pressSearch(key: EditorKey, mode: Extract<Mode, { kind: "search" }>): Promise<void> {
    const found = this.found();
    const to = this.#navigate(key.id, mode.at, found.length);
    if (to !== undefined) {
      this.mode = { ...mode, at: to };
      return;
    }
    const model = found[mode.at];
    if (key.id === "left" || key.id === "right") {
      if (model?.levels === undefined) return;
      const level = stepLevel(model.levels, offeredLevel(model.levels, mode.level), key.id === "left" ? -1 : 1);
      this.mode = { ...mode, level };
      return;
    }
    if (key.id === "backspace") {
      if (mode.query.length > 0) this.mode = { ...mode, query: mode.query.slice(0, -1), at: 0 };
      return;
    }
    if (key.id !== "enter") return this.#type(key.text);
    if (model === undefined) return;
    const slots = this.#host.pools()[mode.pool] ?? [];
    const old = mode.swap ? slots[mode.index] : undefined;
    const fast = old !== undefined && this.#host.describe(old).fast && this.#host.describe(model.id).fastTier;
    const built = this.#host.build(model.id, offeredLevel(model.levels, mode.level), fast);
    if (!built.ok) return this.#say(built.error, "warning");
    if (built.slot === old) {
      this.mode = { kind: "list" };
      return this.#say(`${model.id} is already there`, "muted");
    }
    const next = [...slots];
    next.splice(mode.index, mode.swap ? 1 : 0, built.slot);
    const what = old === undefined ? `added ${model.id}` : `swapped ${this.#host.describe(old).model} for ${model.id}`;
    const saved = await this.#save(mode.pool, next, what, { kind: "slot", pool: mode.pool, index: mode.index });
    if (saved) this.mode = { kind: "list" };
  }

  async #pressRole(key: EditorKey, mode: Extract<Mode, { kind: "role" }>): Promise<void> {
    const roles = this.#host.roles();
    const to = this.#navigate(key.id, mode.at, roles.length);
    if (to !== undefined) {
      this.mode = { ...mode, at: to };
      return;
    }
    const role = roles[mode.at];
    if (key.id !== "enter" || role === undefined) return;
    this.mode = { kind: "list" };
    const value = `pool/${mode.pool}`;
    if (role.value === value) return this.#say(`${role.id} already uses ${mode.pool}`, "muted");
    const outcome = await this.#host.setRole(role.id, value);
    if (!outcome.ok) return this.#say(outcome.error, "error");
    this.#undo.push({
      what: `${role.id} role`,
      row: this.cursor,
      run: async () =>
        this.#host.roles().find((now) => now.id === role.id)?.value === value
          ? this.#host.setRole(role.id, role.value)
          : { ok: false, error: `the ${role.id} role changed since; nothing was undone` },
    });
    this.#say(`${role.id} now uses ${mode.pool}${role.value === undefined ? "" : ` (was ${role.value})`}`, "success");
  }

  // ── Steps ────────────────────────────────────────────────────────────────

  #say(text: string, tone: NonNullable<PoolEditor["status"]>["tone"]): void {
    this.status = { text, tone };
  }

  /** Catch up with an outside change to the pools. True when it ended the step that was open. */
  #follow(): boolean {
    const revision = this.#host.revision();
    if (revision === this.#revision) return false;
    this.#revision = revision;
    const mode = this.mode;
    const ended =
      mode.kind === "move" || mode.kind === "delete" || (mode.kind === "search" && mode.swap) || mode.kind === "role";
    if (ended) {
      this.mode = { kind: "list" };
      this.#say("the pools changed outside this screen", "warning");
    }
    this.#clamp();
    return ended;
  }

  #clamp(): void {
    const pools = this.#host.pools();
    const row = this.cursor;
    if (row.kind === "new") return;
    const slots = pools[row.pool];
    if (slots === undefined) {
      const first = Object.keys(pools)[0];
      this.cursor = first === undefined ? { kind: "new" } : { kind: "slot", pool: first, index: 0 };
    } else if (row.kind === "slot" && row.index >= slots.length) this.cursor = { ...row, index: slots.length - 1 };
  }

  /** The index a navigation key goes to: single steps wrap, pages stop at the ends, as in OMP's own lists. */
  #navigate(id: string, at: number, length: number): number | undefined {
    if (length === 0) return undefined;
    if (id === "up") return (at - 1 + length) % length;
    if (id === "down") return (at + 1) % length;
    if (id === "pageUp" || id === "pageup") return Math.max(0, at - this.page);
    if (id === "pageDown" || id === "pagedown") return Math.min(length - 1, at + this.page);
    if (id === "home") return 0;
    if (id === "end") return length - 1;
    return undefined;
  }

  #jumpPool(delta: number): void {
    const pools = Object.keys(this.#host.pools());
    if (pools.length === 0) return;
    const at = this.cursor.kind === "new" ? (delta > 0 ? -1 : 0) : pools.indexOf(this.cursor.pool);
    this.cursor = { kind: "slot", pool: pools[(at + delta + pools.length) % pools.length] as string, index: 0 };
  }

  #type(text: string | undefined): void {
    if (text === undefined || text.length === 0) return;
    if (this.mode.kind === "search") this.mode = { ...this.mode, query: this.mode.query + text, at: 0 };
    else if (this.mode.kind === "name") this.mode = { kind: "name", text: this.mode.text + text };
  }

  #nameDone(text: string): void {
    const pool = this.#host.poolName(text);
    if (pool === undefined) return this.#say('a pool name needs letters, digits, ".", "_" or "-"', "warning");
    if (this.#host.pools()[pool] === undefined) return this.#startPool(pool);
    this.mode = { kind: "list" };
    this.cursor = { kind: "slot", pool, index: 0 };
    this.#say(`${pool} already exists`, "muted");
  }

  /** A pool exists once it holds a model, so a new one starts by choosing it. */
  #startPool(text: string): void {
    const pool = this.#host.poolName(text);
    if (pool === undefined) return this.#say(`"${text}" cannot be a pool name`, "warning");
    this.#search(pool, 0, false);
  }

  #search(pool: string, index: number, swap: boolean): void {
    const models = this.#host.models();
    if (models.length === 0) return this.#say("no models are available to choose from", "warning");
    const old = swap ? this.#host.describe(this.slots(pool)[index] as string) : undefined;
    const at = old === undefined ? 0 : Math.max(0, models.findIndex((model) => model.id === old.model));
    this.mode = { kind: "search", pool, index, swap, query: "", at, level: old?.level };
  }

  async #replace(row: Extract<Row, { kind: "slot" }>, result: SlotResult, tag?: string): Promise<void> {
    if (!result.ok) return this.#say(result.error, "warning");
    const next = [...this.slots(row.pool)];
    next[row.index] = result.slot;
    await this.#save(row.pool, next, `changed ${this.#host.describe(result.slot).model}`, row, row.index, tag);
  }

  async #save(pool: string, slots: string[] | null, what: string, row: Row, undoIndex?: number, tag?: string): Promise<boolean> {
    const before = this.#host.pools()[pool];
    const previous = before === undefined ? null : [...before];
    const outcome = await this.#host.save(pool, slots, this.#revision);
    if (!outcome.ok) {
      // A refused save may have loaded someone else's list, where an open swap's index means another model.
      this.#follow();
      this.#say(outcome.error, "error");
      return false;
    }
    this.#revision = this.#host.revision();
    // Merge only onto a step nobody else has changed the pool since, or undo would take their change with it.
    const last = this.#undo.at(-1)?.merge;
    const merged = tag !== undefined && last?.tag === tag && same(last.after, previous);
    if (merged) this.#undo.pop();
    const restore = merged ? last.before : previous;
    this.#undo.push({
      what,
      row: undoIndex === undefined || row.kind !== "slot" ? row : { ...row, index: undoIndex },
      ...(tag === undefined ? {} : { merge: { tag, before: restore, after: slots } }),
      run: async () =>
        same(this.#host.pools()[pool], slots)
          ? this.#host.save(pool, restore, this.#revision)
          : { ok: false, error: `${pool} changed since; nothing was undone` },
    });
    this.cursor = row;
    this.#clamp();
    this.#say(what, "success");
    return true;
  }

  async #runUndo(): Promise<void> {
    const step = this.#undo.pop();
    if (step === undefined) return this.#say("nothing to undo", "muted");
    const outcome = await step.run();
    this.#revision = this.#host.revision();
    if (!outcome.ok) {
      this.#clamp();
      return this.#say(outcome.error, "warning");
    }
    this.cursor = step.row;
    this.#clamp();
    this.#say(`undone: ${step.what}`, "success");
  }
}
