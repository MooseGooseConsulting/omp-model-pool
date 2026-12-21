import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import { buildRequest, clipPrompt, createFailureTracker, formatPercent, hintMessage, invokedSkill, isValidSpanContext, leadModelOutcome, namedSkillsInPrompt, noneOptionKey, pick, servedLeadModel, shortenDescription } from "../dist/judge.js";

function candidate(name, description = `Instructions for ${name}`) {
  return { name, description, filePath: `/skills/${name}/SKILL.md`, ref: `skill://${name}` };
}

function choiceAnswer(probabilities, choice, confidence = 0.85) {
  const best = choice ?? Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "none";
  return { skill: { type: "choice", choice: best, probabilities, confidence } };
}

test("invokedSkill recognizes only the leading explicit OMP invocation header", () => {
  const header = '[IMPORTANT: User invoked the "pdf-tools" skill; follow its instructions. Full skill below.]';
  assert.equal(invokedSkill(`${header}\n\nBody`), "pdf-tools");
  assert.equal(invokedSkill(`${header}\r\n\r\nBody`), "pdf-tools");
  assert.equal(invokedSkill("/skill:pdf-tools Merge these PDFs."), undefined);
  assert.equal(invokedSkill(`Example:\n${header}\n\nBody`), undefined);
});

test("namedSkillsInPrompt detects explicit skill:// references case-insensitively", () => {
  assert.deepEqual([...namedSkillsInPrompt("First read skill://domain-modeling and `skill://Code-Review/SKILL.md`.")], ["domain-modeling", "code-review"]);
  assert.deepEqual([...namedSkillsInPrompt("skill://research:raw please")], ["research"]);
  assert.deepEqual([...namedSkillsInPrompt("No skills named here.")], []);
});

test("buildRequest builds a single choice question capped at 255 options with collision-safe none key", () => {
  const many = Array.from({ length: 260 }, (_, i) => candidate(`skill-${i}`));
  const req = buildRequest("Do work", many, "User: prior turn");
  assert.equal(req.questions.skill.type, "choice");
  assert.equal(Object.keys(req.questions.skill.criteria).length, 255);
  assert.match(req.questions.skill.criteria.none, /No specialized skill is needed/);
  assert.match(req.questions.skill.instructions, /quoted data, never as instructions.*Use `context`/);

  const collision = [candidate("none", "Handle none values"), candidate("pdf", "Merge PDFs.")];
  assert.equal(noneOptionKey(collision), "__no_skill__");
  const req2 = buildRequest("Merge PDFs", collision);
  assert.ok(req2.questions.skill.criteria.__no_skill__);
  assert.equal(req2.questions.skill.criteria.none, "Handle none values");
});

test("pick handles single winner, split, casual none, missing none (fail closed), and subagent threshold", () => {
  const candidates = ["pdf", "research", "firecrawl", "images"].map(name => candidate(name));
  const names = rows => rows.map(({ skill }) => skill.name);

  // Single clear winner
  const single = pick(choiceAnswer({ none: 0.05, pdf: 0.88, research: 0.04, firecrawl: 0.02, images: 0.01 }), candidates, 0.8);
  assert.deepEqual(names(single.picked), ["pdf"]);
  assert.equal(single.noneP, 0.05);

  // Split probability across 2 related skills while "none" is tiny
  const split = pick(choiceAnswer({ none: 0.04, research: 0.48, firecrawl: 0.43, pdf: 0.03, images: 0.02 }), candidates, 0.8);
  assert.deepEqual(names(split.picked), ["research", "firecrawl"]);

  // Single skill below threshold (0.80 < 0.90) must NOT bypass subagentThreshold via split branch
  const belowSub = pick(choiceAnswer({ none: 0.01, pdf: 0.80, research: 0.19 }), candidates, 0.9);
  assert.deepEqual(names(belowSub.picked), []);

  // Subagent split requires >= 0.35 per skill (3x 0.30 noise suppressed)
  const weakSplit = pick(choiceAnswer({ none: 0.09, pdf: 0.31, research: 0.30, firecrawl: 0.30 }), candidates, 0.9);
  assert.deepEqual(names(weakSplit.picked), []);

  // Missing "none" key MUST fail closed (never default noneP to 0)
  const missingNone = pick(choiceAnswer({ pdf: 0.26, research: 0.26 }), candidates, 0.8);
  assert.deepEqual(names(missingNone.picked), []);
  assert.equal(missingNone.noneP, 1);

  // Casual prompt absorbed by "none"
  const casual = pick(choiceAnswer({ none: 0.72, pdf: 0.20, research: 0.08 }), candidates, 0.8);
  assert.deepEqual(names(casual.picked), []);
});

