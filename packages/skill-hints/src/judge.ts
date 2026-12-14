import { setTimeout as delay } from "node:timers/promises";
import type { Candidate } from "./candidates.js";
import type { CustomMessage, ExtensionAPI, ExtensionContext, JudgeAnswers, JudgeRequest, JudgeResult, JudgmentModule, Question } from "./host.js";

type ScoredSkill = { skill: Candidate; p: number };

// OMP resolves its own package names only in literal import specifiers; a specifier held in a variable
// fails with "Cannot find package". The module's shape is declared in omp-judgment.d.ts so this package
// still takes no OMP dependency.
let judgment: Promise<JudgmentModule> | undefined;

export function invokedSkill(prompt: string): string | undefined {
  return /^\[IMPORTANT: User invoked the "([^"\r\n]+)" skill; follow its instructions\. Full skill below\.\]\r?\n\r?\n/.exec(prompt)?.[1];
}

/** The part of a prompt the judge sees: all of it, or the head and tail of a long one. */
export function clipPrompt(prompt: string): string {
  return prompt.length > 4000 ? `${prompt.slice(0, 2500)}\n[...]\n${prompt.slice(-1500)}` : prompt;
}

export function buildRequest(prompt: string, candidates: readonly Candidate[], context?: string): JudgeRequest {
  const skills: Record<string, string> = Object.create(null);
  const questions: Record<string, Question> = Object.create(null);
  const contextInstruction = context === undefined ? "" :
    " Use `context`, the recent conversation, only to understand what `request` refers to: judge the work `request` asks for, and do not count work that `context` shows is already finished.";
  for (const { name, description } of candidates) {
    skills[name] = description;
    questions[name] = {
      type: "noul",
      instructions: `Judge only the "${name}" skill, described at \`skills.${name}\`. Does \`request\` ask to do work that this description says to use the "${name}" skill for, or ask for advice on doing that same work?${contextInstruction}`,
      criteria: {
        true: `The request asks to do, learn how to do, or choose a tool for work within the stated scope of "${name}". The requested input, output, or technology matches any scope requirements in its description.`,
        false: `The "${name}" description does not cover the requested work, the request is too vague, or the match is only a shared keyword or generic operation. Work with a different input, output, or technology is not a match if the description requires a specific one.`,
      },
    };
  }
  const request = clipPrompt(prompt);
  return { state: { request, skills, ...(context === undefined ? {} : { context }) }, questions };
}

export function pick(answers: JudgeAnswers, candidates: readonly Candidate[], threshold: number): { ranked: ScoredSkill[]; picked: ScoredSkill[] } {
  const ranked = candidates.flatMap(skill => {
    const answer = answers[skill.name];
    return answer?.type === "noul" ? [{ skill, p: answer.noul }] : [];
  }).sort((a, b) => b.p - a.p);
  const picked = ranked.filter(({ p }) => p >= threshold).slice(0, 3);
  return { ranked, picked };
}

const DESCRIPTION_LIMIT = 300;

export function shortenDescription(description: string): string {
  const text = description.trim().replace(/\s+/g, " ");
  if (text.length <= DESCRIPTION_LIMIT) return text;
  // Text with few spaces (Chinese, Japanese) would lose most of the limit to a far-back word boundary.
  const boundary = text.lastIndexOf(" ", DESCRIPTION_LIMIT - 1);
  return `${text.slice(0, boundary < DESCRIPTION_LIMIT - 60 ? DESCRIPTION_LIMIT - 1 : boundary)}…`;
}

export function formatScore(p: number): string {
  return (Math.round(p * 100) / 100).toFixed(2);
}
export function scoreBand(p: number): "strong" | "possible" {
  return p >= 0.9 ? "strong" : "possible";
}

/**
 * Whether the answer came from the configured lead model. The host can report
 * a judge variant under its base id (`gpt-6-luna-decisions` answers as
 * `gpt-6-luna`), so a served id that is the configured id minus its last
 * `-suffix` counts as the same model. The provider must match when one is given.
 */
export function servedLeadModel(result: Pick<JudgeResult, "provider" | "model">, selector: string): boolean {
  const wanted = selector.trim().toLowerCase();
  if (!wanted) return false;
  const slash = wanted.indexOf("/");
  const wantedProvider = slash === -1 ? undefined : wanted.slice(0, slash);
  const wantedModel = slash === -1 ? wanted : wanted.slice(slash + 1);
  const served = result.model.toLowerCase();
  if (wantedProvider !== undefined && result.provider.toLowerCase() !== wantedProvider) return false;
  const lastDash = wantedModel.lastIndexOf("-");
  return served === wantedModel || (lastDash > 0 && served === wantedModel.slice(0, lastDash));
}

