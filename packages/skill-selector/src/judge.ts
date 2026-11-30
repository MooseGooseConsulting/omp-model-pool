import type { Candidate } from "./candidates.js";
import type { CustomMessage, ExtensionAPI, ExtensionContext, JudgeAnswers, JudgeRequest, JudgeResult, JudgmentModule, Question } from "./host.js";

type ScoredSkill = { skill: Candidate; p: number };

const judgmentSpecifier: string = "@oh-my-pi/pi-coding-agent/judgment";
let judgment: Promise<JudgmentModule> | undefined;

export function buildRequest(prompt: string, candidates: readonly Candidate[]): JudgeRequest {
  const skills: Record<string, string> = Object.create(null);
  const questions: Record<string, Question> = Object.create(null);
  for (const { name, description } of candidates) {
    skills[name] = description;
    questions[name] = {
      type: "noul",
      instructions: `\`skills.${name}\` describes an instruction pack named "${name}" and when to use it. Is carrying out \`request\` a case that description says to use it for?`,
      criteria: {
        true: "The request is the kind of task the description names; loading the pack would directly help do it.",
        false: "The request is a different kind of task, is too vague to tell, or only shares a general topic or keyword with the description.",
      },
    };
  }
  return { state: { request: prompt.slice(0, 4000), skills }, questions };
}

export function pick(answers: JudgeAnswers, candidates: readonly Candidate[]): { ranked: ScoredSkill[]; picked: ScoredSkill[] } {
  const ranked = candidates.flatMap(skill => {
    const answer = answers[skill.name];
    return answer?.type === "noul" ? [{ skill, p: answer.noul }] : [];
  }).sort((a, b) => b.p - a.p);
  const picked = ranked.filter(({ p }) => p >= 0.5).slice(0, 3);
  return { ranked, picked };
}

export function hintMessage(picked: readonly ScoredSkill[]): { message: CustomMessage } | undefined {
  if (!picked.length) return;
  const intro = "Skill selector: these skills look relevant to the request above. Each is a set of instructions for one kind of task, and none of them is loaded yet. If one fits what you are about to do, read it before you start; otherwise ignore this note.";
  const blocks = picked.map(({ skill }) => `- ${skill.name}: ${skill.description.trim().replace(/\s+/g, " ")}\n  Load with: read ${skill.ref}`);
  return { message: {
    customType: "skill-hint",
    display: true,
    attribution: "agent",
    content: `${intro}\n\n${blocks.join("\n")}`,
    details: { skills: picked.map(({ skill: { name, ref }, p }) => ({ name, ref, p: Math.round(p * 100) / 100 })) },
  } };
}

export async function askJudge(pi: ExtensionAPI, ctx: ExtensionContext, request: JudgeRequest, timeoutMs: number): Promise<JudgeResult> {
  const { resolveJudge, journalJudgmentUsage } = await (judgment ??= import(judgmentSpecifier) as Promise<JudgmentModule>);
  const judge = resolveJudge({
    settings: pi.pi.settings,
    registry: ctx.modelRegistry,
    sessionModel: ctx.model,
    sessionId: ctx.sessionManager.getSessionId(),
    purpose: "skill-selector",
    onUsage: journalJudgmentUsage(ctx.sessionManager),
  });
  const signal = AbortSignal.timeout(timeoutMs);
  return judge.withCandidate((candidate, kind) => {
    // A chat fallback would bill every question to a chat model.
    if (kind !== "native") throw new Error("skill-selector: the judge role has no native backend");
    return candidate.judge(request, { signal });
  }, { signal });
}