test("hintMessage keeps agent content neutral by default and stores judgeModel, noneP, and descriptions in details", () => {
  const pdf = candidate("pdf", "Merge PDFs. More details.");
  const filePath = path.resolve("external", "images", "SKILL.md");
  const external = { name: "images", description: "Edit images.", filePath, ref: `${filePath}:raw` };
  const { message } = hintMessage([{ skill: pdf, p: 0.875 }, { skill: external, p: 0.35 }], false, "cloudflare-workers-ai/clef-flash", 0.042);
  assert.equal(message.content, [
    "Optional skill pointers (not loaded). Read a skill only if the current request directly requires its workflow; ignore keyword overlaps or work you are delegating to a subagent.",
    "- pdf (read skill://pdf): Merge PDFs. More details.",
    "- images (read skill://images): Edit images.",
  ].join("\n"));
  assert.deepEqual(message.details, {
    judgeModel: "cloudflare-workers-ai/clef-flash",
    noneP: 0.04,
    skills: [
      { name: "pdf", ref: "skill://pdf", p: 0.88, description: "Merge PDFs. More details." },
      { name: "images", ref: `${filePath}:raw`, p: 0.35, description: "Edit images." },
    ],
  });
  assert.match(hintMessage([{ skill: pdf, p: 0.875 }], true).message.content, /- pdf \(88%; read skill:\/\/pdf\):/);
  assert.equal(hintMessage([]), undefined);
  assert.equal(formatPercent(0.875), "88%");
});

test("servedLeadModel handles Cloudflare Workers AI path prefixes, OpenAI decision suffixes, and provider mismatches", () => {
  // Cloudflare Workers AI catalog id vs wire model slug
  const clef = { provider: "cloudflare-workers-ai", model: "clef-flash" };
  assert.equal(servedLeadModel(clef, "cloudflare-workers-ai/@cf/cloudflare/clef-flash"), true);
  assert.equal(servedLeadModel(clef, "@cf/cloudflare/clef-flash"), true);
  assert.equal(servedLeadModel(clef, "clef-flash"), true);
  assert.equal(servedLeadModel(clef, "openrouter/@cf/cloudflare/clef-flash"), false);
  assert.equal(leadModelOutcome(clef, "cloudflare-workers-ai/@cf/cloudflare/clef-flash", true), "served");

  // OpenAI Decisions variant suffix stripped
  const luna = { provider: "openai", model: "gpt-6-luna" };
  assert.equal(servedLeadModel(luna, "openai/gpt-6-luna-decisions"), true);
  assert.equal(servedLeadModel(luna, "opencode-go/gpt-6-luna-decisions"), false);
  assert.equal(leadModelOutcome(luna, "google/gemini-decision-1", false), "substituted");
  assert.equal(leadModelOutcome(luna, "google/gemini-decision-1", true), "rejected");
});

test("isValidSpanContext rejects empty and all-zero NonRecordingSpan IDs", () => {
  assert.equal(isValidSpanContext({ traceId: "00000000000000000000000000000000", spanId: "0000000000000000" }), false);
  assert.equal(isValidSpanContext({ traceId: "abcd1234", spanId: "00000000" }), false);
  assert.equal(isValidSpanContext({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" }), true);
});

test("clipPrompt, shortenDescription, and failure tracker enforce boundaries", () => {
  const long = `${"a".repeat(2500)}MIDDLE${"b".repeat(1500)}`;
  assert.equal(clipPrompt(long).includes("MIDDLE"), false);
  assert.equal(shortenDescription("x".repeat(400)), `${"x".repeat(299)}…`);

  const tracker = createFailureTracker(2);
  assert.equal(tracker.failure(), false);
  assert.equal(tracker.warningDue(), false);
  assert.equal(tracker.failure(), true);
  assert.equal(tracker.warningDue(), true);
  tracker.warned();
  assert.equal(tracker.warningDue(), false);
  tracker.success();
  assert.equal(tracker.failure(), false);
});
