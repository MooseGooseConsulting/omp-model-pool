import { createHash, randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCandidateSource, type Candidate } from "./candidates.js";
import { buildConfigNotice, buildLeadModelNotice, buildThresholdNotice, createConfigReader, isExcluded, splitCandidates, type ConfigNotice } from "./config.js";
import { buildDigest } from "./digest.js";
import { record, type CustomMessage, type ExtensionAPI, type ExtensionContext, type JudgeRequest, type JudgmentModule, type SpanContext } from "./host.js";
import { askJudge, buildRequest, clipPrompt, createFailureTracker, formatScore, hintMessage, invokedSkill, leadModelOutcome, skillsNamedInPrompt, pick, type SpanAttributes } from "./judge.js";
import { createJudgeRoleReader } from "./judge-role.js";
import { buildLangfuseAttributes, loadOtelEnv, postLangfuseScore, resolveLangfuseTarget, shouldCapturePayload, type LangfuseTarget } from "./langfuse.js";
import { createLog } from "./log.js";
import { prefilterCandidates } from "./prefilter.js";
import { renderSkillHint } from "./render.js";
import { externalSkillPath, lostSkills, scanTranscript, skillBody, skillFiles } from "./transcript.js";

function promptFields(prompt: string) {
  return { promptChars: prompt.length, promptHash: createHash("sha256").update(prompt).digest("hex").slice(0, 12) };
}

function isAdvisor({ id, name }: ExtensionContext["agent"]): boolean {
  return id === "advisor" || name === "advisor";
}

interface PendingTurn {
  judgeId: string;
  spanContext?: SpanContext | undefined;
  hinted: string[];
  scores: Map<string, number>;
  prefilterDropped: Set<string>;
  /** Skills that were already in context or named in the prompt, so reading one is not a missed hint. */
  inContext: Set<string>;
  loaded: Set<string>;
  /** Hinted skills that already have their one final `hint_followed` score, read or unread. */
  scored: Set<string>;
}

export interface ExtensionDeps {
  loadJudgment?: () => Promise<JudgmentModule>;
  fetchImpl?: typeof fetch;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
}

const deadlineExceeded = Symbol("skill-hints deadline exceeded");
/** Judgments in a row that must produce nothing before the user is told. */
const FAILURE_STREAK_LIMIT = 5;
const MAX_TRACKED_SESSIONS = 200;
type HintPromise = Promise<{ message: CustomMessage } | undefined>;

