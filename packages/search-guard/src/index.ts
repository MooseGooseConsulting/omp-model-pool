import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import {
  afterLimitMessage,
  classifyQuery,
  DEFAULT_BLOCK_MIN_WORDS,
  DEFAULT_MIN_WORDS,
  DEFAULT_RATIO_THRESHOLD,
  noteMessage,
  teachingMessage,
  type ToolProfile,
} from "./classify.js";
import { appendDecision } from "./log.js";

/**
 * search-guard: teaches agents to write semantic queries for paid search tools.
 *
 * Runs on `tool_call`, before the tool executes. A query that is a keyword
 * list (or, on Exa, carries a search operator) is stopped with a message that
 * shows how to write it as a sentence for that tool. A query that is only
 * partly a keyword list runs, and the agent gets a note with its result on how
 * to write the next one, at most once per cooldown. Everything else passes.
 * The check is deterministic: no judge model, no network, no timeout.
 */

const DEFAULT_TOOLS: Readonly<Record<string, ToolProfile>> = {
  mcp__exa_web_search_exa: "exa",
  mcp__exa_web_search_advanced_exa: "exa",
  mcp__firecrawl_search: "web",
  mcp__firecrawl_developer_search: "web",
  mcp__tavily_search: "web",
};

/** An agent is stopped at most this many times in a row; its next call then runs. */
const MAX_CONSECUTIVE_BLOCKS = 2;
/** Blocks within this long of the first one are one batch of parallel calls and count once. */
const BATCH_WINDOW_MS = 3000;
const MAX_TRACKED_AGENTS = 500;
/** Longest query text written to the decision log; the rest is counted, not stored. */
const MAX_LOGGED_QUERY_CHARS = 2000;
/** An agent gets a note about a partly-keyword query at most once in this long. */
const DEFAULT_NOTE_COOLDOWN_MS = 10 * 60 * 1000;

export interface SearchGuardConfig {
  enabled: boolean;
  ratioThreshold: number;
  minWords: number;
  /** A keyword list shorter than this gets a note instead of being stopped. */
  blockMinWords: number;
  /** Whether a query that runs but is partly a keyword list gets a note. */
  notes: boolean;
  /** Shortest time between two notes to the same agent. 0 sends one every time. */
  noteCooldownMs: number;
  tools: Readonly<Record<string, ToolProfile>>;
}

export const DEFAULT_CONFIG: SearchGuardConfig = {
  enabled: true,
  ratioThreshold: DEFAULT_RATIO_THRESHOLD,
  minWords: DEFAULT_MIN_WORDS,
  blockMinWords: DEFAULT_BLOCK_MIN_WORDS,
  notes: true,
  noteCooldownMs: DEFAULT_NOTE_COOLDOWN_MS,
  tools: DEFAULT_TOOLS,
};

interface ExtensionContext {
  agent?: { kind?: string; name?: string; id?: string };
  sessionManager?: { getSessionId?(): string };
}

