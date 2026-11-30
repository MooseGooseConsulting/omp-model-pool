import assert from "node:assert/strict";
import test from "node:test";
import { buildRequest, hintMessage, pick } from "../dist/judge.js";

function candidate(name, description = `Instructions for ${name}`) {
  return { name, description, filePath: `/skills/${name}/SKILL.md`, ref: `skill://${name}` };
}

function answer(noul) {
  return { type: "noul", noul };
}

test("buildRequest truncates only the prompt, not the skill descriptions", () => {
  const description = "description ".repeat(400);
  const { state, questions } = buildRequest("a".repeat(4000) + "omitted", [candidate("pdf", description)]);
  assert.equal(state.request, "a".repeat(4000));
  assert.equal(state.skills.pdf, description);
  assert.match(questions.pdf.instructions, /`skills\.pdf`.*`request`/);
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
