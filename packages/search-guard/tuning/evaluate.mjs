#!/usr/bin/env node
// Scores the built classifier against a file of labelled queries.
//
//   npm run build -w packages/search-guard
//   node packages/search-guard/tuning/evaluate.mjs <labels.jsonl> [--held-out] [--source <name>]
//
// Each line of the file is {"id", "profile": "exa"|"web", "query", "label": "good"|"lookup"|"mixed"|"bad"}.
// The guard's action is compared with the label: good and lookup should pass, mixed should get a
// note, bad should be stopped. --held-out scores only the 30% of queries no cut-off was chosen on.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { classifyQuery } from "../dist/classify.js";

const args = process.argv.slice(2);
const file = args.find(arg => !arg.startsWith("--") && args[args.indexOf(arg) - 1] !== "--source");
if (!file) {
  console.error("usage: evaluate.mjs <labels.jsonl> [--held-out] [--source <name>]");
  process.exit(2);
}
const source = args.includes("--source") ? args[args.indexOf("--source") + 1] : undefined;
const LABELS = ["good", "lookup", "mixed", "bad"];
/** What each wrong action costs. Stopping a good query is the worst mistake. */
const COST = {
  good: { pass: 0, note: 1, stop: 5 },
  lookup: { pass: 0, note: 1, stop: 4 },
  mixed: { pass: 1.5, note: 0, stop: 1 },
  bad: { pass: 3, note: 1, stop: 0 },
};
/** The split used when the cut-offs were chosen: a stable hash of the id, 30% held out. */
const heldOut = id => parseInt(createHash("sha1").update(`split:${id}`).digest("hex").slice(0, 8), 16) % 10 < 3;

let rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
rows = rows.filter(row => LABELS.includes(row.label) && typeof row.query === "string");
if (args.includes("--held-out")) rows = rows.filter(row => heldOut(String(row.id)));
if (source) rows = rows.filter(row => row.source === source);

const table = Object.fromEntries(LABELS.map(label => [label, { pass: 0, note: 0, stop: 0 }]));
let cost = 0;
for (const row of rows) {
  const { class: name } = classifyQuery(row.profile === "exa" ? "exa" : "web", row.query);
  // An Exa operator is stopped whatever the phrasing; the labels judge phrasing only, so score it as web text.
  const judged = name === "operator" ? classifyQuery("web", row.query).class : name;
  const action = judged === "keyword_list" || judged === "empty" ? "stop" : judged === "borderline" ? "note" : "pass";
  table[row.label][action]++;
  cost += COST[row.label][action];
}
console.log(`${rows.length} queries, cost per query ${(rows.length ? cost / rows.length : 0).toFixed(3)}`);
console.log("label    pass  note  stop");
for (const label of LABELS) {
  const { pass, note, stop } = table[label];
  console.log(`${label.padEnd(8)} ${String(pass).padStart(4)}  ${String(note).padStart(4)}  ${String(stop).padStart(4)}`);
}
