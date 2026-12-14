import assert from "node:assert/strict";
import test from "node:test";
import { prefilterCandidates } from "../dist/prefilter.js";

function candidate(name, description) {
  return { name, description, filePath: `/skills/${name}/SKILL.md`, ref: `skill://${name}` };
}

function catalog() {
  return [
    candidate("pdf", "Merge, split and sign PDF documents."),
    candidate("images", "Crop, resize and convert images."),
    candidate("spreadsheets", "Build spreadsheet formulas and charts."),
    candidate("notes", "Take timestamped meeting notes and summaries."),
  ];
}

const keptNames = kept => kept.map(({ name }) => name);
const scoreNames = scores => scores.map(({ skill }) => skill.name);

test("prefilter ranks the matching skill first and scores every candidate", () => {
  const candidates = catalog();
  const { kept, scores } = prefilterCandidates("merge pdf documents sign", candidates, 2);
  assert.deepEqual(keptNames(kept), ["pdf"]);
  assert.deepEqual(scoreNames(scores)[0], "pdf");
  assert.ok(scores[0].score > scores[1].score);
  assert.deepEqual(new Set(scoreNames(scores)), new Set(keptNames(candidates)));
  const values = scores.map(({ score }) => score);
  assert.deepEqual(values, [...values].sort((a, b) => b - a));
});

test("prefilter keeps only positive-score candidates when truncating to the limit", () => {
  const { kept } = prefilterCandidates("merge pdf documents sign", catalog(), 3);
  assert.deepEqual(keptNames(kept), ["pdf"]);
});

test("prefilter weights skill-name terms above description-only matches", () => {
  const candidates = [
    candidate("pdf-tools", "Utilities."),
    candidate("signing", "Sign a pdf document carefully and thoroughly every day."),
    candidate("notes", "Take meeting notes."),
  ];
  const { kept, scores } = prefilterCandidates("pdf", candidates, 1);
  assert.deepEqual(scoreNames(scores), ["pdf-tools", "signing", "notes"]);
  assert.deepEqual(keptNames(kept), ["pdf-tools"]);
});

test("prefilter retains an exactly named skill over stronger description matches", () => {
  const candidates = [
    candidate("transcripts", "Timestamped meeting notes and summaries."),
    candidate("pdf-tools", "Utilities for documents."),
    candidate("images", "Crop and resize images."),
    candidate("spreadsheets", "Build spreadsheet formulas and charts."),
  ];
  const hyphenated = prefilterCandidates("Use pdf-tools to summarize timestamped meeting notes summaries", candidates, 1);
  assert.deepEqual(keptNames(hyphenated.kept), ["pdf-tools"]);
  const spaced = prefilterCandidates("I need pdf tools for this job", candidates, 1);
  assert.deepEqual(keptNames(spaced.kept), ["pdf-tools"]);
});

test("prefilter breaks score ties by original catalog order", () => {
  const candidates = [
    candidate("first", "Merge PDF documents."),
    candidate("second", "Merge PDF documents."),
    candidate("third", "Crop images."),
  ];
  const { kept, scores } = prefilterCandidates("merge pdf documents", candidates, 2);
  assert.equal(scores[0].score, scores[1].score);
  assert.deepEqual(scoreNames(scores), ["first", "second", "third"]);
  assert.deepEqual(keptNames(kept), ["first", "second"]);
});

test("prefilter keeps the whole catalog when the query has no lexical overlap", () => {
  const candidates = catalog();
  const { kept, scores } = prefilterCandidates("quantum chromodynamics lecture", candidates, 1);
  assert.deepEqual(keptNames(kept), keptNames(candidates));
  assert.ok(scores.every(({ score }) => score === 0));
  assert.deepEqual(keptNames(prefilterCandidates("", candidates, 2).kept), keptNames(candidates));
});

test("prefilter with limit <= 0 keeps every candidate in original order", () => {
  const candidates = [
    candidate("notes", "Take timestamped meeting notes and summaries."),
    candidate("images", "Crop, resize and convert images."),
    candidate("pdf", "Merge, split and sign PDF documents."),
    candidate("spreadsheets", "Build spreadsheet formulas and charts."),
  ];
  for (const limit of [0, -3]) {
    const { kept, scores } = prefilterCandidates("merge pdf documents", candidates, limit);
    assert.deepEqual(keptNames(kept), keptNames(candidates));
    assert.equal(scoreNames(scores)[0], "pdf");
  }
});

