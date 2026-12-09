import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import * as path from "node:path";

/**
 * search-guard — Pre-execution judge gate for paid Exa & Firecrawl search calls.
 *
 * Runs on `tool_call` BEFORE the MCP tool executes so bad calls are blocked
 * before any API credits are spent:
 *   1. Deterministic fast checks (empty query, Google-dork operators like site:).
 *   2. Native OMP `noul` judge (same engine as `omp-skill-hints`) checking for:
 *      - keyword_soup: telegraphic keyword bags instead of natural-language semantic queries
 *      - routine_lookup: simple factual/download/API-field lookups better suited to free `web_search` (SearXNG)
 */

const GUARDED_SEARCH_TOOLS = new Set([
  "mcp__exa_web_search_exa",
  "mcp__exa_web_search_advanced_exa",
  "mcp__firecrawl_search",
  "mcp__firecrawl_developer_search",
  "mcp__tavily_search",
]);

const SEARCH_OPERATOR_RE = /\b(?:site|inurl|intitle|filetype|ext):\S+/i;

interface SearchGuardConfig {
  enabled: boolean;
  keywordSoupThreshold: number;
  routineLookupThreshold: number;
  timeoutMs: number;
}

const DEFAULT_CONFIG: SearchGuardConfig = {
  enabled: true,
  keywordSoupThreshold: 0.70,
  routineLookupThreshold: 0.75,
  timeoutMs: 4000,
};

interface Question {
  type: "noul";
  instructions: string;
  criteria: { true: string; false: string };
}

interface JudgeRequest {
  state: Record<string, unknown>;
  questions: Record<string, Question>;
}

interface JudgeResult {
  provider: string;
  model: string;
  answers: Record<string, { type: "noul"; noul: number } | undefined>;
}

interface JudgmentModule {
  journalJudgmentUsage(manager: unknown): ((usage: unknown) => void) | undefined;
  resolveJudge(deps: {
    settings: unknown;
    registry: unknown;
    sessionModel: unknown;
    sessionId: string;
    purpose: string;
    onUsage: ReturnType<JudgmentModule["journalJudgmentUsage"]>;
  }): {
    withCandidate(
      run: (
        candidate: { judge(request: JudgeRequest, options: { signal: AbortSignal }): Promise<JudgeResult> },
        kind: string,
      ) => Promise<JudgeResult>,
      options: { signal: AbortSignal },
    ): Promise<JudgeResult>;
  };
}

interface ExtensionContext {
  agent: { kind: string; name: string; id: string; parentId?: string };
  cwd: string;
  sessionManager: { getSessionId(): string };
  modelRegistry: unknown;
  model?: unknown;
}

interface ExtensionAPI {
  pi: {
    settings: unknown;
    getAgentDir(): string;
  };
  setLabel?(label: string): void;
  on(
    event: "tool_call",
    handler: (
      event: { toolName: string; input: Record<string, unknown> },
      ctx: ExtensionContext,
    ) => Promise<{ block?: boolean; reason?: string } | undefined>,
  ): void;
}

let judgmentModule: Promise<JudgmentModule> | undefined;

const MAX_TIMEOUT_MS = 30_000;

function thresholdOrDefault(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
}

