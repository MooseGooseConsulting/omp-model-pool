import { createHash } from "node:crypto";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCandidateSource, type Candidate } from "./candidates.js";
import { buildConfigNotice, createConfigReader, isExcluded, splitCandidates, type ConfigNotice } from "./config.js";
import { buildDigest } from "./digest.js";
import { record, type CustomMessage, type ExtensionAPI, type ExtensionContext, type JudgeRequest } from "./host.js";
import { askJudge, buildRequest, clipPrompt, createFailureTracker, formatScore, hintMessage, invokedSkill, leadModelOutcome, pick, type SpanAttributes } from "./judge.js";
import { createLog } from "./log.js";
import { prefilterCandidates } from "./prefilter.js";
import { externalSkillPath, lostSkills, scanTranscript, skillBody, skillFiles } from "./transcript.js";

function promptFields(prompt: string) {
  return { promptChars: prompt.length, promptHash: createHash("sha256").update(prompt).digest("hex").slice(0, 12) };
}

function isAdvisor({ id, name }: ExtensionContext["agent"]): boolean {
  return id === "advisor" || name === "advisor";
}

const deadlineExceeded = Symbol("skill-hints deadline exceeded");
/** Judgments in a row that must produce nothing before the user is told. */
const FAILURE_STREAK_LIMIT = 5;
const MAX_TRACKED_SESSIONS = 200;
type HintPromise = Promise<{ message: CustomMessage } | undefined>;

