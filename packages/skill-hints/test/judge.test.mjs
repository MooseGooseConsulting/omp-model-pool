import assert from "node:assert/strict";
import test from "node:test";
import { buildRequest, hintMessage, invokedSkill, pick } from "../dist/judge.js";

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

test("pick ranks by probability, applies an inclusive threshold, and caps hints at three", () => {
  const candidates = ["low", "boundary", "best", "noAnswer", "third", "second"].map(name => candidate(name));
  const answers = { low: answer(0.499), boundary: answer(0.5), best: answer(0.9), third: answer(0.6), second: answer(0.8) };
  const names = rows => rows.map(({ skill }) => skill.name);
  const { ranked, picked } = pick(answers, candidates);
  assert.deepEqual(names(ranked), ["best", "second", "third", "boundary", "low"]);
  assert.deepEqual(names(picked), ["best", "second", "third"]);
  assert.deepEqual(names(pick({ low: answers.low, boundary: answers.boundary }, candidates).picked), ["boundary"]);
});

test("hint includes the full description and the exact load reference", () => {
  const description = `${"A detailed explanation. ".repeat(30)}Final usage condition.`;
  const skill = candidate("pdf", description);
  const { message } = hintMessage([{ skill, p: 0.875 }]);
  assert.ok(message.content.includes(`${description}\n  Load with: read skill://pdf`));
  assert.deepEqual(message.details.skills, [{ name: "pdf", ref: "skill://pdf", p: 0.88 }]);
  assert.equal(hintMessage([]), undefined);
});
