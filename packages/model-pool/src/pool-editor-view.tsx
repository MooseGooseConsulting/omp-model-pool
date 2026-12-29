/** @jsxImportSource @oh-my-pi/pi-tui */
// Draws the pool editor and connects it to OMP. Loaded only when the screen
// opens, because it imports OMP's UI library and settings: an OMP without them
// keeps rotating pools and gets the dialog editor instead.

import { signal } from "@oh-my-pi/pi-tui";
import { getKnownRoleIds, getRoleInfo } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { fuzzyFilter } from "@oh-my-pi/pi-coding-agent/utils/fuzzy";
import { type EditorHost, type EditorKey, type ModelChoice, offeredLevel, PoolEditor, type Row, type SlotInfo } from "./pool-editor.js";

/** The OMP settings store (`pi.pi.settings`), as far as roles need it. */
export interface RoleSettings {
  getModelRole(role: string): string | undefined;
  getModelRoleSource(role: string): "project" | "global" | "default";
  getModelRoleProvenance(role: string): string;
  setModelRole(role: string, value: string | undefined): void;
  setProjectModelRole(role: string, value: string): void;
  flush(): Promise<void>;
}

interface Span {
  t: string;
  s?: string;
}
type Line = Span[];

interface ScreenUi {
  custom<T>(
    factory: (ui: { size(): { rows: number; columns: number } }, theme: unknown, keys: unknown, done: (result: T) => void) => unknown,
    options: { overlay: boolean; fullscreen: boolean },
  ): Promise<T>;
}

/** The pool a selector names (`pool/<name>[:level]`), if any. */
function poolOf(selector: unknown): string | undefined {
  return typeof selector === "string" ? /^pool\/([^:]+)/.exec(selector.trim())?.[1] : undefined;
}

/** Pools each agent selects, with the user's per-agent overrides applied. */
async function agentPools(settings: RoleSettings, cwd: string): Promise<Map<string, string[]>> {
  const overrides = (lookup("task.agentModelOverrides")?.get(settings) ?? {}) as Record<string, unknown>;
  const pools = new Map<string, string[]>();
  for (const agent of (await discoverAgents(cwd)).agents) {
    const models: unknown = overrides[agent.name] ?? agent.model;
    for (const model of Array.isArray(models) ? models : [models]) {
      const pool = poolOf(model);
      if (pool === undefined) continue;
      const names = pools.get(pool) ?? [];
      if (!names.includes(agent.name)) pools.set(pool, [...names, agent.name]);
    }
  }
  return pools;
}

/** Role access through OMP's own settings, the way its `/model` screen writes them. */
async function ompHost(settings: RoleSettings, cwd: string): Promise<Pick<EditorHost, "match" | "usedBy" | "roles" | "setRole">> {
  const agents = await agentPools(settings, cwd);
  const roles = () =>
    getKnownRoleIds(settings)
      .map((id) => ({ id, info: getRoleInfo(id, settings) }))
      .filter(({ info }) => info.section === "chat" && info.hidden !== true)
      .map(({ id, info }) => {
        const value = settings.getModelRole(id);
        return { id, name: info.name, ...(value === undefined ? {} : { value }) };
      });
  return {
    match: (models: ModelChoice[], query: string) => fuzzyFilter(models, query, (model) => `${model.id} ${model.name ?? ""}`),
    usedBy: (pool) => [
      ...roles().filter((role) => poolOf(role.value) === pool).map((role) => `${role.id} role`),
      ...(agents.get(pool) ?? []).map((agent) => `${agent} agent`),
    ],
    roles,
    async setRole(role, value) {
      // A value from the command line or a config overlay hides what is saved here.
      if (settings.getModelRoleProvenance(role) === "overlay") {
        return { ok: false, error: `the ${role} role is set by a --config file, so it cannot be changed here` };
      }
      if (value !== undefined && settings.getModelRoleSource(role) === "project") settings.setProjectModelRole(role, value);
      else settings.setModelRole(role, value);
      await settings.flush();
      return settings.getModelRole(role) === value || value === undefined
        ? { ok: true }
        : { ok: false, error: `OMP kept the ${role} role on ${settings.getModelRole(role) ?? "its default"}` };
    },
  };
}

// ── Drawing ────────────────────────────────────────────────────────────────