interface ExtensionAPI {
  pi: { getAgentDir(): string };
  setLabel?(label: string): void;
  on(
    event: "tool_call",
    handler: (
      event: { toolName: string; input: Record<string, unknown> },
      ctx: ExtensionContext,
    ) => Promise<{ block?: boolean; reason?: string; additionalContext?: string } | undefined>,
  ): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseConfig(value: unknown): SearchGuardConfig {
  if (!isRecord(value)) return DEFAULT_CONFIG;
  const { enabled, ratioThreshold, minWords, blockMinWords, notes, noteCooldownMs, tools } = value;
  const merged: Record<string, ToolProfile> = { ...DEFAULT_TOOLS };
  if (isRecord(tools)) {
    for (const [name, profile] of Object.entries(tools)) {
      if (profile === "exa" || profile === "web") merged[name] = profile;
      // `false` takes a default tool out of the guard.
      else if (profile === false) delete merged[name];
    }
  }
  return {
    enabled: typeof enabled === "boolean" ? enabled : DEFAULT_CONFIG.enabled,
    ratioThreshold:
      typeof ratioThreshold === "number" && Number.isFinite(ratioThreshold) && ratioThreshold >= 0 && ratioThreshold <= 1
        ? ratioThreshold
        : DEFAULT_CONFIG.ratioThreshold,
    minWords:
      typeof minWords === "number" && Number.isInteger(minWords) && minWords >= 1 && minWords <= 50
        ? minWords
        : DEFAULT_CONFIG.minWords,
    blockMinWords:
      typeof blockMinWords === "number" && Number.isInteger(blockMinWords) && blockMinWords >= 1 && blockMinWords <= 50
        ? blockMinWords
        : DEFAULT_CONFIG.blockMinWords,
    notes: typeof notes === "boolean" ? notes : DEFAULT_CONFIG.notes,
    noteCooldownMs:
      typeof noteCooldownMs === "number" && Number.isFinite(noteCooldownMs) && noteCooldownMs >= 0
        ? noteCooldownMs
        : DEFAULT_CONFIG.noteCooldownMs,
    tools: merged,
  };
}

function readConfig(agentDir: string): SearchGuardConfig {
  if (process.env.SEARCH_GUARD_DISABLED === "1") return { ...DEFAULT_CONFIG, enabled: false };
  const configPath = path.join(agentDir, "search-guard.json");
  if (!existsSync(configPath)) return DEFAULT_CONFIG;
  try {
    return parseConfig(JSON.parse(readFileSync(configPath, "utf8").replace(/^﻿/, "")));
  } catch {
    return DEFAULT_CONFIG;
  }
}

interface Strikes {
  count: number;
  /** When the current batch of blocks began. Later blocks in the batch do not move it. */
  batchStartAt: number;
  /** Set after the block limit is reached: calls until then run. */
  passUntil?: number;
}

export interface GuardOptions {
  /** Overrides the config file; used by tests. */
  config?: SearchGuardConfig;
  /** Receives every decision; defaults to the decision log file. */
  log?: (entry: Record<string, unknown>) => void;
  now?: () => number;
}

/** The extension entry point OMP loads. It takes no options, whatever a host passes after `pi`. */
export default function searchGuard(pi: ExtensionAPI): void {
  createSearchGuard()(pi);
}

export function createSearchGuard(options: GuardOptions = {}): (pi: ExtensionAPI) => void {
  return pi => register(pi, options);
}

function register(pi: ExtensionAPI, options: GuardOptions): void {
  const agentDir = pi.pi.getAgentDir();
  const log = options.log ?? ((entry: Record<string, unknown>) => void appendDecision(agentDir, entry));
  const now = options.now ?? (() => Date.now());
  const strikes = new Map<string, Strikes>();
  /** When each agent last got a note or a block message. */
  const taught = new Map<string, number>();
  const markTaught = (agentKey: string, at: number): void => {
    taught.delete(agentKey);
    if (taught.size >= MAX_TRACKED_AGENTS) {
      const oldest = taught.keys().next().value;
      if (oldest !== undefined) taught.delete(oldest);
    }
    taught.set(agentKey, at);
  };
  pi.setLabel?.("Search guard");

  pi.on("tool_call", async (event, ctx) => {
    const cfg = options.config ?? readConfig(agentDir);
    if (!cfg.enabled) return;
    const profile = Object.hasOwn(cfg.tools, event.toolName) ? cfg.tools[event.toolName] : undefined;
    if (profile === undefined) return;

    const input = event.input ?? {};
    const query = typeof input.query === "string" ? input.query.trim() : "";
    // Session and agent details are best-effort: a host without them must
    // still get the check.
    let sessionId = "";
    try {
      sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
    } catch {
      sessionId = "";
    }
    let agent = { kind: "", name: "", id: "" };
    try {
      agent = { kind: ctx.agent?.kind ?? "", name: ctx.agent?.name ?? "", id: ctx.agent?.id ?? "" };
    } catch {
      agent = { kind: "", name: "", id: "" };
    }

    const result = classifyQuery(profile, query, {
      ratioThreshold: cfg.ratioThreshold,
      minWords: cfg.minWords,
      blockMinWords: cfg.blockMinWords,
    });
    const base = {
      sessionId,
      agent,
      toolName: event.toolName,
      profile,
      class: result.class,
      ratio: result.ratio,
      words: result.words,
      ...(result.note ? { note: result.note } : {}),
      ...(result.operators.length ? { operators: result.operators } : {}),
      // Only the query text is logged, never other arguments (on the empty
      // path, their names only).
      ...(query
        ? query.length > MAX_LOGGED_QUERY_CHARS
          ? { query: query.slice(0, MAX_LOGGED_QUERY_CHARS), queryChars: query.length }
          : { query }
        : { inputKeys: Object.keys(input) }),
    };
    const agentKey = `${sessionId}\u0000${agent.id}\u0000${agent.name}`;
    const wouldBlock = result.class === "empty" || result.class === "operator" || result.class === "keyword_list";

    if (!wouldBlock) {
      strikes.delete(agentKey);
      if (result.class !== "borderline" || !cfg.notes) {
        log({ ...base, decision: "allow" });
        return;
      }
      // Partly a keyword list: the call runs, and the agent is told how to
      // write the next one. The cooldown keeps a burst of searches, or an agent
      // that was just stopped, from getting the same advice over and over.
      const at = now();
      const last = taught.get(agentKey);
      if (last !== undefined && at - last < cfg.noteCooldownMs) {
        log({ ...base, decision: "allow", noteSkipped: "cooldown" });
        return;
      }
      markTaught(agentKey, at);
      log({ ...base, decision: "allow_with_note" });
      return { additionalContext: noteMessage(event.toolName, profile, query, result) };
    }

    // An empty query can never run usefully, so it is always stopped. It is
    // not a strike and leaves the agent's state alone: a batch that is being
    // let through after the block limit must stay let through.
    if (result.class === "empty") {
      log({ ...base, decision: "block", reason: "empty_query" });
      return { block: true, reason: teachingMessage(event.toolName, profile, query, result) };
    }

    const at = now();
    const state = strikes.get(agentKey);
    const sameBatch = state !== undefined && at - state.batchStartAt <= BATCH_WINDOW_MS;
    if (state !== undefined) {
      const passing = state.passUntil !== undefined && at <= state.passUntil;
      if (passing || (!sameBatch && state.count >= MAX_CONSECUTIVE_BLOCKS)) {
        // The whole parallel batch passes, not only its first call. The first
        // call carries a note saying why it ran and what to do next time. This
        // note is not held back by the cooldown: it says something the two stop
        // messages did not (that the query ran although it was still wrong), and
        // without it the agent learns only that a third try gets through.
        if (!passing) strikes.set(agentKey, { count: 0, batchStartAt: 0, passUntil: at + BATCH_WINDOW_MS });
        log({ ...base, decision: "allow_after_teach" });
        if (passing || !cfg.notes) return;
        markTaught(agentKey, at);
        return { additionalContext: afterLimitMessage(event.toolName, profile, result) };
      }
    }
    // The window is anchored to the batch's first block. Refreshing it on every
    // block would let quick sequential retries stay in one batch forever and
    // never reach the limit.
    const next = state !== undefined && sameBatch
      ? { count: state.count, batchStartAt: state.batchStartAt }
      : { count: (state?.count ?? 0) + 1, batchStartAt: at };
    strikes.delete(agentKey);
    if (strikes.size >= MAX_TRACKED_AGENTS) {
      const oldest = strikes.keys().next().value;
      if (oldest !== undefined) strikes.delete(oldest);
    }
    strikes.set(agentKey, next);
    // A block message teaches the same thing as a note, so it starts the cooldown too.
    markTaught(agentKey, at);
    log({ ...base, decision: "block", reason: result.class });
    return { block: true, reason: teachingMessage(event.toolName, profile, query, result) };
  });
}