test("prefilter keeps a catalog at or under the limit in original order", () => {
  const candidates = [
    candidate("images", "Crop, resize and convert images."),
    candidate("pdf", "Merge, split and sign PDF documents."),
  ];
  const { kept, scores } = prefilterCandidates("merge pdf documents", candidates, 2);
  assert.deepEqual(keptNames(kept), ["images", "pdf"]);
  assert.equal(scoreNames(scores)[0], "pdf");
  assert.deepEqual(keptNames(prefilterCandidates("merge pdf documents", candidates, 12).kept), ["images", "pdf"]);
});

test("tokenization splits camelCase skill names and normalizes plural query terms", () => {
  const camelCatalog = [
    candidate("window-tools", "Resize windows and arrange panes."),
    candidate("imageResizer", "Resize pictures quickly."),
    candidate("notes", "Take meeting notes."),
  ];
  assert.deepEqual(keptNames(prefilterCandidates("image", camelCatalog, 1).kept), ["imageResizer"]);

  const signingCatalog = [
    candidate("signing", "Sign one document."),
    candidate("contract-tools", "Sign contracts."),
  ];
  const { kept, scores } = prefilterCandidates("sign documents", signingCatalog, 1);
  assert.deepEqual(scoreNames(scores), ["signing", "contract-tools"]);
  assert.deepEqual(keptNames(kept), ["signing"]);
});

test("prefilter matches plural acronym query terms against singular acronym skills", () => {
  const fillers = Array.from({ length: 11 }, (_, i) => candidate(`filler-${i}`, `Unrelated topic ${i}.`));
  const catalog = [candidate("csv", "Merge tabular data."), candidate("pdf", "Use for any PDF task."), ...fillers];
  const { kept } = prefilterCandidates("Merge these PDFs please", catalog, 12);
  assert.ok(keptNames(kept).includes("pdf"), "plural acronym PDFs must match the pdf skill");
});

test("prefilter does not reduce the mass noun news to new", () => {
  const catalog = [candidate("news", "Daily headlines digest."), candidate("notes", "Take meeting notes.")];
  const newScores = prefilterCandidates("something new", catalog, 0).scores;
  assert.equal(newScores.find(({ skill }) => skill.name === "news")?.score, 0, "a prompt about something new must not match the news skill");
  const newsScores = prefilterCandidates("latest news headlines", catalog, 0).scores;
  assert.ok(
    (newsScores.find(({ skill }) => skill.name === "news")?.score ?? 0) > 0,
    "a prompt about news must still match the news skill",
  );
});

test("prefilter handles an empty catalog", () => {
  assert.deepEqual(prefilterCandidates("anything", [], 3), { kept: [], scores: [] });
});

test("a skill named in the prompt survives the shortlist whatever its capitalization", () => {
  const candidates = [
    candidate("openai", "Call hosted language models."),
    candidate("billing", "Explain usage, invoices and API pricing for API accounts."),
    candidate("vendor-compare", "Compare API pricing and usage tiers across API vendors."),
  ];
  // "OpenAI" splits into "open" + "ai"; the skill name does not.
  assert.deepEqual(keptNames(prefilterCandidates("How does OpenAI API pricing and usage work?", candidates, 1).kept), ["openai"]);
  assert.deepEqual(keptNames(prefilterCandidates("How does open ai API pricing and usage work?", candidates, 1).kept), ["openai"]);
  // A name is still not matched by an unrelated word that merely starts the same way.
  assert.notDeepEqual(keptNames(prefilterCandidates("How does opening an API pricing and usage page work?", candidates, 1).kept), ["openai"]);
});

test("a skill name inside an unspaced phrase is found", () => {
  const candidates = [
    candidate("要約", "Summarize a document."),
    candidate("翻訳", "この文書 の 翻訳 と 校正 を 行う 文書 文書"),
    candidate("校正", "この文書 を 校正 する 文書 文書"),
  ];
  assert.deepEqual(keptNames(prefilterCandidates("この文書を要約してください", candidates, 1).kept), ["要約"]);
});