export type LeadModelOutcome = "served" | "substituted" | "rejected";

/**
 * What to do with an answer given the configured lead model: `served` when no
 * lead is set or it answered, `substituted` when another model answered and
 * its answer is used, `rejected` when strict mode discards that answer.
 */
export function leadModelOutcome(result: Pick<JudgeResult, "provider" | "model">, selector: string | undefined, strict: boolean): LeadModelOutcome {
  if (!selector || servedLeadModel(result, selector)) return "served";
  return strict ? "rejected" : "substituted";
}

/**
 * Counts judgments that produced nothing. `failure()` returns true once per
 * streak, at the moment the streak reaches `limit`; `success()` ends the streak.
 */
/**
 * Counts consecutive failed hint attempts. `failure()` is true once, when the
 * streak reaches `limit`. The warning is tracked apart from that: it stays due
 * until `warned()` is called, so a streak that reaches the limit in a context
 * with nowhere to show a warning is reported by the next context that can.
 */
export function createFailureTracker(limit: number): { failure(): boolean; warningDue(): boolean; warned(): void; success(): void } {
  let streak = 0;
  let warned = false;
  return {
    failure() {
      streak++;
      return streak === limit;
    },
    warningDue() {
      return streak >= limit && !warned;
    },
    warned() {
      warned = true;
    },
    success() {
      streak = 0;
      warned = false;
    },
  };
}

export function hintMessage(picked: readonly ScoredSkill[], showScores = false): { message: CustomMessage } | undefined {
  if (!picked.length) return;
  const intro = showScores
    ? "Skill hints: possibly relevant (match 0-1), not loaded. Read one if it fits; otherwise ignore."
    : "Skill hints: possibly relevant, not loaded. Read one if it fits; otherwise ignore.";
  const blocks = picked.map(({ skill, p }) => showScores
    ? `- ${skill.name} (match ${formatScore(p)}; read skill://${skill.name}): ${shortenDescription(skill.description)}`
    : `- ${skill.name} (${scoreBand(p)} match; read skill://${skill.name}): ${shortenDescription(skill.description)}`);
  return { message: {
    customType: "skill-hint",
    display: true,
    attribution: "agent",
    content: `${intro}\n${blocks.join("\n")}`,
    details: { skills: picked.map(({ skill: { name, ref }, p }) => ({ name, ref, p: Math.round(p * 100) / 100 })) },
  } };
}

export type SpanAttributes = Record<string, string | number | string[]>;

export async function askJudge(pi: ExtensionAPI, ctx: ExtensionContext, request: JudgeRequest, timeoutMs: number, outcome: Promise<SpanAttributes>, leadModel?: string): Promise<JudgeResult> {
  const deadline = performance.now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  const checkDeadline = () => {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw new DOMException("skill-hints: the judge timed out", "TimeoutError");
  };
  checkDeadline();
  const { resolveJudge, journalJudgmentUsage } = await (judgment ??= import("@oh-my-pi/pi-coding-agent/judgment") as Promise<JudgmentModule>);
  checkDeadline();
  let attempts = 0;
  const judge = resolveJudge({
    settings: pi.pi.settings,
    registry: ctx.modelRegistry,
    sessionModel: ctx.model,
    sessionId: ctx.sessionManager.getSessionId(),
    purpose: "skill-hints",
    ...(leadModel !== undefined ? { leadModel } : {}),
    onUsage: journalJudgmentUsage(ctx.sessionManager),
    // Without this the host emits no `judgment` span, so the call is missing from exported traces.
    telemetry: {
      agent: { id: ctx.agent.id, name: ctx.agent.name },
      // The host awaits this hook before it ends the span: the one point where the scores can be attached to it.
      onChatUsage: async ({ span }) => {
        // A failed attempt followed by a fallback reports twice; only the last span is the one that produced the scores.
        const attempt = ++attempts;
        const attributes = await Promise.race([outcome, delay(500, undefined, { ref: false })]);
        if (attributes && attempt === attempts) for (const [key, value] of Object.entries(attributes)) span.setAttribute(key, value);
      },
    },
  });
  return judge.withCandidate((candidate, kind) => {
    checkDeadline();
    // A chat fallback would bill every question to a chat model.
    if (kind !== "native") throw new Error("skill-hints: the judge role has no native backend");
    return candidate.judge(request, { signal });
  }, { signal });
}