function readConfig(agentDir: string): SearchGuardConfig {
  if (process.env.SEARCH_GUARD_DISABLED === "1") {
    return { ...DEFAULT_CONFIG, enabled: false };
  }
  const configPath = path.join(agentDir, "search-guard.json");
  if (!existsSync(configPath)) return DEFAULT_CONFIG;
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Partial<SearchGuardConfig>;
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_CONFIG.enabled,
      keywordSoupThreshold: thresholdOrDefault(parsed.keywordSoupThreshold, DEFAULT_CONFIG.keywordSoupThreshold),
      routineLookupThreshold: thresholdOrDefault(parsed.routineLookupThreshold, DEFAULT_CONFIG.routineLookupThreshold),
      timeoutMs:
        typeof parsed.timeoutMs === "number" && Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs > 0
          ? Math.min(parsed.timeoutMs, MAX_TIMEOUT_MS)
          : DEFAULT_CONFIG.timeoutMs,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

const LOG_MAX_BYTES = 5 * 1024 * 1024;
/** Log directories already created this process, mapped to bytes written (seeded from disk). */
const ensuredLogDirs = new Map<string, number>();
/**
 * Per-directory append chains: concurrent fire-and-forget appends must not
 * race on the tracked byte count or rotation, so each append runs only after
 * the previous one for the same directory settles. The chain is bounded: past
 * LOG_MAX_PENDING queued appends for a directory, new entries are dropped
 * (logging is best-effort) so a stalled filesystem write cannot retain an
 * unbounded number of pending line closures for the process lifetime.
 */
const logChains = new Map<string, Promise<void>>();
const logPending = new Map<string, number>();
const LOG_MAX_PENDING = 16;

function appendLog(agentDir: string, entry: Record<string, unknown>): void {
  const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
  const logDir = path.join(agentDir, "search-guard");
  const logFile = path.join(logDir, "decisions.jsonl");
  const pending = logPending.get(logDir) ?? 0;
  if (pending >= LOG_MAX_PENDING) return;
  logPending.set(logDir, pending + 1);
  const previous = logChains.get(logDir) ?? Promise.resolve();
  const current = previous.then(async () => {
    try {
      if (!ensuredLogDirs.has(logDir)) {
        await mkdir(logDir, { recursive: true });
        let size = 0;
        try {
          size = (await stat(logFile)).size;
        } catch {
          size = 0;
        }
        ensuredLogDirs.set(logDir, size);
      }
      let written = ensuredLogDirs.get(logDir) ?? 0;
      if (written >= LOG_MAX_BYTES) {
        await rename(logFile, `${logFile}.1`).catch(() => undefined);
        written = 0;
      }
      await appendFile(logFile, line, "utf8");
      ensuredLogDirs.set(logDir, written + Buffer.byteLength(line, "utf8"));
    } catch {
      // Logging failures must never break tool execution.
    } finally {
      const remaining = (logPending.get(logDir) ?? 1) - 1;
      if (remaining > 0) logPending.set(logDir, remaining);
      else logPending.delete(logDir);
    }
  });
  logChains.set(logDir, current);
  void current.then(() => {
    if (logChains.get(logDir) === current) logChains.delete(logDir);
  });
}

export function buildJudgeRequest(toolName: string, input: Record<string, unknown>): JudgeRequest {
  const query = typeof input.query === "string" ? input.query.trim() : "";
  const objective = typeof input.objective === "string" ? input.objective.trim() : undefined;
  // Only the tool name, query, and objective go to the judge: arbitrary
  // structured arguments are neither needed by the questions below nor safe
  // to forward (they may carry values meant only for the search provider).

  return {
    state: {
      toolName,
      query,
      ...(objective ? { objective } : {}),
    },
    questions: {
      keyword_soup: {
        type: "noul",
        instructions:
          "Inspect `query` in this paid semantic/advanced web search call (`toolName`). Is `query` written as telegraphic keyword soup, a bag of ungrammatical keywords/flags/identifiers, or Google-style search operators rather than a coherent natural-language semantic description?",
        criteria: {
          true: "`query` strings together keywords, product names, class/API identifiers, CLI flags, or search operators (e.g. 'vmagent windows amd64 vmutils download VictoriaMetrics', 'WMI BatteryFullChargedCapacity BatteryCycleCount root WMI', 'RunPod spot pods deprecated bid interruption', or 'site:example.com ...') instead of writing a natural-language sentence or descriptive phrase.",
          false: "`query` is a coherent natural-language question or semantic description of the page/analysis sought (or uses proper structured parameters alongside a clean natural-language query).",
        },
      },
      routine_lookup: {
        type: "noul",
        instructions:
          "Inspect `toolName`, `query`, and `objective`. Is this paid Exa/Firecrawl call just a routine factual check, download/install lookup, single API field/CLI flag check, or simple yes/no existence query that free standard `web_search` (SearXNG) would answer just as well?",
        criteria: {
          true: "The call looks up a straightforward fact, download URL, release version, single CLI flag, single API schema field, or basic docs check that does not require neural/semantic discovery or deep multi-source research.",
          false: "The call genuinely benefits from semantic retrieval, practitioner experience reports, nuanced architectural comparisons, or structured domain-filtered research.",
        },
      },
    },
  };
}

function fmt(p: number | undefined): string {
  return p === undefined ? "n/a" : p.toFixed(2);
}

export default function searchGuard(pi: ExtensionAPI): void {
  const agentDir = pi.pi.getAgentDir();
  pi.setLabel?.("Search guard");

  pi.on("tool_call", async (event, ctx) => {
    if (!GUARDED_SEARCH_TOOLS.has(event.toolName)) return;

    const cfg = readConfig(agentDir);
    if (!cfg.enabled) return;

    const input = event.input ?? {};
    const query = typeof input.query === "string" ? input.query.trim() : "";
    // Capture session/agent metadata best-effort: a host without them must not
    // reject the handler before the deterministic checks (or the fail-open
    // judge path below) get to run.
    let sessionId = "";
    try {
      sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
    } catch {
      sessionId = "";
    }
    let agentMeta = { kind: "", name: "", id: "" };
    try {
      agentMeta = { kind: ctx.agent?.kind ?? "", name: ctx.agent?.name ?? "", id: ctx.agent?.id ?? "" };
    } catch {
      agentMeta = { kind: "", name: "", id: "" };
    }

    // 1. Deterministic fast checks — 0ms, $0, catches empty/malformed calls and Google-dork operators.
    if (!query) {
      appendLog(agentDir, { sessionId, agent: agentMeta, toolName: event.toolName, decision: "block", reason: "empty_query", inputKeys: Object.keys(input) });
      return {
        block: true,
        reason:
          `Blocked ${event.toolName}: missing or empty \`query\` parameter. Read the tool schema and provide a valid natural-language \`query\`, or use free \`web_search\` (SearXNG) for simple lookups.`,
      };
    }

    const opMatch = SEARCH_OPERATOR_RE.exec(query);
    if (opMatch) {
      appendLog(agentDir, { sessionId, agent: agentMeta, toolName: event.toolName, decision: "block", reason: "search_operator", operator: opMatch[0], query });
      return {
        block: true,
        reason:
          `Blocked ${event.toolName}: \`query\` contains search operator \`${opMatch[0].trim()}\`. Exa/Firecrawl are paid semantic search tools — do NOT stuff Google operators into \`query\`. Either switch to free \`web_search\` (SearXNG), or remove the operator, write a natural-language semantic \`query\`, and use structured schema parameters (e.g. \`includeDomains\`).`,
      };
    }

    // 2. Pre-execution native judge check — catches subtle keyword soup & routine lookups before credits are spent.
    const startedAt = performance.now();
    const signal = AbortSignal.timeout(cfg.timeoutMs);
    try {
      judgmentModule ??= (import("@oh-my-pi/pi-coding-agent/judgment") as Promise<JudgmentModule>).catch(
        (error: unknown) => {
          judgmentModule = undefined;
          throw error;
        },
      );
      const { resolveJudge, journalJudgmentUsage } = await judgmentModule;

      const judge = resolveJudge({
        settings: pi.pi.settings,
        registry: ctx.modelRegistry,
        sessionModel: ctx.model,
        sessionId,
        purpose: "search-guard",
        onUsage: journalJudgmentUsage(ctx.sessionManager),
      });

      const request = buildJudgeRequest(event.toolName, input);
      const result = await judge.withCandidate(
        (candidate, kind) => {
          // Never fall back to an expensive chat model for a pre-flight check.
          if (kind !== "native") throw new Error("search-guard: no native judge backend available");
          return candidate.judge(request, { signal });
        },
        { signal },
      );

      const ks = result.answers.keyword_soup?.noul;
      const rl = result.answers.routine_lookup?.noul;
      const elapsedMs = Math.round(performance.now() - startedAt);
      const hitKeywordSoup = ks !== undefined && ks >= cfg.keywordSoupThreshold;
      const hitRoutineLookup = rl !== undefined && rl >= cfg.routineLookupThreshold;

      if (hitKeywordSoup || hitRoutineLookup) {
        const flags: string[] = [];
        if (hitKeywordSoup) flags.push(`keyword-soup query (score ${fmt(ks)})`);
        if (hitRoutineLookup) flags.push(`routine lookup better suited to free web_search (score ${fmt(rl)})`);

        appendLog(agentDir, {
          sessionId,
          agent: agentMeta,
          toolName: event.toolName,
          decision: "block",
          provider: result.provider,
          model: result.model,
          keywordSoup: ks,
          routineLookup: rl,
          elapsedMs,
          query,
        });

        return {
          block: true,
          reason:
            `Blocked paid ${event.toolName} call before execution (${flags.join("; ")}). ` +
            `Exa and Firecrawl are pay-per-use semantic search tools. ` +
            `Do ONE of the following:\n` +
            `1. For routine factual lookups, download links, error strings, or keyword searches, use free built-in \`web_search\` (SearXNG) instead.\n` +
            `2. If this genuinely needs semantic search, rewrite \`query\` as a coherent natural-language description of the content you want and use the tool's structured schema filters (e.g. \`includeDomains\`, \`category\`) instead of stuffing keywords into \`query\`.`,
        };
      }

      appendLog(agentDir, {
        sessionId,
        agent: agentMeta,
        toolName: event.toolName,
        decision: "allow",
        provider: result.provider,
        model: result.model,
        keywordSoup: ks,
        routineLookup: rl,
        elapsedMs,
        query,
      });
      return;
    } catch (error) {
      // Fail-open on judge timeout/unavailability so we never wedge a session.
      appendLog(agentDir, {
        sessionId,
        agent: agentMeta,
        toolName: event.toolName,
        decision: "allow_fail_open",
        elapsedMs: Math.round(performance.now() - startedAt),
        error: error instanceof Error ? error.message : String(error),
        query,
      });
      return;
    }
  });
}
