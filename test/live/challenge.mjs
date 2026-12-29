import { randomBytes } from "node:crypto";

// Resume needs both the previous answer (not repeated) and a fresh suffix.
export function makeChallenge() {
  const expected = `OMP-LIVE-${randomBytes(16).toString("hex")}`;
  const prompt = `Reply with exactly: ${expected}\nReturn the token once, in the final answer only. Do not repeat it or send commentary.`;
  const suffix = `R${randomBytes(4).toString("hex")}`;
  const resumeExpected = `${expected}-${suffix}`;
  const resumePrompt =
    `Recall the exact token from my first message in this conversation. ` +
    `Reply with exactly that token followed by -${suffix} and nothing else. ` +
    `Do not add any other words, punctuation, or explanation.`;
  return { prompt, expected, resumePrompt, resumeExpected };
}

export function matchesChallenge(transcript, model, expected) {
  const turn = transcript?.lastAssistant;
  return turn?.stopReason === "stop" && turn.model === model && turn.text.trim() === expected;
}
