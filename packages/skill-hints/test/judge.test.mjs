import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import { buildRequest, clipPrompt, createFailureTracker, formatPercent, hintMessage, invokedSkill, isValidSpanContext, leadModelOutcome, noneOptionKey, pick, resolveSkillReference, servedLeadModel, shortenDescription, skillsNamedInPrompt, wellFormed } from "../dist/judge.js";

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

test("skillsNamedInPrompt matches skill:// references to catalog names, including namespaced ones", () => {
  const names = ["domain-modeling", "Code-Review", "research", "docs", "docs/pdf", "pdf"];
  assert.deepEqual([...skillsNamedInPrompt("First read skill://domain-modeling and `skill://code-review/SKILL.md`.", names)], ["domain-modeling", "Code-Review"]);
  assert.deepEqual([...skillsNamedInPrompt("skill://research:raw please", names)], ["research"]);
  // A namespaced skill is not mistaken for its namespace, and a file inside a skill still names the skill.
  assert.deepEqual([...skillsNamedInPrompt("use skill://docs/pdf here", names)], ["docs/pdf"]);
  assert.deepEqual([...skillsNamedInPrompt("see (skill://docs/pdf/forms.md)", names)], ["docs/pdf"]);
  assert.deepEqual([...skillsNamedInPrompt("see skill://pdf/forms.md and skill://docs/", names)], ["pdf", "docs"]);
  assert.deepEqual([...skillsNamedInPrompt("skill://not-installed and no others", names)], []);
  assert.deepEqual([...skillsNamedInPrompt("No skills named here.", names)], []);
});

test("buildRequest builds a single choice question capped at 255 options with collision-safe none key", () => {
  const many = Array.from({ length: 260 }, (_, i) => candidate(`skill-${i}`));
  const req = buildRequest("Do work", many, "User: prior turn");
  assert.equal(req.questions.skill.type, "choice");
  assert.equal(Object.keys(req.questions.skill.criteria).length, 255);
  // The question's wording is free to change. What must hold is its shape: a none option, one option per
  // skill carrying that skill's own description, and the conversation sent beside the request.
  assert.equal(typeof req.questions.skill.criteria.none, "string");
  assert.ok(req.questions.skill.criteria.none.length > 0);
  assert.ok(req.questions.skill.instructions.length > 0);
  assert.equal(Object.keys(req.questions.skill.criteria)[0], "none");
  assert.deepEqual(Object.keys(req.state), ["request", "context"]);
  assert.equal(req.state.context, "User: prior turn");
  assert.equal(req.questions.skill.criteria["skill-0"], many[0].description);
  assert.equal(req.questions.skill.criteria["skill-253"], many[253].description);

  const collision = [candidate("none", "Handle none values"), candidate("pdf", "Merge PDFs.")];
  assert.equal(noneOptionKey(collision), "__no_skill__");
  const req2 = buildRequest("Merge PDFs", collision);
  assert.ok(req2.questions.skill.criteria.__no_skill__);
  // The question has to name the key to answer with, or a "none" answer would pick the skill called none.
  assert.ok(req2.questions.skill.instructions.includes("__no_skill__"));
  // No conversation yet: nothing is sent as context.
  assert.deepEqual(Object.keys(req2.state), ["request"]);
  assert.equal(req2.questions.skill.criteria.none, "Handle none values");
});

test("pick gates on all skills together and hints only the top skill when it beats none", () => {
  const candidates = ["pdf", "research", "firecrawl", "images"].map(name => candidate(name));
  const names = rows => rows.map(({ skill }) => skill.name);

  // Single clear winner
  const single = pick(choiceAnswer({ none: 0.02, pdf: 0.95, research: 0.02, firecrawl: 0.01 }), candidates, 0.9);
  assert.deepEqual(names(single.picked), ["pdf"]);
  assert.equal(single.noneP, 0.02);

  // The cut-off applies to all skills together, so a winner that does not reach it alone is still hinted
  const shared = pick(choiceAnswer({ none: 0.05, pdf: 0.70, research: 0.20, firecrawl: 0.05 }), candidates, 0.9);
  assert.deepEqual(names(shared.picked), ["pdf"]);

  // Only the top skill is hinted, however close the second is
  const split = pick(choiceAnswer({ none: 0.04, research: 0.48, firecrawl: 0.43, pdf: 0.03, images: 0.02 }), candidates, 0.9);
  assert.deepEqual(names(split.picked), ["research"]);
  assert.deepEqual(names(split.ranked), ["research", "firecrawl", "pdf", "images"]);

  // All skills together below the cut-off: nothing
  const below = pick(choiceAnswer({ none: 0.28, pdf: 0.72 }), candidates, 0.9);
  assert.deepEqual(names(below.picked), []);

  // "none" beats every skill: nothing, even when skills together clear a low cut-off
  const noneWins = pick(choiceAnswer({ none: 0.36, pdf: 0.22, research: 0.21, firecrawl: 0.21 }), candidates, 0.6);
  assert.deepEqual(names(noneWins.picked), []);

  // Missing "none" key MUST fail closed (never default noneP to 0)
  const missingNone = pick(choiceAnswer({ pdf: 0.26, research: 0.26 }), candidates, 0.6);
  assert.deepEqual(names(missingNone.picked), []);
  assert.equal(missingNone.noneP, 1);
});

