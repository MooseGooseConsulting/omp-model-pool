#!/usr/bin/env node
// Merges the labels of two independent labellers, with a third deciding where they differ.
//
//   node consensus.mjs <queries.jsonl> <labels-a.tsv> <labels-b.tsv> [labels-third.tsv] [--out labels.jsonl]
//
// A label file has one line per query: the id, a tab, then good | lookup | mixed | bad.
// A query is labelled when two labellers gave it the same label. When three labellers gave three
// different labels it is labelled mixed: the guard then owes it a note, never a stop.
// Anything else is still open (two labels that differ, or a labeller gave no answer and the rest
// do not agree) and is written to adjudicate.txt for the labeller that has not answered yet.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const outFile = args.includes("--out") ? args[args.indexOf("--out") + 1] : "labels.jsonl";
const [queriesFile, fileA, fileB, fileThird] = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--out");
if (!queriesFile || !fileA || !fileB) {
  console.error("usage: consensus.mjs <queries.jsonl> <labels-a.tsv> <labels-b.tsv> [labels-third.tsv] [--out labels.jsonl]");
  process.exit(2);
}
const LABELS = ["good", "lookup", "mixed", "bad"];
const queries = new Map(readFileSync(queriesFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).map(row => [String(row.id), row]));
function readLabels(file) {
  const labels = new Map();
  if (!file || !existsSync(file)) return labels;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = /^(\S+)\s+(good|lookup|mixed|bad)\s*$/.exec(line.trim());
    if (match && queries.has(match[1])) labels.set(match[1], match[2]);
  }
  return labels;
}
const A = readLabels(fileA);
const B = readLabels(fileB);
const third = readLabels(fileThird);

const confusion = Object.fromEntries(LABELS.map(a => [a, Object.fromEntries(LABELS.map(b => [b, 0]))]));
let compared = 0;
let agreed = 0;
const labelled = [];
const open = [];
for (const [id, row] of queries) {
  const a = A.get(id);
  const b = B.get(id);
  const c = third.get(id);
  if (a && b) {
    compared++;
    confusion[a][b]++;
    if (a === b) agreed++;
  }
  const votes = [a, b, c].filter(Boolean);
  const majority = LABELS.find(candidate => votes.filter(vote => vote === candidate).length >= 2);
  // A missing answer is not a vote: one label, or two that differ, decides nothing.
  const label = majority ?? (votes.length === 3 ? "mixed" : undefined);
  if (label === undefined) {
    open.push(`${id}\t${String(row.query).replace(/\s+/g, " ").slice(0, 500)}`);
    continue;
  }
  labelled.push({ ...row, label, votes: `${a ?? "-"}/${b ?? "-"}/${c ?? "-"}` });
}
// Cohen's kappa: agreement beyond what the two labellers' label frequencies would give by chance.
let chance = 0;
for (const label of LABELS) {
  const rowTotal = LABELS.reduce((sum, other) => sum + confusion[label][other], 0);
  const columnTotal = LABELS.reduce((sum, other) => sum + confusion[other][label], 0);
  chance += compared ? (rowTotal / compared) * (columnTotal / compared) : 0;
}
const kappa = compared && chance < 1 ? (agreed / compared - chance) / (1 - chance) : 0;
writeFileSync(outFile, labelled.map(row => JSON.stringify(row)).join("\n") + (labelled.length ? "\n" : ""));
if (open.length) writeFileSync("adjudicate.txt", `${open.join("\n")}\n`);
console.log(`${queries.size} queries; both labellers on ${compared}; agreement ${(compared ? agreed / compared : 0).toFixed(3)}, kappa ${kappa.toFixed(3)}`);
console.log(`${labelled.length} labelled -> ${outFile}${open.length ? `; ${open.length} open -> adjudicate.txt` : ""}`);