const pad = (text: string, width: number): string => (text.length >= width ? `${text} ` : text.padEnd(width + 1));

/** The part of `lines` around `at` that fits in `height`. */
function around(lines: Line[], at: number, height: number): Line[] {
  if (lines.length <= height) return lines;
  const start = Math.max(0, Math.min(lines.length - height, at - Math.floor(height / 2)));
  return lines.slice(start, start + height);
}

/** Width of the model column: the longest name, cut so `rest` columns stay free for what follows it. */
const modelWidth = (models: string[], columns: number, rest: number): number =>
  Math.max(12, Math.min(columns - rest, Math.max(24, ...models.map((model) => model.length))));

function modelSpans(name: string, width: number, on: boolean): Line {
  const model = name.length > width ? `${name.slice(0, width - 1)}…` : name;
  const slash = model.indexOf("/") + 1;
  return [{ t: model.slice(0, slash), s: "dim" }, { t: pad(model.slice(slash), width - slash), ...(on ? { s: "strong" } : {}) }];
}

function levelSpan(level: string | undefined, adjustable: boolean): Span {
  return { t: pad(level ?? (adjustable ? "default" : "–"), 9), s: level === undefined ? "dim" : "accent" };
}

/** What follows an entry's level: its speed, and why it cannot be used or that it is next. */
function markers(info: SlotInfo, next: boolean): Line {
  return [
    ...(info.fast ? [{ t: "fast ", s: "accent" }] : []),
    ...(info.problem !== undefined ? [{ t: info.problem, s: "error" }] : []),
    ...(next ? [{ t: "next", s: "success" }] : []),
  ];
}

function listLines(editor: PoolEditor, host: EditorHost, columns: number): { lines: Line[]; at: number } {
  const rows = editor.rows();
  const all = Object.entries(host.pools());
  const infos = all.flatMap(([, slots]) => slots.map((slot) => host.describe(slot)));
  // Any usable entry can become the next one.
  const longest = Math.max(0, ...infos.map((info) => markers(info, info.problem === undefined).reduce((sum, { t }) => sum + t.length, 0)));
  // Pointer, position, the space after the name, and the level.
  const width = modelWidth(infos.map((info) => info.model), columns, 2 + 3 + 1 + 10 + longest);
  const nameWidth = Math.max(12, ...all.map(([pool]) => pool.length));
  const lines: Line[] = [];
  let at = 0;
  const highlighted = (row: Row): boolean => JSON.stringify(row) === JSON.stringify(editor.cursor);
  for (const row of rows) {
    const on = highlighted(row);
    if (row.kind !== "slot" && lines.length > 0) lines.push([{ t: " " }]);
    if (on) at = lines.length;
    const pointer: Span = { t: on ? "❯ " : "  ", s: "accent" };
    if (row.kind === "new") lines.push([pointer, { t: "+ New pool", s: on ? "accent strong" : "accent" }]);
    else if (row.kind === "pool") {
      const used = host.usedBy(row.pool);
      lines.push([
        pointer,
        { t: pad(row.pool, nameWidth), s: "strong" },
        used.length === 0 ? { t: "not used by any role or agent", s: "warning" } : { t: `used by ${used.join(", ")}`, s: "muted" },
      ]);
    } else {
      const info = host.describe(editor.slots(row.pool)[row.index] as string);
      const lifted = editor.mode.kind === "move" && on;
      lines.push([
        pointer,
        { t: lifted ? " ↕ " : `${String(row.index + 1).padStart(2)} `, s: lifted ? "accent" : "dim" },
        ...modelSpans(info.model, width, on),
        levelSpan(info.level, info.levels !== undefined),
        ...markers(info, host.next(row.pool) === row.index && editor.mode.kind !== "move"),
      ]);
    }
  }
  return { lines, at };
}

