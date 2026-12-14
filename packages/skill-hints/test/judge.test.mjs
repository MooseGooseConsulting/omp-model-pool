import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import { buildRequest, clipPrompt, createFailureTracker, hintMessage, invokedSkill, leadModelOutcome, pick, scoreBand, servedLeadModel, shortenDescription } from "../dist/judge.js";

function candidate(name, description = `Instructions for ${name}`) {
  return { name, description, filePath: `/skills/${name}/SKILL.md`, ref: `skill://${name}` };
}

function answer(noul) {
  return { type: "noul", noul };
}

test("invokedSkill recognizes only the leading explicit OMP invocation header", () => {
  const header = '[IMPORTANT: User invoked the "pdf-tools" skill; follow its instructions. Full skill below.]';
  const expansion = `${header}\n\nSkill instructions.\n\n---\n\n[Skill directory: /skills/pdf-tools]\nUser: Merge these PDFs.`;
  assert.equal(invokedSkill(expansion), "pdf-tools");
  assert.equal(invokedSkill(expansion.replaceAll("\n", "\r\n")), "pdf-tools");
  assert.equal(invokedSkill("Skill instructions.\n\n---\n\nSkill: /skills/pdf-tools/SKILL.md"), undefined);
  assert.equal(invokedSkill("/skill:pdf-tools Merge these PDFs."), undefined);
  assert.equal(invokedSkill(`Here is an example:\n${expansion}`), undefined);
  assert.equal(invokedSkill(`${header} as quoted in an example.`), undefined);
});

test("buildRequest preserves the head and tail of long prompts and the full skill descriptions", () => {
  const description = "description ".repeat(400);
  const head = "a".repeat(2500);
  const tail = "Merge these PDFs, too.".padStart(1500, "b");
  const exact = head + "b".repeat(1500);
  const candidates = [candidate("pdf", description)];
  assert.equal(buildRequest(exact, candidates).state.request, exact);
  const { state, questions } = buildRequest(`${head}omitted${tail}`, candidates);
  assert.equal(state.request, `${head}\n[...]\n${tail}`);
  assert.equal(state.skills.pdf, description);
  assert.match(questions.pdf.instructions, /Judge only the "pdf" skill.*`skills\.pdf`.*`request`.*ask for advice/);
  assert.match(questions.pdf.criteria.true, /choose a tool for work within the stated scope/);
  assert.match(questions.pdf.criteria.false, /not a match if the description requires a specific one/);
});

test("buildRequest without a digest preserves the prompt-only judge contract", () => {
  const candidates = [candidate("pdf", "Merge PDFs.")];
  assert.deepEqual(buildRequest("Merge these PDFs.", candidates), {
    state: { request: "Merge these PDFs.", skills: Object.assign(Object.create(null), { pdf: "Merge PDFs." }) },
    questions: Object.assign(Object.create(null), {
      pdf: {
        type: "noul",
        instructions: 'Judge only the "pdf" skill, described at `skills.pdf`. Does `request` ask to do work that this description says to use the "pdf" skill for, or ask for advice on doing that same work?',
        criteria: {
          true: 'The request asks to do, learn how to do, or choose a tool for work within the stated scope of "pdf". The requested input, output, or technology matches any scope requirements in its description.',
          false: 'The "pdf" description does not cover the requested work, the request is too vague, or the match is only a shared keyword or generic operation. Work with a different input, output, or technology is not a match if the description requires a specific one.',
        },
      },
    }),
  });
});

test("buildRequest includes the digest as evidence about the current request, not finished work", () => {
  const context = "User: Find these PDFs.\nAssistant said: Found them. Should I merge them?";
  const request = buildRequest("Yes, do that.", [candidate("pdf"), candidate("images")], context);
  assert.equal(request.state.context, context);
  for (const { instructions } of Object.values(request.questions)) {
    assert.match(instructions, /Use `context`.*only to understand what `request` refers to.*do not count work that `context` shows is already finished\./);
  }
});

test("pick ranks by probability, applies an inclusive threshold, and caps hints at three", () => {
  const candidates = ["low", "boundary", "best", "noAnswer", "third", "second"].map(name => candidate(name));
  const answers = { low: answer(0.499), boundary: answer(0.5), best: answer(0.9), third: answer(0.6), second: answer(0.8) };
  const names = rows => rows.map(({ skill }) => skill.name);
  const { ranked, picked } = pick(answers, candidates, 0.5);
  assert.deepEqual(names(ranked), ["best", "second", "third", "boundary", "low"]);
  assert.deepEqual(names(picked), ["best", "second", "third"]);
  assert.deepEqual(names(pick({ low: answers.low, boundary: answers.boundary }, candidates, 0.5).picked), ["boundary"]);
  assert.deepEqual(names(pick(answers, candidates, 0.8).picked), ["best", "second"]);
});