export default function (pi: ExtensionAPI): void {
  const agentDir = pi.pi.getAgentDir();
  const config = createConfigReader(agentDir);
  const candidates = createCandidateSource(pi, () => config.read().externalSkills);
  const writeLog = createLog(agentDir);
  let memo: { sessionId: string; key: string; promise: HintPromise } | undefined;
  const failures = createFailureTracker(FAILURE_STREAK_LIMIT);
  const substitutionLogged = new Set<string>();

  function log(ctx: ExtensionContext, sessionId: string, event: string, fields: Record<string, unknown>) {
    const { kind, name, id, parentId } = ctx.agent;
    writeLog(sessionId, event, { ...fields, agent: { kind, name, id, ...(parentId === undefined ? {} : { parentId }) } });
  }

  /**
   * Hints that keep failing produce nothing and no other sign, so say so once
   * per streak. The streak is shared by every agent in the process on purpose:
   * they use one judge chain, and one working judgment shows it is alive.
   */
  function noteFailure(ctx: ExtensionContext, sessionId: string, last: string, stage: "before-judge" | "judge") {
    if (failures.failure()) log(ctx, sessionId, "judge-degraded", { consecutive: FAILURE_STREAK_LIMIT, last, stage });
    // A subagent may have nowhere to show a warning; it then stays due for the next agent that has.
    if (!failures.warningDue() || typeof ctx.ui?.notify !== "function") return;
    const advice = stage === "judge"
      ? "Check the judge model and the skill-hints config."
      : "The latest failure came before the judge was asked; check the skill catalog and hints.log.";
    try {
      ctx.ui.notify(`Skill hints: the last ${FAILURE_STREAK_LIMIT} attempts produced nothing (latest: ${last}), so no skills are being suggested. ${advice}`, "warning");
      failures.warned();
    } catch { /* A notice must not break the prompt. */ }
  }

  pi.setLabel("Skill hints");
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const sessionId = ctx.sessionManager.getSessionId();
    let notice: ConfigNotice | undefined;
    try {
      const settings = config.read();
      const { excluded, unmatched } = settings.exclude.length
        ? splitCandidates(await candidates.list(ctx.cwd), settings)
        : { excluded: [], unmatched: [] };
      notice = buildConfigNotice(config.path, settings, excluded, unmatched);
      if (settings.error !== undefined) log(ctx, sessionId, "config-error", { reason: settings.error });
      else log(ctx, sessionId, "config", { exclude: settings.exclude, matched: excluded.sort(), unmatched });
    } catch (error) {
      log(ctx, sessionId, "config-error", { reason: error instanceof Error ? error.message : String(error) });
    }
    try {
      if (notice && typeof ctx.ui?.notify === "function") ctx.ui.notify(notice.text, notice.level);
    } catch { /* A startup notice must not break the session. */ }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const start = performance.now();
    const configuredTimeout = Number(process.env.SKILL_HINTS_TIMEOUT_MS);
    const deadline = start + (Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 2000);
    if (event.reason !== "prompt" || isAdvisor(ctx.agent)) return;
    const prompt = event.prompt.trim();
    const sessionId = ctx.sessionManager.getSessionId();
    const promptInfo = promptFields(prompt);
    if (ctx.agent.kind !== "main" && !config.read().subagents) {
      log(ctx, sessionId, "skip", { reason: "subagent", ...promptInfo });
      return;
    }
    const name = invokedSkill(prompt);
    if (name !== undefined) {
      log(ctx, sessionId, "skip", { reason: "skill-invocation", name, ...promptInfo });
      return;
    }
    // Skip short acknowledgements ("ok", "thanks"); a short prompt in a script written without spaces is a real request.
    if (/^[\x21-\x7e]{1,16}$/.test(prompt)) {
      log(ctx, sessionId, "skip", { reason: "short", ...promptInfo });
      return;
    }
    const folders: Record<string, number> = Object.create(null);
    const inContext: string[] = [];
    const fields = { ...promptInfo, contextChars: 0, candidates: 0, prefilterCandidates: 0, prefilterKept: 0, prefilterDropped: [] as string[], excluded: 0, folders, inContext };
    const timer = new AbortController();
    let ownPromise: HintPromise | undefined;
    // Where a failure happened: listing and shortlisting skills, or asking the judge.
    let stage: "before-judge" | "judge" = "before-judge";
    function timeLeft() {
      const ms = deadline - performance.now();
      if (ms <= 0) throw deadlineExceeded;
      return ms;
    }
    async function select() {
      const settings = config.read();
      const { kept: catalog, excluded } = splitCandidates(await candidates.list(ctx.cwd), settings);
      fields.excluded = excluded.length;
      timeLeft();
      const branch = ctx.sessionManager.getBranch();
      const { touches, contextStart } = scanTranscript(branch, catalog, ctx.cwd);
      const visible = new Set<string>();
      for (const touch of touches) {
        if (touch.index >= contextStart) visible.add(touch.name);
      }
      const remaining: Candidate[] = [];
      for (const skill of catalog.values()) {
        if (visible.has(skill.name)) inContext.push(skill.name);
        else remaining.push(skill);
      }
      fields.prefilterCandidates = remaining.length;
      timeLeft();
      if (!remaining.length) {
        log(ctx, sessionId, "skip", { reason: "no-candidates", ...promptInfo });
        return;
      }
      const digest = settings.context ? buildDigest(branch, contextStart, prompt) : undefined;
      fields.contextChars = digest?.length ?? 0;
      // Shortlist on the text the judge will see: a skill matched only in the
      // omitted middle of a long prompt would take a slot the judge cannot fill.
      const judged = clipPrompt(prompt);
      const query = digest ? `${judged}\n${digest}` : judged;
      const shortlist = settings.prefilterLimit > 0
        ? prefilterCandidates(query, remaining, settings.prefilterLimit).kept
        : remaining;
      const keptRefs = new Set(shortlist.map(skill => skill.ref));
      fields.prefilterDropped = remaining.filter(skill => !keptRefs.has(skill.ref)).map(skill => skill.name);
      fields.prefilterKept = shortlist.length;
      fields.candidates = shortlist.length;
      timeLeft();
      if (!shortlist.length) {
        log(ctx, sessionId, "skip", { reason: "no-prefilter-candidates", ...fields });
        return;
      }
      const request = buildRequest(prompt, shortlist, digest);
      const threshold = ctx.agent.kind === "main" ? settings.threshold : settings.subagentThreshold;
      const key = createHash("sha256").update(JSON.stringify([
        request.state,
        shortlist.map(skill => skill.ref),
        threshold,
        settings.judgeLeadModel ?? null,
        settings.strictLeadModel,
        settings.showScores,
        settings.prefilterLimit,
      ])).digest("hex");
      if (memo?.sessionId === sessionId && memo.key === key) {
        stage = "judge";
        const hint = await memo.promise;
        timeLeft();
        return hint;
      }
      ownPromise = judgeHint(shortlist, request, threshold, settings.judgeLeadModel, settings.strictLeadModel, settings.showScores).catch(error => {
        evictOwnAttempt();
        throw error;
      });
      memo = { sessionId, key, promise: ownPromise };
      return ownPromise;
    }
    function evictOwnAttempt() {
      if (ownPromise && memo?.promise === ownPromise) memo = undefined;
    }
    async function judgeHint(shortlist: readonly Candidate[], request: JudgeRequest, threshold: number, judgeLeadModel: string | undefined, strictLeadModel: boolean, showScores: boolean) {
      for (const skill of shortlist) {
        const root = path.dirname(path.dirname(skill.filePath));
        folders[root] = (folders[root] ?? 0) + 1;
      }
      const timeoutMs = Math.floor(timeLeft());
      if (timeoutMs < 1) throw deadlineExceeded;
      // Left unresolved on failure; the span hook stops waiting on its own.
      let reportOutcome!: (attributes: SpanAttributes) => void;
      const outcome = new Promise<SpanAttributes>(resolve => {
        reportOutcome = resolve;
      });
      stage = "judge";
      const result = await askJudge(pi, ctx, request, timeoutMs, outcome, judgeLeadModel);
      timeLeft();
      const servedModel = `${result.provider}/${result.model}`;
      const lead = leadModelOutcome(result, judgeLeadModel, strictLeadModel);
      if (lead === "rejected" && judgeLeadModel) {
        reportOutcome({
          "skill_hints.threshold": threshold,
          "skill_hints.candidates": shortlist.length,
          "skill_hints.prefilterCandidates": fields.prefilterCandidates,
          "skill_hints.prefilterKept": fields.prefilterKept,
          "skill_hints.prefilterDropped": fields.prefilterDropped,
          "skill_hints.hinted": [],
          "skill_hints.scores": [],
          "skill_hints.judgeLeadModel": judgeLeadModel,
          "skill_hints.servedModel": servedModel,
          "skill_hints.modelMismatch": "true",
        });
        log(ctx, sessionId, "skip", {
          ...fields,
          reason: "judge-model-mismatch",
          judgeLeadModel,
          servedModel,
          provider: result.provider,
          model: result.model,
          ms: Math.round(performance.now() - start),
        });
        // A discarded fallback answer must not stay memoized: with an
        // unchanged request, a retry would reuse this skip forever instead
        // of re-judging once the pinned model recovers.
        evictOwnAttempt();
        noteFailure(ctx, sessionId, "judge-model-mismatch", "judge");
        return undefined;
      }
      // Another model answered for the configured one. Its answer is used; the
      // swap is recorded once per session so a dead lead model is visible.
      if (lead === "substituted" && !substitutionLogged.has(sessionId)) {
        if (substitutionLogged.size >= MAX_TRACKED_SESSIONS) substitutionLogged.clear();
        substitutionLogged.add(sessionId);
        log(ctx, sessionId, "lead-model-substituted", { judgeLeadModel, servedModel });
      }
      failures.success();
      const { ranked, picked } = pick(result.answers, shortlist, threshold);
      reportOutcome({
        "skill_hints.threshold": threshold,
        "skill_hints.candidates": shortlist.length,
        "skill_hints.prefilterCandidates": fields.prefilterCandidates,
        "skill_hints.prefilterKept": fields.prefilterKept,
        "skill_hints.prefilterDropped": fields.prefilterDropped,
        ...(judgeLeadModel === undefined ? {} : { "skill_hints.judgeLeadModel": judgeLeadModel }),
        ...(lead === "substituted" ? { "skill_hints.servedModel": servedModel, "skill_hints.leadSubstituted": "true" } : {}),
        "skill_hints.hinted": picked.map(({ skill }) => skill.name),
        "skill_hints.scores": ranked.slice(0, 5).map(({ skill, p }) => `${skill.name}=${formatScore(p)}`),
      });
      const hint = hintMessage(picked, showScores);
      timeLeft();
      log(ctx, sessionId, "judge", {
        ...fields,
        model: servedModel,
        ...(judgeLeadModel === undefined ? {} : { judgeLeadModel }),
        ...(lead === "substituted" ? { substituted: true } : {}),
        ms: Math.round(performance.now() - start),
        top: ranked.slice(0, 5).map(({ skill, p }) => [skill.name, p]),
        hinted: picked.map(({ skill }) => skill.name),
      });
      return hint;
    }
    try {
      const timeout = delay(Math.ceil(timeLeft()), undefined, { signal: timer.signal }).then(() => {
        throw deadlineExceeded;
      });
      return await Promise.race([timeout, select()]);
    } catch (error) {
      evictOwnAttempt();
      // Provider errors may echo request text, so the message is logged only when debugging is asked for.
      const timedOut = error === deadlineExceeded || performance.now() >= deadline || record(error)?.name === "TimeoutError";
      const name = record(error)?.name;
      const label = timedOut ? "timeout" : typeof name === "string" ? name : "unknown";
      noteFailure(ctx, sessionId, label, stage);
      log(ctx, sessionId, "judge-failed", {
        ...fields,
        error: label,
        stage,
        ...(process.env.SKILL_HINTS_DEBUG && error instanceof Error ? { detail: error.message.slice(0, 300) } : {}),
        ms: Math.round(performance.now() - start),
      });
    } finally {
      timer.abort();
    }
  });

  pi.on("session_compact", async (event, ctx) => {
    const catalog = await candidates.list(ctx.cwd);
    const scan = scanTranscript(ctx.sessionManager.getBranch(), catalog, ctx.cwd);
    const entry = event.compactionEntry;
    const { gone, stillInContext, unreadHints: unreadAll } = lostSkills(scan, entry.firstKeptEntryId, entry.id);
    // A skill excluded after it was suggested must not be suggested again; one already read still gets its reminder.
    const settings = config.read();
    // With subagent hints off, a subagent is not reminded of suggestions either; skills it read still are.
    const suggestable = ctx.agent.kind === "main" || settings.subagents;
    const unreadHints = suggestable ? unreadAll.filter(name => !isExcluded(settings, name)) : [];
    if (!gone.length && !unreadHints.length) return;
    function describe(name: string, state: "read" | "suggested") {
      return { name, ref: catalog.get(name)?.ref ?? scan.refs.get(name) ?? `skill://${name}`, state };
    }
    const read = gone.map(name => describe(name, "read"));
    const suggested = unreadHints.map(name => describe(name, "suggested"));
    // A skill missing from this scan cannot be redirected, so it keeps the path it was suggested with.
    const references = (skills: typeof read) => skills.map(({ name, ref }) => `${name} (read ${catalog.has(name) ? `skill://${name}` : ref})`).join(", ");
    const content = [];
    if (read.length) {
      content.push(`Skill hints: compaction dropped the instructions of skills read earlier: ${references(read)}. Re-read one if the work still depends on it.`);
    }
    if (suggested.length) {
      const intro = read.length ? "Suggested earlier" : "Skill hints: suggested earlier";
      content.push(`${intro}, still unread: ${references(suggested)}.`);
    }
    // Mid-run, "nextTurn" would hold the note until the next user prompt.
    // Idle, "aside" would start a turn nobody asked for.
    const deliverAs = ctx.isIdle() ? "nextTurn" : "aside";
    log(ctx, ctx.sessionManager.getSessionId(), "compaction", { gone, stillInContext, unreadHints, deliverAs });
    pi.sendMessage({
      customType: "skill-compaction-note",
      display: true,
      attribution: "agent",
      content: content.join(" "),
      details: { skills: [...read, ...suggested] },
    }, { deliverAs });
  });

  pi.on("tool_call", async (event, ctx) => {
    try {
      if (event.toolName !== "read") return;
      const ref = event.input.path;
      if (typeof ref !== "string" || !ref.includes("skill://")) return;
      const catalog = await candidates.list(ctx.cwd);
      let redirected = false;
      // `read` takes several paths joined by ";".
      const parts = ref.split(";").map(part => {
        const resolved = externalSkillPath(part.trim(), catalog);
        if (resolved === undefined) return part;
        redirected = true;
        return resolved;
      });
      if (redirected) return { input: { ...event.input, path: parts.join(";") } };
    } catch {
      return;
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    if (isAdvisor(ctx.agent) || event.toolName !== "read" || event.isError === true) return;
    const ref = record(event.input)?.path;
    if (typeof ref !== "string" || (!ref.startsWith("skill://") && !ref.toLowerCase().includes("skill.md"))) return;
    const name = skillBody(ref, skillFiles(await candidates.list(ctx.cwd), ctx.cwd), ctx.cwd);
    if (name) log(ctx, ctx.sessionManager.getSessionId(), "load", { name, ref });
  });
}