export function registerSkillHints(pi: ExtensionAPI, deps: ExtensionDeps = {}): void {
  const agentDir = pi.pi.getAgentDir();
  const host = os.hostname();
  const config = createConfigReader(agentDir);
  const judgeRole = createJudgeRoleReader(agentDir);
  const candidates = createCandidateSource(pi, () => config.read().externalSkills);
  const writeLog = createLog(agentDir);
  const otelEnv = () => loadOtelEnv(agentDir, deps.env, deps.homeDir);
  let memo: { sessionId: string; key: string; prompt: string; promise: HintPromise; turn?: PendingTurn } | undefined;
  const failures = createFailureTracker(FAILURE_STREAK_LIMIT);
  const substitutionLogged = new Set<string>();
  const pendingBySession = new Map<string, PendingTurn>();
  // The last prompt judged in each session. The single-slot memo can be taken over by another session or a
  // subagent between two attempts, so a retry is recognised per session.
  const lastPromptBySession = new Map<string, string>();
  let thresholdNoticeShown = false;
  let leadNoticeShown = false;

  function log(ctx: ExtensionContext, sessionId: string, event: string, fields: Record<string, unknown>) {
    const { kind, name, id, parentId } = ctx.agent;
    writeLog(sessionId, event, { host, ...fields, agent: { kind, name, id, ...(parentId === undefined ? {} : { parentId }) } });
  }

  // Langfuse replaces a score only when its id, name and day all match, so a hint is scored once and never again,
  // however many times the turn is flushed or restored from the memo.
  const followedScoreId = (spanId: string, skillName: string) => `skill-hints:hint_followed:${spanId}:${skillName}`;

  function scoreHint(turn: PendingTurn, skillName: string, value: 0 | 1, target: LangfuseTarget): Promise<boolean> | undefined {
    if (!turn.spanContext || turn.scored.has(skillName)) return undefined;
    turn.scored.add(skillName);
    return postLangfuseScore({
      id: followedScoreId(turn.spanContext.spanId, skillName),
      traceId: turn.spanContext.traceId,
      observationId: turn.spanContext.spanId,
      name: "hint_followed",
      value,
      comment: `${value ? "loaded" : "unread"}:${skillName}`,
    }, target, deps.fetchImpl);
  }

  async function flushUnfollowedHints(sessionId: string, langfuseEnabled: boolean, awaitPosts = false) {
    const previous = pendingBySession.get(sessionId);
    if (!previous) return;
    pendingBySession.delete(sessionId);
    if (!langfuseEnabled || !previous.spanContext || !previous.hinted.length) return;
    const target = resolveLangfuseTarget(otelEnv());
    if (!target) return;
    const posts: Promise<boolean>[] = [];
    for (const skillName of previous.hinted) {
      if (previous.loaded.has(skillName)) continue;
      const post = scoreHint(previous, skillName, 0, target);
      if (post) posts.push(post);
    }
    if (awaitPosts && posts.length) await Promise.allSettled(posts);
  }

  function noteFailure(ctx: ExtensionContext, sessionId: string, last: string, stage: "before-judge" | "judge") {
    if (failures.failure()) log(ctx, sessionId, "judge-degraded", { consecutive: FAILURE_STREAK_LIMIT, last, stage });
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
  pi.registerMessageRenderer?.("skill-hint", renderSkillHint);

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const sessionId = ctx.sessionManager.getSessionId();
    const notices: ConfigNotice[] = [];
    try {
      const settings = config.read();
      const { excluded, unmatched } = settings.exclude.length
        ? splitCandidates(await candidates.list(ctx.cwd), settings)
        : { excluded: [], unmatched: [] };
      const notice = buildConfigNotice(config.path, settings, excluded, unmatched);
      if (notice) notices.push(notice);
      const thresholdNotice = thresholdNoticeShown ? undefined : buildThresholdNotice(config.path, settings);
      if (thresholdNotice) {
        thresholdNoticeShown = true;
        notices.push(thresholdNotice);
      }
      const lead = settings.judgeLeadModel ?? judgeRole();
      const leadNotice = leadNoticeShown ? undefined : buildLeadModelNotice(config.path, agentDir, settings, lead);
      if (leadNotice) {
        leadNoticeShown = true;
        notices.push(leadNotice);
        log(ctx, sessionId, "lead-model-unknown", {});
      }
      if (settings.error !== undefined) log(ctx, sessionId, "config-error", { reason: settings.error });
      else log(ctx, sessionId, "config", { exclude: settings.exclude, matched: excluded.sort(), unmatched });
    } catch (error) {
      log(ctx, sessionId, "config-error", { reason: error instanceof Error ? error.message : String(error) });
    }
    for (const notice of notices) {
      try {
        if (typeof ctx.ui?.notify === "function") ctx.ui.notify(notice.text, notice.level);
      } catch { /* A startup notice must not break the session. */ }
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const start = performance.now();
    const configuredTimeout = Number(process.env.SKILL_HINTS_TIMEOUT_MS);
    const deadline = start + (Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 2000);
    if (event.reason !== "prompt" || isAdvisor(ctx.agent)) return;
    const prompt = event.prompt.trim();
    const sessionId = ctx.sessionManager.getSessionId();
    const initialSettings = config.read();
    // A retry of the same prompt reuses its judgment, so its hint is not finished yet: scoring it "unread" now
    // would stand even if the skill is read on the retry.
    const sameTurnRetry = lastPromptBySession.get(sessionId) === prompt && pendingBySession.has(sessionId);
    lastPromptBySession.set(sessionId, prompt);
    if (!sameTurnRetry) void flushUnfollowedHints(sessionId, initialSettings.langfuseScores);
    const promptInfo = promptFields(prompt);
    if (ctx.agent.kind !== "main" && !initialSettings.subagents) {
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
    let stage: "before-judge" | "judge" = "before-judge";
    let resolveOutcome: ((attributes: SpanAttributes | undefined) => void) | undefined;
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
      const namedInPrompt = skillsNamedInPrompt(prompt, catalog.keys());
      const remaining: Candidate[] = [];
      for (const skill of catalog.values()) {
        if (visible.has(skill.name) || namedInPrompt.has(skill.name)) inContext.push(skill.name);
        else remaining.push(skill);
      }
      fields.prefilterCandidates = remaining.length;
      timeLeft();
      if (!remaining.length) {
        log(ctx, sessionId, "skip", { reason: "no-candidates", ...fields });
        return;
      }
      const digest = settings.context ? buildDigest(branch, contextStart, prompt, settings.contextMaxChars) : undefined;
      fields.contextChars = digest?.length ?? 0;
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
      const lead = settings.judgeLeadModel ?? judgeRole();
      const key = createHash("sha256").update(JSON.stringify([
        request.state,
        request.questions,
        shortlist.map(skill => skill.ref),
        threshold,
        lead ?? null,
        settings.strictLeadModel,
        settings.showScores,
        settings.prefilterLimit,
      ])).digest("hex");
      if (memo?.sessionId === sessionId && memo.key === key) {
        stage = "judge";
        if (memo.turn) pendingBySession.set(sessionId, memo.turn);
        const hint = await memo.promise;
        timeLeft();
        return hint;
      }
      if (sameTurnRetry) void flushUnfollowedHints(sessionId, settings.langfuseScores);
      ownPromise = judgeHint(shortlist, request, threshold, settings.judgeLeadModel, lead, settings.strictLeadModel, settings.showScores, settings.telemetryPayload).catch(error => {
        evictOwnAttempt();
        throw error;
      });
      memo = { sessionId, key, prompt, promise: ownPromise };
      return ownPromise;
    }
    function evictOwnAttempt() {
      if (ownPromise && memo?.promise === ownPromise) memo = undefined;
    }
    async function judgeHint(
      shortlist: readonly Candidate[],
      request: JudgeRequest,
      threshold: number,
      configuredLeadModel: string | undefined,
      leadModel: string | undefined,
      strictLeadModel: boolean,
      showScores: boolean,
      telemetryPayload: ReturnType<typeof config.read>["telemetryPayload"],
    ) {
      for (const skill of shortlist) {
        const root = path.dirname(path.dirname(skill.filePath));
        folders[root] = (folders[root] ?? 0) + 1;
      }
      const timeoutMs = Math.floor(timeLeft());
      if (timeoutMs < 1) throw deadlineExceeded;
      const judgeId = randomUUID().slice(0, 12);
      const outcome = new Promise<SpanAttributes | undefined>(resolve => {
        resolveOutcome = resolve;
      });
      let capturedSpan: SpanContext | undefined;
      let pendingTurn: PendingTurn | undefined;
      stage = "judge";
      const result = await askJudge(
        pi,
        ctx,
        request,
        timeoutMs,
        outcome,
        configuredLeadModel,
        spanContext => {
          capturedSpan = spanContext;
          if (pendingTurn) pendingTurn.spanContext = spanContext;
        },
        deps.loadJudgment,
      );
      timeLeft();
      const servedModel = `${result.provider}/${result.model}`;
      // The check uses the configured judge model, or else the judge role, so a fallback judge never hints unasked.
      const leadOutcome = leadModelOutcome(result, leadModel, strictLeadModel);
      if (leadOutcome === "rejected" && leadModel) {
        resolveOutcome?.({
          "skill_hints.threshold": threshold,
          "skill_hints.candidates": shortlist.length,
          "skill_hints.prefilterCandidates": fields.prefilterCandidates,
          "skill_hints.prefilterKept": fields.prefilterKept,
          "skill_hints.prefilterDropped": fields.prefilterDropped,
          "skill_hints.hinted": [],
          "skill_hints.scores": [],
          "skill_hints.judgeLeadModel": leadModel,
          "skill_hints.servedModel": servedModel,
          "skill_hints.modelMismatch": "true",
        });
        log(ctx, sessionId, "skip", {
          ...fields,
          judgeId,
          ...(capturedSpan ? { traceId: capturedSpan.traceId, spanId: capturedSpan.spanId } : {}),
          reason: "judge-model-mismatch",
          judgeLeadModel: leadModel,
          servedModel,
          provider: result.provider,
          model: result.model,
          ms: Math.round(performance.now() - start),
        });
        evictOwnAttempt();
        noteFailure(ctx, sessionId, "judge-model-mismatch", "judge");
        return undefined;
      }
      if (leadOutcome === "substituted" && !substitutionLogged.has(sessionId)) {
        if (substitutionLogged.size >= MAX_TRACKED_SESSIONS) substitutionLogged.clear();
        substitutionLogged.add(sessionId);
        log(ctx, sessionId, "lead-model-substituted", { judgeLeadModel: leadModel, servedModel });
      }
      failures.success();
      const { ranked, picked, noneP, confidence } = pick(result.answers, shortlist, threshold);
      const langfuseAttrs = buildLangfuseAttributes({
        host,
        sessionId,
        agentKind: ctx.agent.kind,
        agentName: ctx.agent.name,
        parentId: ctx.agent.parentId,
        cwd: ctx.cwd,
        threshold,
        contextChars: fields.contextChars,
        requestText: request.state.request,
        contextText: request.state.context,
        shortlist,
        ranked,
        picked,
        noneP,
        confidence,
        capturePayload: shouldCapturePayload(telemetryPayload, otelEnv()),
      });
      resolveOutcome?.({
        ...langfuseAttrs,
        "skill_hints.threshold": threshold,
        "skill_hints.candidates": shortlist.length,
        "skill_hints.prefilterCandidates": fields.prefilterCandidates,
        "skill_hints.prefilterKept": fields.prefilterKept,
        "skill_hints.prefilterDropped": fields.prefilterDropped,
        "skill_hints.noneP": Math.round(noneP * 1000) / 1000,
        "skill_hints.confidence": Math.round(confidence * 1000) / 1000,
        ...(leadModel === undefined ? {} : { "skill_hints.judgeLeadModel": leadModel }),
        ...(leadOutcome === "substituted" ? { "skill_hints.servedModel": servedModel, "skill_hints.leadSubstituted": "true" } : {}),
        "skill_hints.hinted": picked.map(({ skill }) => skill.name),
        "skill_hints.scores": ranked.slice(0, 5).map(({ skill, p }) => `${skill.name}=${formatScore(p)}`),
      });
      if (pendingBySession.size >= MAX_TRACKED_SESSIONS) pendingBySession.clear();
      const recordedTurn: PendingTurn = {
        judgeId,
        spanContext: capturedSpan,
        hinted: picked.map(({ skill }) => skill.name),
        scores: new Map(ranked.map(({ skill, p }) => [skill.name, p])),
        prefilterDropped: new Set(fields.prefilterDropped),
        inContext: new Set(fields.inContext),
        loaded: new Set(),
        scored: new Set(),
      };
      pendingTurn = recordedTurn;
      pendingBySession.set(sessionId, recordedTurn);
      if (ownPromise && memo?.promise === ownPromise) memo.turn = recordedTurn;

      const hint = hintMessage(picked, showScores, servedModel, noneP);
      timeLeft();
      log(ctx, sessionId, "judge", {
        ...fields,
        judgeId,
        ...(capturedSpan ? { traceId: capturedSpan.traceId, spanId: capturedSpan.spanId } : {}),
        model: servedModel,
        ...(leadModel === undefined ? {} : { judgeLeadModel: leadModel }),
        ...(leadOutcome === "substituted" ? { substituted: true } : {}),
        ms: Math.round(performance.now() - start),
        noneP: Math.round(noneP * 10000) / 10000,
        confidence: Math.round(confidence * 10000) / 10000,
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
      // Unblock onChatUsage immediately instead of letting it stall 500ms waiting for `outcome`.
      resolveOutcome?.(undefined);
      evictOwnAttempt();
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

  // Flush unread hints at turn end / shutdown so subagents and final turns still record hint_followed=0.
  pi.on("agent_end", async (_event, ctx) => {
    if (isAdvisor(ctx.agent)) return;
    await flushUnfollowedHints(ctx.sessionManager.getSessionId(), config.read().langfuseScores, false);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const enabled = config.read().langfuseScores;
    await Promise.allSettled([...pendingBySession.keys()].map(id => flushUnfollowedHints(id, enabled, true)));
  });

  pi.on("session_compact", async (event, ctx) => {
    const catalog = await candidates.list(ctx.cwd);
    const scan = scanTranscript(ctx.sessionManager.getBranch(), catalog, ctx.cwd);
    const entry = event.compactionEntry;
    const { gone, stillInContext, unreadHints: unreadAll } = lostSkills(scan, entry.firstKeptEntryId, entry.id);
    const settings = config.read();
    const suggestable = ctx.agent.kind === "main" || settings.subagents;
    const unreadHints = suggestable ? unreadAll.filter(name => !isExcluded(settings, name)) : [];
    if (!gone.length && !unreadHints.length) return;
    function describe(name: string, state: "read" | "suggested") {
      return { name, ref: catalog.get(name)?.ref ?? scan.refs.get(name) ?? `skill://${name}`, state };
    }
    const read = gone.map(name => describe(name, "read"));
    const suggested = unreadHints.map(name => describe(name, "suggested"));
    const references = (skills: typeof read) => skills.map(({ name, ref }) => `${name} (read ${catalog.has(name) ? `skill://${name}` : ref})`).join(", ");
    const content = [];
    if (read.length) {
      content.push(`Skill hints: compaction dropped the instructions of skills read earlier: ${references(read)}. Re-read one if the work still depends on it.`);
    }
    if (suggested.length) {
      const intro = read.length ? "Suggested earlier" : "Skill hints: suggested earlier";
      content.push(`${intro}, still unread: ${references(suggested)}.`);
    }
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
    const rawPath = record(event.input)?.path;
    if (typeof rawPath !== "string") return;
    const parts = rawPath.split(";").map(p => p.trim()).filter(p => p.startsWith("skill://") || p.toLowerCase().includes("skill.md"));
    if (!parts.length) return;
    const files = skillFiles(await candidates.list(ctx.cwd), ctx.cwd);
    const sessionId = ctx.sessionManager.getSessionId();
    const pending = pendingBySession.get(sessionId);
    const settings = config.read();
    const langfuseEnabled = settings.langfuseScores;
    const target = langfuseEnabled && pending?.spanContext ? resolveLangfuseTarget(otelEnv()) : undefined;
    for (const ref of parts) {
      const name = skillBody(ref, files, ctx.cwd);
      if (!name) continue;
      const wasHinted = pending?.hinted.includes(name) ?? false;
      log(ctx, sessionId, "load", {
        name,
        ref,
        ...(pending ? { judgeId: pending.judgeId, wasHinted } : {}),
        ...(pending?.spanContext ? { traceId: pending.spanContext.traceId } : {}),
      });
      if (!pending || pending.loaded.has(name)) continue;
      pending.loaded.add(name);
      const span = pending.spanContext;
      if (!target || !span) continue;
      if (wasHinted) {
        void scoreHint(pending, name, 1, target);
      } else {
        // Reading a skill that was already in context, named in the prompt or excluded is not a hint the judge missed.
        if (pending.inContext.has(name) || isExcluded(settings, name)) continue;
        const score = pending.scores.get(name);
        const reason = pending.prefilterDropped.has(name)
          ? "prefilter-dropped"
          : score !== undefined ? `score=${formatScore(score)}` : "not-shortlisted";
        void postLangfuseScore({
          id: `skill-hints:missed_hint:${span.spanId}:${name}`,
          traceId: span.traceId,
          observationId: span.spanId,
          name: "missed_hint",
          value: 1,
          comment: `${name} (${reason})`,
        }, target, deps.fetchImpl);
      }
    }
  });
}

export default function (pi: ExtensionAPI): void {
  registerSkillHints(pi);
}
