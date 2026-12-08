// Catalog helpers for the interactive `/model-pool` pickers.
//
// Everything here is pure (the one file read is `readOmpAgentConfig`) and has
// no dependency beyond Node built-ins, so the extension stays loadable without
// installing OMP packages. The goal is that the pool picker lists the same
// models OMP's own `/model` picker lists:
//
//   * `enabledModels` from `<agentDir>/config.yml` (and `<cwd>/.omp/config.yml`)
//     is an allow-list, matched with the same glob engine OMP uses (`Bun.Glob`,
//     against both the full `provider/id` and the bare id, lower-cased);
//   * chat roles list chat models only (embedding / image / speech models are
//     hidden), kind-specific roles list their own kind;
//   * the thinking ladder offered for a slot is the model's own.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Minimal structural model: only the fields the pickers read. */
export interface CatalogModel {
  id?: unknown;
  provider?: unknown;
  name?: unknown;
  kind?: unknown;
  reasoning?: unknown;
  thinking?: unknown;
  webSearch?: unknown;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Identity.
// ---------------------------------------------------------------------------

/** `provider/id` identity of a model; `""` when it carries no id. */
export function identityOf(model: CatalogModel): string {
  const provider = typeof model.provider === "string" && model.provider.length > 0 ? `${model.provider}/` : "";
  return typeof model.id === "string" && model.id.length > 0 ? `${provider}${model.id}` : "";
}

// ---------------------------------------------------------------------------
// Built-in OMP roles.
// ---------------------------------------------------------------------------

/** OMP's canonical built-in model roles, in display order. */
export const OMP_BUILTIN_ROLES: readonly string[] = [
  "default",
  "smol",
  "slow",
  "plan",
  "task",
  "commit",
  "tiny",
  "vision",
  "advisor",
  "widget",
  "memory",
  "judge",
  "image",
  "speech",
  "dictation",
  "web",
];

// ---------------------------------------------------------------------------
// `config.yml` (modelRoles + enabledModels).
// ---------------------------------------------------------------------------

export interface OmpAgentConfig {
  /** Role names in declaration order, without a leading `@`. */
  modelRoles: string[];
  /** The `enabledModels` allow-list patterns, in file order. Empty means "no filter". */
  enabledModels: string[];
  /** True when `enabledModels` was explicitly present in config. */
  hasEnabledModels?: boolean;
  /** Set when a config file exists but could not be read/parsed; the result fails open. */
  note?: string;
}

/** Strip an unquoted `# ...` comment from a YAML line, respecting single and double quotes. */
function stripUnquotedComment(line: string): string {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quote !== undefined) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1] as string))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Remove surrounding quotes and unquoted trailing comments from a YAML scalar. */
function cleanScalar(raw: string): string {
  const text = stripUnquotedComment(raw).trim();
  if (text.length >= 2 && (text.startsWith('"') || text.startsWith("'"))) {
    const quote = text[0] as string;
    if (text.endsWith(quote)) {
      const inner = text.slice(1, -1);
      return quote === '"' ? inner.replace(/\\(["\\])/g, "$1") : inner.replace(/''/g, "'");
    }
  }
  return text;
}

/** Split a flow-list body (`a, b, {c,d}`) at top-level commas, respecting quotes, braces, and brackets. */
function splitFlowItems(text: string): string[] {
  const parts: string[] = [];
  let brace = 0;
  let bracket = 0;
  let quote: '"' | "'" | undefined;
  let current = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote !== undefined) {
      current += ch;
      if (quote === '"' && ch === "\\" && i + 1 < text.length) {
        current += text[i + 1] as string;
        i++;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    if (ch === "," && brace === 0 && bracket === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts.map((p) => cleanScalar(p)).filter((p) => p.length > 0);
}

/** Extract top-level mapping keys from a YAML flow mapping body (`a: x, "b": y`). */
function parseFlowMapKeys(body: string): string[] {
  const keys: string[] = [];
  for (const entry of splitFlowItems(body)) {
    const m = entry.match(/^(?:"([^"]+)"|'([^']+)'|([^:#\s][^:#]*?))\s*:/);
    const rawKey = (m?.[1] ?? m?.[2] ?? m?.[3])?.trim();
    if (rawKey === undefined || rawKey.length === 0) continue;
    const normalized = rawKey.startsWith("@") ? rawKey.slice(1).trim() : rawKey;
    if (normalized.length > 0 && !keys.includes(normalized)) keys.push(normalized);
  }
  return keys;
}

/** `~` and `~/...` expanded to the home directory, the way OMP expands scope prefixes. */
function expandTilde(prefix: string): string {
  if (prefix === "~") return os.homedir();
  if (prefix.startsWith("~/") || prefix.startsWith("~\\")) return path.join(os.homedir(), prefix.slice(2));
  return prefix;
}

/** True when `cwd` is the scope prefix or one of its subdirectories (OMP's lexical rule). */
export function cwdWithinScope(prefix: string, cwd: string): boolean {
  const base = path.resolve(expandTilde(prefix));
  const rel = path.relative(base, path.resolve(cwd));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return value.trim().length > 0 ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
}

/**
 * The models a path-scoped `enabledModels` entry contributes at `cwd`: none
 * unless `cwd` is inside one of its `path`/`paths`/`pathPrefix`/`pathPrefixes`
 * (an entry naming no prefix contributes nothing, as in OMP).
 */
function scopedEnabledModels(entry: Record<string, unknown>, cwd: string | undefined): string[] {
  const prefixes = [
    ...stringList(entry["path"]),
    ...stringList(entry["paths"]),
    ...stringList(entry["pathPrefix"]),
    ...stringList(entry["pathPrefixes"]),
  ];
  if (cwd === undefined || prefixes.length === 0) return [];
  if (!prefixes.some((prefix) => cwdWithinScope(prefix, cwd))) return [];
  return [...stringList(entry["values"]), ...stringList(entry["items"]), ...stringList(entry["models"])];
}

/** Extract `modelRoles` and `enabledModels` from an already-parsed YAML object. */
function extractFromParsedDoc(doc: unknown, cwd?: string): OmpAgentConfig | undefined {
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return undefined;
  const record = doc as Record<string, unknown>;
  const modelRoles: string[] = [];
  const rawRoles = record["modelRoles"];
  if (rawRoles !== null && typeof rawRoles === "object" && !Array.isArray(rawRoles)) {
    for (const rawKey of Object.keys(rawRoles as Record<string, unknown>)) {
      const normalized = rawKey.trim().replace(/^@/, "").trim();
      if (normalized.length > 0 && !modelRoles.includes(normalized)) modelRoles.push(normalized);
    }
  }
  const enabledModels: string[] = [];
  let hasEnabledModels = false;
  const rawEnabled = record["enabledModels"];
  if (Array.isArray(rawEnabled)) {
    hasEnabledModels = true;
    for (const item of rawEnabled) {
      if (typeof item === "string") {
        const cleaned = item.trim();
        if (cleaned.length > 0) enabledModels.push(cleaned);
      } else if (item !== null && typeof item === "object" && !Array.isArray(item)) {
        enabledModels.push(...scopedEnabledModels(item as Record<string, unknown>, cwd));
      }
    }
  }
  return { modelRoles, enabledModels, hasEnabledModels };
}

/** Try Bun's built-in YAML 1.2 parser when running inside OMP (Bun). */
function tryBunYamlParse(text: string, cwd?: string): OmpAgentConfig | undefined {
  const bun = (globalThis as { Bun?: { YAML?: { parse?: (input: string) => unknown } } }).Bun;
  if (typeof bun?.YAML?.parse !== "function") return undefined;
  try {
    return extractFromParsedDoc(bun.YAML.parse(text), cwd);
  } catch {
    return undefined;
  }
}

/** Find the closing delimiter (`]` or `}`) in accumulated flow text, ignoring quotes. */
function findFlowClose(text: string, openCh: "[" | "{", closeCh: "]" | "}"): number {
  let depth = 0;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote !== undefined) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Pure-JS fallback parser for `modelRoles` and `enabledModels` in `config.yml`. */
function parseOmpAgentConfigFallback(text: string, cwd?: string): OmpAgentConfig {
  const modelRoles: string[] = [];
  const enabledModels: string[] = [];
  let hasEnabledModels = false;
  let section: "modelRoles" | "enabledModels" | "other" = "other";
  let childIndent = -1;
  let flowKind: "enabledModels" | "modelRoles" | undefined;
  let flowBuf = "";

  const pushRole = (rawName: string): void => {
    const name = rawName.trim().replace(/^@/, "").trim();
    if (name.length > 0 && !modelRoles.includes(name)) modelRoles.push(name);
  };

  // A path-scoped `enabledModels` item (`- path: ~/work` + `models: [...]`):
  // its fields are collected until the item ends, then applied only when
  // `cwd` is inside one of its prefixes.
  let scoped: { dashIndent: number; fields: Record<string, string[]>; listKey?: string | undefined } | undefined;
  const scopedField = (target: NonNullable<typeof scoped>, key: string, rest: string): void => {
    const list = (target.fields[key] ??= []);
    target.listKey = undefined;
    if (rest.length === 0) target.listKey = key;
    else if (rest.startsWith("[")) {
      const closeIdx = findFlowClose(rest, "[", "]");
      if (closeIdx >= 0) list.push(...splitFlowItems(rest.slice(1, closeIdx)));
    } else {
      const value = cleanScalar(rest);
      if (value.length > 0) list.push(value);
    }
  };
  const flushScoped = (): void => {
    if (scoped === undefined) return;
    enabledModels.push(...scopedEnabledModels(scoped.fields, cwd));
    scoped = undefined;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const noComment = stripUnquotedComment(rawLine);
    if (noComment.trim().length === 0) continue;

    // Accumulate multiline flow sequence `[...]` or flow mapping `{...}`.
    if (flowKind !== undefined) {
      flowBuf += ` ${noComment.trim()}`;
      const openCh = flowKind === "enabledModels" ? "[" : "{";
      const closeCh = flowKind === "enabledModels" ? "]" : "}";
      const closeIdx = findFlowClose(flowBuf, openCh, closeCh);
      if (closeIdx >= 0) {
        const inner = flowBuf.slice(flowBuf.indexOf(openCh) + 1, closeIdx);
        if (flowKind === "enabledModels") {
          enabledModels.push(...splitFlowItems(inner));
        } else {
          for (const k of parseFlowMapKeys(inner)) pushRole(k);
        }
        flowKind = undefined;
        flowBuf = "";
        section = "other";
      }
      continue;
    }

    const indent = noComment.length - noComment.trimStart().length;

    // Lines nested inside a path-scoped item belong to that item.
    if (scoped !== undefined && section === "enabledModels" && indent > scoped.dashIndent) {
      const nestedItem = noComment.match(/^\s*-\s+(.*)$/);
      if (nestedItem !== null) {
        if (scoped.listKey !== undefined) {
          const value = cleanScalar(nestedItem[1] as string);
          if (value.length > 0) (scoped.fields[scoped.listKey] ??= []).push(value);
        }
        continue;
      }
      const field = noComment.match(/^\s*([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (field !== null) scopedField(scoped, field[1] as string, (field[2] as string).trim());
      continue;
    }
    flushScoped();

    // Valid YAML allows 0-indented sequence items (`enabledModels:\n- p/a`).
    // Handle them BEFORE checking for a new top-level key at indent 0.
    if (section === "enabledModels") {
      const seqItem = noComment.match(/^(\s*)-\s+(.*)$/);
      if (seqItem !== null) {
        const body = (seqItem[2] as string).trim();
        const field = body.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
        if (field !== null) {
          // A path-scoped object item, not a model glob.
          scoped = { dashIndent: (seqItem[1] as string).length, fields: {} };
          scopedField(scoped, field[1] as string, (field[2] as string).trim());
        } else {
          const value = cleanScalar(body);
          if (value.length > 0) enabledModels.push(value);
        }
        continue;
      }
    }

    if (indent === 0) {
      const top = noComment.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z_][\w-]*))\s*:\s*(.*)$/);
      if (top === null) {
        section = "other";
        continue;
      }
      const key = (top[1] ?? top[2] ?? top[3]) as string;
      const rest = (top[4] as string).trim();
      childIndent = -1;
      if (key === "enabledModels") {
        hasEnabledModels = true;
        if (rest.startsWith("[")) {
          const closeIdx = findFlowClose(rest, "[", "]");
          if (closeIdx >= 0) {
            enabledModels.push(...splitFlowItems(rest.slice(1, closeIdx)));
            section = "other";
          } else {
            flowKind = "enabledModels";
            flowBuf = rest;
            section = "other";
          }
        } else {
          section = "enabledModels";
        }
      } else if (key === "modelRoles") {
        if (rest.startsWith("{")) {
          const closeIdx = findFlowClose(rest, "{", "}");
          if (closeIdx >= 0) {
            for (const k of parseFlowMapKeys(rest.slice(1, closeIdx))) pushRole(k);
            section = "other";
          } else {
            flowKind = "modelRoles";
            flowBuf = rest;
            section = "other";
          }
        } else {
          section = "modelRoles";
        }
      } else {
        section = "other";
      }
      continue;
    }

    if (section === "modelRoles") {
      if (childIndent < 0) childIndent = indent;
      if (indent !== childIndent) continue;
      const entry = noComment.match(/^\s*(?:"([^"]+)"|'([^']+)'|([^:#\s][^:#]*?))\s*:/);
      const name = entry?.[1] ?? entry?.[2] ?? entry?.[3];
      if (name !== undefined) pushRole(name);
    }
  }
  flushScoped();
  return { modelRoles, enabledModels, hasEnabledModels };
}

/**
 * Parse the two keys the pickers need out of an OMP `config.yml` document.
 * Path-scoped `enabledModels` entries apply only when `cwd` is inside their
 * scope; without a `cwd` they are left out.
 */
export function parseOmpAgentConfig(text: string, cwd?: string): OmpAgentConfig {
  return tryBunYamlParse(text, cwd) ?? parseOmpAgentConfigFallback(text, cwd);
}

function readSingleConfigFile(file: string, cwd?: string): OmpAgentConfig {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { modelRoles: [], enabledModels: [] };
    return {
      modelRoles: [],
      enabledModels: [],
      note: `could not read ${file} (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  try {
    return parseOmpAgentConfig(text, cwd);
  } catch (err) {
    return {
      modelRoles: [],
      enabledModels: [],
      note: `could not parse ${file} (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

/**
 * Read `<agentDir>/config.yml` and, when `cwd` is provided, merge `<cwd>/.omp/config.yml`.
 * Missing or unreadable files fail open (recording a diagnostic `note` when unreadable).
 */
export function readOmpAgentConfig(agentDir: string, cwd?: string): OmpAgentConfig {
  const scopeCwd = cwd === undefined || cwd.trim().length === 0 ? undefined : cwd;
  const base = readSingleConfigFile(path.join(agentDir, "config.yml"), scopeCwd);
  if (scopeCwd === undefined) return base;
  const projectFile = path.join(scopeCwd, ".omp", "config.yml");
  const project = readSingleConfigFile(projectFile, scopeCwd);
  const modelRoles = [...base.modelRoles];
  for (const r of project.modelRoles) if (!modelRoles.includes(r)) modelRoles.push(r);
  const enabledModels = project.hasEnabledModels ? project.enabledModels : base.enabledModels;
  const hasEnabledModels = Boolean(project.hasEnabledModels || base.hasEnabledModels);
  const notes = [base.note, project.note].filter((n): n is string => n !== undefined && n.length > 0);
  const out: OmpAgentConfig = { modelRoles, enabledModels, hasEnabledModels };
  if (notes.length > 0) out.note = notes.join("; ");
  return out;
}

// ---------------------------------------------------------------------------
// Glob matching (parity with OMP's `matchingGlobModels`).
// ---------------------------------------------------------------------------

const MAX_BRACE_EXPANSIONS = 256;

/** Expand `{a,b}` alternations (nested allowed, bounded) into plain patterns. */
export function expandBraces(pattern: string): string[] {
  let open = -1;
  let bracket = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{" && bracket === 0) {
      open = i;
      break;
    }
  }
  if (open < 0) return [pattern];
  let depth = 0;
  let bracketDepth = 0;
  let close = -1;
  for (let i = open; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (bracketDepth === 0 && ch === "{") depth++;
    else if (bracketDepth === 0 && ch === "}") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return [pattern];
  const head = pattern.slice(0, open);
  const tail = pattern.slice(close + 1);
  const inner = pattern.slice(open + 1, close);
  const alternatives: string[] = [];
  let level = 0;
  let inBracket = 0;
  let current = "";
  for (const ch of inner) {
    if (ch === "[") inBracket++;
    else if (ch === "]") inBracket = Math.max(0, inBracket - 1);
    else if (inBracket === 0 && ch === "{") level++;
    else if (inBracket === 0 && ch === "}") level--;
    if (ch === "," && level === 0 && inBracket === 0) {
      alternatives.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  alternatives.push(current);
  const out: string[] = [];
  for (const alternative of alternatives) {
    for (const expanded of expandBraces(`${head}${alternative}${tail}`)) {
      out.push(expanded);
      if (out.length >= MAX_BRACE_EXPANSIONS) return out;
    }
  }
  return out;
}

const REGEX_SPECIAL = /[.+^${}()|\\]/;

/** Convert one brace-free glob into a RegExp (`*` and `?` never cross `/`; `**` does). */
function globToRegExp(glob: string): RegExp | undefined {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else if (ch === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close < 0) {
        source += "\\[";
        continue;
      }
      let body = glob.slice(i + 1, close);
      if (body.startsWith("!")) body = `^/${body.slice(1)}`;
      else if (body.startsWith("^")) body = `^/${body.slice(1)}`;
      source += `[${body.replace(/\\/g, "\\\\")}]`;
      i = close;
    } else if (REGEX_SPECIAL.test(ch)) {
      source += `\\${ch}`;
    } else {
      source += ch;
    }
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return undefined;
  }
}

interface BunGlobLike {
  match(input: string): boolean;
}
type BunGlobCtor = new (pattern: string) => BunGlobLike;

function bunGlob(): BunGlobCtor | undefined {
  const bun = (globalThis as { Bun?: { Glob?: unknown } }).Bun;
  return typeof bun?.Glob === "function" ? (bun.Glob as BunGlobCtor) : undefined;
}

/**
 * A matcher for one pattern. Inside OMP (Bun) this is `Bun.Glob`, the engine
 * OMP's own `enabledModels` filter uses; elsewhere it is an equivalent
 * pure-JS matcher so tests and non-Bun hosts agree on the common syntax.
 */
export function compileGlob(pattern: string): (candidate: string) => boolean {
  const lowered = pattern.toLowerCase();
  const Glob = bunGlob();
  if (Glob !== undefined) {
    try {
      const glob = new Glob(lowered);
      return (candidate) => glob.match(candidate);
    } catch {
      // Fall through to the portable matcher.
    }
  }
  const regexes = expandBraces(lowered)
    .map(globToRegExp)
    .filter((re): re is RegExp => re !== undefined);
  if (regexes.length === 0) return () => false;
  return (candidate) => regexes.some((re) => re.test(candidate));
}

// ---------------------------------------------------------------------------
// Thinking levels & shared selector-effort grammar.
// ---------------------------------------------------------------------------

/** Every effort OMP accepts, lowest to highest (`off` is handled separately). */
export const THINKING_EFFORT_LADDER: readonly string[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** All canonical thinking tokens accepted by OMP's public thinking setter. */
const ALL_THINKING_LEVELS: readonly string[] = ["inherit", "off", ...THINKING_EFFORT_LADDER];

/** Route slugs after `@` in a selector: slash-separated alphanumeric/hyphen words. */
const ROUTE_PATTERN = "[A-Za-z0-9-]+(?:/[A-Za-z0-9-]+)*";
const RE_COLON_AT_ROUTE = new RegExp(`^(.+?):([A-Za-z][A-Za-z0-9]*)@(${ROUTE_PATTERN})$`);
const RE_AT_ROUTE_COLON = new RegExp(`^(.+?)@(${ROUTE_PATTERN}):([A-Za-z][A-Za-z0-9]*)$`);
const RE_AT_ROUTE_ONLY = new RegExp(`^(.+?)@(${ROUTE_PATTERN})$`);
const RE_PLAIN_COLON = /^(.+?):([A-Za-z][A-Za-z0-9]*)$/;

/**
 * Map a suffix token to a canonical thinking level (exact match or unique
 * >=2-char prefix, plus `"auto"`). Case-sensitive, like rotation's own
 * grammar: `HIGH` is not a level, so it is reported instead of being saved and
 * then silently ignored. Returns `undefined` if unrecognized or ambiguous.
 */
export function canonicalEffortToken(token: string): string | undefined {
  const trimmed = token.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed === "auto") return "auto";
  if (ALL_THINKING_LEVELS.includes(trimmed)) return trimmed;
  if (trimmed.length < 2) return undefined;
  const matches = ALL_THINKING_LEVELS.filter((level) => level.startsWith(trimmed));
  return matches.length === 1 ? matches[0] : undefined;
}

export interface ParsedSlotEffort {
  /** The model selector without the thinking suffix (and without `@route`). */
  base: string;
  /** Optional `@upstream` route preserved from routed selectors. */
  route?: string;
  /** Canonical thinking level if a recognized suffix was present. */
  level?: string;
}

/**
 * Parse a pool slot into `{ base, route, level }` using the same grammar as
 * rotation (`id:level@route`, `id@route:level`, `id:level`), including unique
 * abbreviated prefixes like `:hi`. When `isLiteralId` is true (the whole slot
 * matches a literal registered model ID like `p/b:high`), nothing is stripped.
 */
export function parseSlotEffort(slot: string, isLiteralId = false): ParsedSlotEffort {
  const trimmed = slot.trim();
  if (isLiteralId) return { base: trimmed };

  const viaColon = trimmed.match(RE_COLON_AT_ROUTE);
  if (viaColon !== null) {
    const [, literal, token, route] = viaColon;
    if (literal !== undefined && token !== undefined && route !== undefined) {
      const canonical = canonicalEffortToken(token);
      if (canonical !== undefined) return { base: literal, route, level: canonical };
    }
  }

  const viaRoute = trimmed.match(RE_AT_ROUTE_COLON);
  if (viaRoute !== null) {
    const [, literal, route, token] = viaRoute;
    if (literal !== undefined && route !== undefined && token !== undefined) {
      const canonical = canonicalEffortToken(token);
      if (canonical !== undefined) return { base: literal, route, level: canonical };
    }
  }

  const plain = trimmed.match(RE_PLAIN_COLON);
  if (plain !== null) {
    const [, literal, token] = plain;
    if (literal !== undefined && token !== undefined) {
      const canonical = canonicalEffortToken(token);
      if (canonical !== undefined) return { base: literal, level: canonical };
    }
  }

  const routeOnly = trimmed.match(RE_AT_ROUTE_ONLY);
  if (routeOnly !== null) {
    const [, literal, route] = routeOnly;
    if (literal !== undefined && route !== undefined) return { base: literal, route };
  }

  return { base: trimmed };
}

/**
 * Format a known model selector `base` with an optional thinking `level` and
 * optional `@route`, WITHOUT ever stripping a literal `:suffix` from `base`.
 */
export function formatSlotWithEffort(base: string, level: string | undefined, route?: string): string {
  const hasLevel = level !== undefined && level.length > 0;
  if (route !== undefined && route.length > 0) {
    return hasLevel ? `${base}:${level}@${route}` : `${base}@${route}`;
  }
  return hasLevel ? `${base}:${level}` : base;
}

/**
 * Detect an unrecognized `:token` effort suffix on a selector (e.g. `p/a:bogus`)
 * that OMP's resolver would otherwise ignore with a warning. Returns the invalid
 * token, or `undefined` when the selector is valid (or is a literal model ID).
 */
export function findInvalidThinkingSuffix(selector: string, resolvedIdentity: string): string | undefined {
  const trimmed = selector.trim();
  if (trimmed.length === 0 || trimmed.startsWith("@")) return undefined;
  if (trimmed === resolvedIdentity) return undefined;

  let token: string | undefined;
  const viaColon = trimmed.match(RE_COLON_AT_ROUTE);
  if (viaColon !== null) token = viaColon[2];
  else {
    const viaRoute = trimmed.match(RE_AT_ROUTE_COLON);
    if (viaRoute !== null) token = viaRoute[3];
    else {
      const plain = trimmed.match(RE_PLAIN_COLON);
      if (plain !== null) token = plain[2];
    }
  }
  if (token === undefined) {
    // Any other trailing `:suffix` (`p/a:123`) is one OMP drops with a warning,
    // unless it is part of the literal id the selector resolved to.
    const colon = trimmed.lastIndexOf(":");
    if (colon < 0) return undefined;
    const tail = trimmed.slice(colon + 1).split("@")[0] as string;
    if (tail.length === 0 || tail.includes("/")) return undefined;
    token = tail;
  }
  if (resolvedIdentity.endsWith(`:${token}`)) return undefined;
  const bare = resolvedIdentity.slice(resolvedIdentity.indexOf("/") + 1);
  if (trimmed === bare) return undefined;
  return canonicalEffortToken(token) === undefined ? token : undefined;
}

/** A trailing `:level` of a selector; `base` is the selector without it. */
export function stripThinkingSuffix(selector: string): { base: string; level?: string } {
  const parsed = parseSlotEffort(selector, false);
  const base = parsed.route !== undefined ? `${parsed.base}@${parsed.route}` : parsed.base;
  return parsed.level === undefined ? { base } : { base, level: parsed.level };
}

/** `base` plus `:level`; `undefined` keeps `base` verbatim (never strips literal IDs). */
export function applyThinkingSuffix(base: string, level: string | undefined): string {
  return formatSlotWithEffort(base, level);
}

export interface ThinkingChoice {
  label: string;
  description?: string;
  /** The `:level` to save; `undefined` saves the bare selector. */
  value: string | undefined;
}

/**
 * The thinking choices to offer for a model, or `undefined` when the model does
 * not reason (nothing to choose, the bare selector is saved).
 */
export function thinkingChoicesForModel(model: CatalogModel): ThinkingChoice[] | undefined {
  if (model.reasoning === false) return undefined;
  const thinking =
    model.thinking !== null && typeof model.thinking === "object"
      ? (model.thinking as { efforts?: unknown; defaultLevel?: unknown })
      : undefined;
  const declared = Array.isArray(thinking?.efforts)
    ? (thinking?.efforts as unknown[]).filter(
        (e): e is string => typeof e === "string" && THINKING_EFFORT_LADDER.includes(e),
      )
    : [];
  if (Array.isArray(thinking?.efforts) && declared.length === 0 && model.reasoning === true) return undefined;
  const efforts = declared.length > 0 ? declared : [...THINKING_EFFORT_LADDER];
  const defaultLevel = typeof thinking?.defaultLevel === "string" ? thinking.defaultLevel : undefined;
  const choices: ThinkingChoice[] = [
    {
      label: "Default",
      description: defaultLevel === undefined ? "use OMP's / the model's default effort" : `model default: ${defaultLevel}`,
      value: undefined,
    },
    { label: "off", description: "no thinking", value: "off" },
  ];
  for (const effort of efforts) choices.push({ label: effort, value: effort });
  return choices;
}

// ---------------------------------------------------------------------------
// Enabled-model allow-list and role kinds.
// ---------------------------------------------------------------------------

export interface EnabledFilterResult {
  models: CatalogModel[];
  /** True when an allow-list is configured (so an empty result is deliberate, not a missing filter). */
  filtered: boolean;
}

/** Normalize dotted vs dashed revision digits (`5.5` <-> `5-5`) for non-glob matching. */
function normalizeRevision(text: string): string {
  return text.toLowerCase().replace(/(\d)\.(\d)/g, "$1-$2");
}

/** OMP treats a scope pattern as a glob only when it has `*`, `?` or `[`. */
function isGlobPattern(pattern: string): boolean {
  return /[*?[]/.test(pattern);
}

/**
 * Keep only the models `enabledModels` allows, the way OMP's `/model` picker
 * does. An empty pattern list means no filter. `resolve` is the host's model
 * resolver: it expands `@role` / `pi/<role>` patterns and resolves every
 * non-glob pattern the way OMP does (exact, then fuzzy), falling back to exact
 * and revision-normalized matching when the host cannot resolve it.
 */
export function filterByEnabledModels(
  models: readonly CatalogModel[],
  patterns: readonly string[],
  resolve?: (pattern: string) => CatalogModel | undefined,
): EnabledFilterResult {
  if (patterns.length === 0) return { models: [...models], filtered: false };
  const allowed = new Set<CatalogModel>();
  const addResolved = (pattern: string): boolean => {
    const hit = resolve?.(pattern);
    const target = hit === undefined || hit === null ? "" : identityOf(hit);
    if (target.length === 0) return false;
    let added = false;
    for (const m of models) {
      if (identityOf(m) === target) {
        allowed.add(m);
        added = true;
      }
    }
    return added;
  };
  for (const pattern of patterns) {
    if (pattern.startsWith("@") || pattern.startsWith("pi/")) {
      addResolved(pattern);
      continue;
    }
    if (!isGlobPattern(pattern) && addResolved(pattern)) continue;
    let matched = matchPattern(models, pattern);
    if (matched.length === 0) {
      const { base, level } = stripThinkingSuffix(pattern);
      if (level !== undefined) matched = matchPattern(models, base);
    }
    for (const m of matched) allowed.add(m);
  }
  return { models: models.filter((m) => allowed.has(m)), filtered: true };
}

function matchPattern(models: readonly CatalogModel[], pattern: string): CatalogModel[] {
  if (isGlobPattern(pattern)) {
    const match = compileGlob(pattern);
    return models.filter((m) => {
      const full = identityOf(m).toLowerCase();
      const bare = typeof m.id === "string" ? m.id.toLowerCase() : "";
      return (full.length > 0 && match(full)) || (bare.length > 0 && match(bare));
    });
  }
  const lowered = pattern.toLowerCase();
  const rev = normalizeRevision(pattern);
  return models.filter((m) => {
    const full = identityOf(m).toLowerCase();
    const bare = typeof m.id === "string" ? m.id.toLowerCase() : "";
    if (full === lowered || bare === lowered) return true;
    return normalizeRevision(full) === rev || normalizeRevision(bare) === rev;
  });
}

/** Model kinds OMP distinguishes; a model without `kind` is a chat model. */
export function modelKindOf(model: CatalogModel): string {
  if (typeof model.kind === "string" && model.kind.length > 0) return model.kind;
  const provider = typeof model.provider === "string" ? model.provider.toLowerCase() : "";
  if (provider === "web") return "search";
  const id = typeof model.id === "string" ? model.id.toLowerCase() : "";
  // The host did not tag the kind: recognise the unmistakable non-chat ids.
  if (/embedding/.test(id)) return "embedding";
  if (/(^|\/)(gpt-image-|assetgen-|dall-e|imagen-|flux-)/.test(id)) return "image";
  if (/(^|\/)(whisper-|.*-stt\b)/.test(id)) return "stt";
  if (/(^|\/)(tts-|.*-tts\b)/.test(id)) return "tts";
  return "chat";
}

/**
 * Roles that accept non-chat kinds, matching OMP's `model-roles.ts`.
 * Stored in a `Map` so custom role names like `__proto__` or `constructor`
 * never consult `Object.prototype`.
 */
const KIND_ROLES = new Map<string, readonly string[]>([
  ["image", ["image"]],
  ["speech", ["tts"]],
  ["dictation", ["stt"]],
  ["web", ["search"]],
  ["tiny", ["chat", "tiny"]],
  ["memory", ["chat", "tiny"]],
  ["judge", ["chat", "judge", "tiny"]],
]);

/** The model kinds a role accepts (`["chat"]` for every ordinary chat role). */
export function roleAcceptedKinds(role: string): readonly string[] {
  return KIND_ROLES.get(role.trim().replace(/^@/, "")) ?? ["chat"];
}

/** Models a role may use: chat models for chat roles, the role's own kind(s) otherwise. */
export function filterModelsForRole(models: readonly CatalogModel[], role: string): CatalogModel[] {
  const key = role.trim().replace(/^@/, "");
  const accepted = KIND_ROLES.get(key) ?? ["chat"];
  return models.filter((m) => {
    const kind = modelKindOf(m);
    if (accepted.includes(kind)) return true;
    if (key === "web" && kind === "chat" && Boolean(m.webSearch)) return true;
    return false;
  });
}