test("shortenDescription keeps a short description whole and normalizes whitespace", () => {
  assert.equal(shortenDescription("  Read\tSKILL.md and\n  follow it! More details."), "Read SKILL.md and follow it! More details.");
  assert.equal(shortenDescription("Merge  PDFs\n quickly"), "Merge PDFs quickly");
});

test("shortenDescription cuts a long description at the last word boundary within 300 characters", () => {
  const prefix = "word ".repeat(59).trimEnd();
  assert.equal(prefix.length, 294);
  assert.equal(shortenDescription(`${prefix} longer. The second sentence.`), `${prefix}…`);
  assert.equal(shortenDescription("x".repeat(400)), `${"x".repeat(299)}…`);
});

test("hint uses short references for both loaded and external skills without changing details", () => {
  const pdf = candidate("pdf", "Merge PDFs. More details.");
  const filePath = path.resolve("external", "images", "SKILL.md");
  const external = { name: "images", description: "Edit images.", filePath, ref: `${filePath}:raw` };
  const { message } = hintMessage([{ skill: pdf, p: 0.875 }, { skill: external, p: 0.75 }]);
  assert.equal(message.content, [
    "Skill hints: possibly relevant, not loaded. Read one if it fits; otherwise ignore.",
    "- pdf (possible match; read skill://pdf): Merge PDFs. More details.",
    "- images (possible match; read skill://images): Edit images.",
  ].join("\n"));
  assert.deepEqual(message.details.skills, [
    { name: "pdf", ref: "skill://pdf", p: 0.88 },
    { name: "images", ref: `${filePath}:raw`, p: 0.75 },
  ]);
  assert.equal(hintMessage([]), undefined);
});

test("scoreBand marks 0.90 and above strong and everything below possible", () => {
  assert.equal(scoreBand(1), "strong");
  assert.equal(scoreBand(0.9), "strong");
  assert.equal(scoreBand(0.8999), "possible");
  assert.equal(scoreBand(0), "possible");
});

test("hintMessage renders score bands by default and keeps numeric details", () => {
  const pdf = candidate("pdf", "Merge PDFs.");
  const notes = candidate("notes", "Take notes.");
  const images = candidate("images", "Edit images.");
  const { message } = hintMessage([{ skill: pdf, p: 0.95 }, { skill: notes, p: 0.9 }, { skill: images, p: 0.85 }]);
  assert.equal(message.content, [
    "Skill hints: possibly relevant, not loaded. Read one if it fits; otherwise ignore.",
    "- pdf (strong match; read skill://pdf): Merge PDFs.",
    "- notes (strong match; read skill://notes): Take notes.",
    "- images (possible match; read skill://images): Edit images.",
  ].join("\n"));
  assert.deepEqual(message.details.skills, [
    { name: "pdf", ref: "skill://pdf", p: 0.95 },
    { name: "notes", ref: "skill://notes", p: 0.9 },
    { name: "images", ref: "skill://images", p: 0.85 },
  ]);
});

test("hintMessage with showScores preserves the numeric rendering and details", () => {
  const pdf = candidate("pdf", "Merge PDFs. More details.");
  const filePath = path.resolve("external", "images", "SKILL.md");
  const external = { name: "images", description: "Edit images.", filePath, ref: `${filePath}:raw` };
  const { message } = hintMessage([{ skill: pdf, p: 0.875 }, { skill: external, p: 0.75 }], true);
  assert.equal(message.content, [
    "Skill hints: possibly relevant (match 0-1), not loaded. Read one if it fits; otherwise ignore.",
    "- pdf (match 0.88; read skill://pdf): Merge PDFs. More details.",
    "- images (match 0.75; read skill://images): Edit images.",
  ].join("\n"));
  assert.deepEqual(message.details.skills, [
    { name: "pdf", ref: "skill://pdf", p: 0.88 },
    { name: "images", ref: `${filePath}:raw`, p: 0.75 },
  ]);
});