function body(editor: PoolEditor, host: EditorHost, columns: number): { title: string; lines: Line[]; at: number } {
  const mode = editor.mode;
  switch (mode.kind) {
    case "search": {
      const found = editor.found();
      const width = modelWidth(found.map((model) => model.id), columns, 2 + 1 + 10 + "current".length);
      const old = mode.swap ? host.describe(host.pools()[mode.pool]?.[mode.index] ?? "").model : undefined;
      const lines = found.map((model, index): Line => {
        const on = index === mode.at;
        return [
          { t: on ? "❯ " : "  ", s: "accent" },
          ...modelSpans(model.id, width, on),
          ...(on ? [levelSpan(offeredLevel(model.levels, mode.level), model.levels !== undefined)] : []),
          ...(model.id === old ? [{ t: "current", s: "success" }] : []),
        ];
      });
      return {
        title: old === undefined ? `Add a model to ${mode.pool}` : `Swap ${old} in ${mode.pool}`,
        lines: lines.length > 0 ? lines : [[{ t: "  No matching models", s: "muted" }]],
        at: mode.at,
      };
    }
    case "role": {
      const roles = host.roles();
      const width = Math.max(...roles.map((role) => role.id.length));
      return {
        title: `Use ${mode.pool} for which role?`,
        lines: roles.map((role, index) => [
          { t: index === mode.at ? "❯ " : "  ", s: "accent" },
          { t: pad(role.id, width + 1), ...(index === mode.at ? { s: "strong" } : {}) },
          { t: role.value ?? "chosen by OMP", s: "muted" },
        ]),
        at: mode.at,
      };
    }
    case "name":
      return { title: "New pool", lines: [[{ t: "  Name: " }, { t: mode.text, s: "strong" }, { t: "▏", s: "accent" }]], at: 0 };
    default:
      return { title: "Model pools", ...listLines(editor, host, columns) };
  }
}

/** Every line of the screen, top to bottom, for a terminal of this size. */
function screen(editor: PoolEditor, host: EditorHost, { rows, columns }: { rows: number; columns: number }, note: string | undefined): Line[] {
  const { title, lines, at } = body(editor, host, columns);
  const mode = editor.mode;
  const head: Line[] = [[{ t: title, s: "accent strong" }, ...(note === undefined ? [] : [{ t: `  ${note}`, s: "warning" }])]];
  if (mode.kind === "search") head.push([{ t: "Search: ", s: "muted" }, { t: mode.query }, { t: "▏", s: "accent" }]);
  head.push([{ t: " " }]);
  const foot: Line[] = [[{ t: " " }]];
  if (mode.kind === "delete") {
    const used = host.usedBy(mode.pool);
    foot.push([{ t: `Delete ${mode.pool}?`, s: "warning strong" }, { t: used.length === 0 ? " Nothing uses it." : ` ${used.join(", ")} will stop finding it.`, s: "warning" }]);
  } else foot.push(editor.status === undefined ? [{ t: " " }] : [{ t: editor.status.text, s: editor.status.tone }]);
  // No-break spaces keep a key with its label when the line wraps.
  foot.push(editor.hints().flatMap(([key, what]): Line => [{ t: key, s: "accent" }, { t: `\u00a0${what.replaceAll(" ", "\u00a0")}   `, s: "muted" }]));
  // Two rows spare: the hints may wrap on a narrow terminal.
  const height = Math.max(3, rows - head.length - foot.length - 2);
  editor.page = height;
  return [...head, ...around(lines, at, height), ...foot];
}

/** Open the editor and resolve when the user closes it. */
export async function openPoolEditor(options: {
  ui: ScreenUi;
  settings: RoleSettings;
  cwd: string;
  host: Omit<EditorHost, "match" | "usedBy" | "roles" | "setRole">;
  note?: string;
  startPool?: string;
}): Promise<void> {
  const host: EditorHost = { ...options.host, ...(await ompHost(options.settings, options.cwd)) };
  await options.ui.custom<void>(
    (ui, _theme, _keys, done) => {
      const drawn = signal(0);
      const editor = new PoolEditor(host, () => done(), options.startPool);
      const redraw = () => drawn.set(drawn() + 1);
      const onKey = (key: EditorKey & { kind?: string }): boolean => {
        if (key.kind !== "release") void editor.press(key).then(redraw);
        return true;
      };
      const onPaste = (paste: { text: string }): boolean => {
        void editor.paste(paste.text).then(redraw);
        return true;
      };
      return (
        <col onKey={onKey} onPaste={onPaste}>
          {() => {
            drawn();
            const lines = screen(editor, host, ui.size(), options.note);
            return lines.map((spans, index) => <text spans={spans} wrap={index === lines.length - 1 ? "word" : "none"} />);
          }}
        </col>
      );
    },
    { overlay: true, fullscreen: true },
  );
}
