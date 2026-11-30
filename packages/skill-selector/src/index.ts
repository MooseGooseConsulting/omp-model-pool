import { createHash } from "node:crypto";
import * as path from "node:path";
import { createCandidateSource, type Candidate } from "./candidates.js";
import { record, type CustomMessage, type ExtensionAPI, type ExtensionContext } from "./host.js";
import { askJudge, buildRequest, hintMessage, pick } from "./judge.js";
import { createLog } from "./log.js";
import { lostSkills, scanTranscript, skillBody, skillFiles } from "./transcript.js";

function promptFields(prompt: string) {
  return { promptChars: prompt.length, promptHash: createHash("sha256").update(prompt).digest("hex").slice(0, 12) };
}

export default function (pi: ExtensionAPI): void {
  const candidates = createCandidateSource(pi);
  const log = createLog(pi.pi.getAgentDir());
  let memo: { sessionId: string; key: string; promise: Promise<{ message: CustomMessage } | undefined> } | undefined;

  function logFailure(sessionId: string, fields: Record<string, unknown>, start: number) {
    // Provider errors may echo request text, so do not log their messages.
    log(sessionId, "judge-failed", { ...fields, ms: Math.round(performance.now() - start) });
  }

  async function judgeHint(ctx: ExtensionContext, sessionId: string, prompt: string, remaining: Candidate[], inContext: string[]) {
    const start = performance.now();
    const folders: Record<string, number> = Object.create(null);
    for (const skill of remaining) {
      const root = path.dirname(path.dirname(skill.filePath));
      folders[root] = (folders[root] ?? 0) + 1;
    }
    const fields = { ...promptFields(prompt), candidates: remaining.length, folders, inContext };
    try {
      const request = buildRequest(prompt, remaining);
      const configuredTimeout = Number(process.env.SKILL_SELECTOR_TIMEOUT_MS);
      const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 2000;
      const result = await askJudge(pi, ctx, request, timeoutMs);
      const { ranked, picked } = pick(result.answers, remaining);
      log(sessionId, "judge", {
        ...fields,
        model: `${result.provider}/${result.model}`,
        ms: Math.round(performance.now() - start),
        top: ranked.slice(0, 5).map(({ skill, p }) => [skill.name, p]),
        hinted: picked.map(({ skill }) => skill.name),
      });
      return hintMessage(picked);
    } catch {
      logFailure(sessionId, fields, start);
    }
  }

  pi.setLabel("Skill selector");
  pi.on("before_agent_start", async (event, ctx) => {
    if (event.reason !== "prompt" || ctx.agent.kind !== "main") return;
    const prompt = event.prompt.trim();
    const sessionId = ctx.sessionManager.getSessionId();
    // One word names no task; two can ("Merge PDFs").
    if (!/\S\s+\S/.test(prompt)) {
      log(sessionId, "skip", { reason: "short", ...promptFields(prompt) });
      return;
    }
    const start = performance.now();
    try {
      const catalog = await candidates.list();
      const { touches, contextStart } = scanTranscript(ctx.sessionManager.getBranch(), catalog);
      const visible = new Set<string>();
      for (const touch of touches) {
        if (touch.index >= contextStart) visible.add(touch.name);
      }
      const inContext: string[] = [];
      const remaining: Candidate[] = [];
      for (const skill of catalog.values()) {
        if (visible.has(skill.name)) inContext.push(skill.name);
        else remaining.push(skill);
      }
      if (!remaining.length) {
        log(sessionId, "skip", { reason: "no-candidates", ...promptFields(prompt) });
        return;
      }
      const key = JSON.stringify([prompt, remaining.map(skill => skill.name).sort()]);
      if (memo?.sessionId === sessionId && memo.key === key) return await memo.promise;
      const promise = judgeHint(ctx, sessionId, prompt, remaining, inContext);
      memo = { sessionId, key, promise };
      return await promise;
    } catch {
      logFailure(sessionId, { ...promptFields(prompt), candidates: 0, folders: {}, inContext: [] }, start);
    }
  });

  pi.on("session_compact", async (event, ctx) => {
    const catalog = await candidates.list();
    const scan = scanTranscript(ctx.sessionManager.getBranch(), catalog);
    const entry = event.compactionEntry;
    const { gone, stillInContext } = lostSkills(scan, entry.firstKeptEntryId, entry.id);
    if (!gone.length) return;
    const skills = gone.map(name => ({ name, ref: catalog.get(name)?.ref ?? `skill://${name}` }));
    // Mid-run, "nextTurn" would hold the note until the next user prompt.
    // Idle, "aside" would start a turn nobody asked for.
    const deliverAs = ctx.isIdle() ? "nextTurn" : "aside";
    log(ctx.sessionManager.getSessionId(), "compaction", { gone, stillInContext, deliverAs });
    pi.sendMessage({
      customType: "skill-compaction-note",
      display: true,
      attribution: "agent",
      content: `Skill selector: this conversation was just compacted, and the instructions of skills read earlier are no longer in context: ${skills.map(({ name, ref }) => `${name} (read ${ref})`).join(", ")}. Re-read one if the work still depends on it.`,
      details: { skills },
    }, { deliverAs });
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "read" || event.isError === true) return;
    const ref = record(event.input)?.path;
    if (typeof ref !== "string" || (!ref.startsWith("skill://") && !ref.toLowerCase().includes("skill.md"))) return;
    const name = skillBody(ref, skillFiles(await candidates.list()));
    if (name) log(ctx.sessionManager.getSessionId(), "load", { name, ref });
  });
}