test("servedLeadModel matches full provider/model and bare model selectors case-insensitively", () => {
  const result = { provider: "google", model: "gemini-decision-1" };
  assert.equal(servedLeadModel(result, "google/gemini-decision-1"), true);
  assert.equal(servedLeadModel(result, "Google/Gemini-Decision-1"), true);
  assert.equal(servedLeadModel(result, "  google/gemini-decision-1  "), true);
  assert.equal(servedLeadModel(result, "gemini-decision-1"), true);
  assert.equal(servedLeadModel(result, "GEMINI-DECISION-1"), true);
  assert.equal(servedLeadModel({ provider: "openrouter", model: "gemini-decision-1" }, "gemini-decision-1"), true);
  assert.equal(servedLeadModel({ provider: "openrouter", model: "gemini-decision-1" }, "google/gemini-decision-1"), false);
  assert.equal(servedLeadModel(result, "anthropic/gemini-decision-1"), false);
  assert.equal(servedLeadModel(result, "google/gemini-2.5-pro"), false);
  assert.equal(servedLeadModel(result, "gemini-2.5-pro"), false);
  assert.equal(servedLeadModel(result, "google/gemini-decision-1/extra"), false);
  assert.equal(servedLeadModel(result, ""), false);
  assert.equal(servedLeadModel(result, "   "), false);
});

test("leadModelOutcome uses a fallback answer unless strict mode is on", () => {
  const lead = { provider: "google", model: "gemini-decision-1" };
  const fallback = { provider: "openai", model: "gpt-6-luna" };
  assert.equal(leadModelOutcome(fallback, undefined, false), "served");
  assert.equal(leadModelOutcome(fallback, undefined, true), "served");
  assert.equal(leadModelOutcome(lead, "google/gemini-decision-1", true), "served");
  assert.equal(leadModelOutcome(fallback, "google/gemini-decision-1", false), "substituted");
  assert.equal(leadModelOutcome(fallback, "google/gemini-decision-1", true), "rejected");
});

test("createFailureTracker reports once per streak, when the streak reaches the limit", () => {
  const tracker = createFailureTracker(3);
  assert.deepEqual([tracker.failure(), tracker.failure(), tracker.failure(), tracker.failure()], [false, false, true, false]);
  tracker.success();
  assert.deepEqual([tracker.failure(), tracker.failure()], [false, false]);
  tracker.success();
  assert.deepEqual([tracker.failure(), tracker.failure(), tracker.failure()], [false, false, true]);
});

test("a warning stays due until it has been shown, and a working judgment clears it", () => {
  const tracker = createFailureTracker(2);
  tracker.failure();
  assert.equal(tracker.warningDue(), false);
  tracker.failure();
  assert.equal(tracker.warningDue(), true);
  // The limit was reached where no warning could be shown: still due on the next failure.
  tracker.failure();
  assert.equal(tracker.warningDue(), true);
  tracker.warned();
  tracker.failure();
  assert.equal(tracker.warningDue(), false, "shown once per streak");
  tracker.success();
  tracker.failure();
  tracker.failure();
  assert.equal(tracker.warningDue(), true, "a new streak warns again");
});

test("servedLeadModel accepts the base id the host reports for a pinned variant", () => {
  const served = { provider: "openai", model: "gpt-6-luna" };
  assert.equal(servedLeadModel(served, "openai/gpt-6-luna-decisions"), true);
  assert.equal(servedLeadModel(served, "gpt-6-luna-decisions"), true);
  assert.equal(servedLeadModel(served, "opencode-go/gpt-6-luna-decisions"), false, "another provider is another model");
  assert.equal(servedLeadModel({ provider: "openai", model: "gpt-6" }, "openai/gpt-6-luna-decisions"), false, "only the last suffix may be missing");
  assert.equal(servedLeadModel({ provider: "openai", model: "gpt-6-luna-decisions" }, "openai/gpt-6-luna"), false, "a longer served id is a different model");
  assert.equal(leadModelOutcome(served, "openai/gpt-6-luna-decisions", true), "served");
});

test("clipPrompt keeps short prompts and the head and tail of long ones", () => {
  assert.equal(clipPrompt("Merge these PDFs."), "Merge these PDFs.");
  const long = `${"a".repeat(2500)}MIDDLE${"b".repeat(1500)}`;
  const clipped = clipPrompt(long);
  assert.equal(clipped.includes("MIDDLE"), false);
  assert.equal(clipped, buildRequest(long, [candidate("pdf")]).state.request);
});