test("hintMessage keeps agent content neutral by default and stores judgeModel, noneP, and descriptions in details", () => {
  const pdf = candidate("pdf", "Merge PDFs. More details.");
  const filePath = path.resolve("external", "images", "SKILL.md");
  const external = { name: "images", description: "Edit images.", filePath, ref: `${filePath}:raw` };
  const { message } = hintMessage([{ skill: pdf, p: 0.875 }, { skill: external, p: 0.35 }], false, "cloudflare-workers-ai/clef-flash", 0.042);
  // The hint's wording may change. It has to name each skill, say how to read it and carry its description,
  // and keep the scores and the judge model out of what the agent reads.
  for (const [name, description] of [["pdf", "Merge PDFs. More details."], ["images", "Edit images."]]) {
    assert.ok(message.content.includes(`skill://${name}`), `${name} is named with its skill:// reference`);
    assert.ok(message.content.includes(description), `${name} carries its description`);
  }
  assert.doesNotMatch(message.content, /88|35|clef-flash/);
  assert.deepEqual(message.details, {
    judgeModel: "cloudflare-workers-ai/clef-flash",
    noneP: 0.04,
    skills: [
      { name: "pdf", ref: "skill://pdf", p: 0.88, description: "Merge PDFs. More details." },
      { name: "images", ref: `${filePath}:raw`, p: 0.35, description: "Edit images." },
    ],
  });
  const scored = hintMessage([{ skill: pdf, p: 0.875 }], true).message.content;
  assert.ok(scored.includes("88%") && scored.includes("skill://pdf"));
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

test("isValidSpanContext rejects empty, missing and all-zero NonRecordingSpan IDs", () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const spanId = "00f067aa0ba902b7";
  assert.equal(isValidSpanContext({ traceId: "00000000000000000000000000000000", spanId: "0000000000000000" }), false);
  assert.equal(isValidSpanContext({ traceId: "abcd1234", spanId: "00000000" }), false);
  // Each empty or missing ID must fail on its own, with the other ID independently valid.
  assert.equal(isValidSpanContext({ traceId: "", spanId }), false);
  assert.equal(isValidSpanContext({ traceId, spanId: "" }), false);
  assert.equal(isValidSpanContext({ spanId }), false);
  assert.equal(isValidSpanContext({ traceId }), false);
  assert.equal(isValidSpanContext(undefined), false);
  assert.equal(isValidSpanContext({ traceId, spanId }), true);
});

test("clipPrompt, shortenDescription, and failure tracker enforce boundaries", () => {
  const long = `${"a".repeat(2500)}MIDDLE${"b".repeat(1500)}`;
  assert.equal(clipPrompt(long).includes("MIDDLE"), false);
  // A cut that lands inside a character must not leave half of it: the judge service rejects the request.
  const emoji = String.fromCodePoint(0x1F600);
  const cut = buildRequest(`${"a".repeat(2499)}${emoji}${"b".repeat(1600)}`, [candidate("pdf")], `ctx ${emoji.slice(0, 1)}`);
  assert.equal(wellFormed(emoji), emoji);
  assert.doesNotMatch(cut.state.request, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  assert.equal(cut.state.context, "ctx \uFFFD");
  assert.equal(shortenDescription("x".repeat(400)), "x".repeat(400));
  assert.equal(shortenDescription("x".repeat(1200)), `${"x".repeat(999)}…`);
  // Runs of whitespace collapse, and a long description is cut at the last word boundary before the limit.
  assert.equal(shortenDescription("  Use   when\n\tneeded.  "), "Use when needed.");
  const worded = `${"word ".repeat(199)}tail-that-crosses-the-limit and more`;
  assert.equal(shortenDescription(worded), `${"word ".repeat(199).trimEnd()}…`);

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

test("resolveSkillReference picks the longest name the reference equals or starts with at a slash", () => {
  const names = new Set(["pdf", "docs", "docs/pdf"]);
  const lookup = candidate => names.has(candidate) ? candidate : undefined;
  assert.deepEqual(resolveSkillReference("pdf", lookup), { name: "pdf", rest: "" });
  assert.deepEqual(resolveSkillReference("pdf/forms.md", lookup), { name: "pdf", rest: "forms.md" });
  assert.deepEqual(resolveSkillReference("docs/pdf", lookup), { name: "docs/pdf", rest: "" });
  assert.deepEqual(resolveSkillReference("docs/pdf/a/b.md", lookup), { name: "docs/pdf", rest: "a/b.md" });
  assert.deepEqual(resolveSkillReference("docs/other.md", lookup), { name: "docs", rest: "other.md" });
  assert.deepEqual(resolveSkillReference("pdf/", lookup), { name: "pdf", rest: "" });
  assert.equal(resolveSkillReference("pdfs", lookup), undefined);
  assert.equal(resolveSkillReference("/pdf", lookup), undefined);
  assert.equal(resolveSkillReference("", lookup), undefined);
});
