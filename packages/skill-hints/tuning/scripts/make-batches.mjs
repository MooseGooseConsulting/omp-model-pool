// Build labeller batches (conversation digest + newest message). Content stays under data/.
import fs from "node:fs";
import { ROOT, readJsonl, loadBuild } from "./lib.mjs";
const cases = readJsonl(`${ROOT}/data/cases.jsonl`); const reqs = new Map(readJsonl(`${ROOT}/data/requests/6c32.jsonl`).map(r => [r.id, r]));
const judge = await loadBuild("6c32", "judge"); const dg = await loadBuild("6c32", "digest"); const tr = await loadBuild("6c32", "transcript");
const catalog = new Map(JSON.parse(fs.readFileSync(`${ROOT}/data/catalog.json`, "utf8")).map(s => [s.name, { ...s, ref: "x" }]));
const BATCH = Number(process.argv[2] || 4);
fs.rmSync(`${ROOT}/data/label/batches`, { recursive: true, force: true }); fs.mkdirSync(`${ROOT}/data/label/batches`, { recursive: true });
const rendered = cases.map(c => {
  const scan = tr.scanTranscript(c.branch, catalog, c.cwd);
  const digest = dg.buildDigest(c.branch, scan.contextStart, c.text, 12000);
  return `=== CASE ${c.id} ===\nConversation before the newest message:\n${digest ?? "(none: the newest message opens the conversation)"}\n\nNewest user message:\n${judge.clipPrompt(c.text)}\n=== END CASE ${c.id} ===\n`;
});
let n = 0; for (let i = 0; i < cases.length; i += BATCH) { fs.writeFileSync(`${ROOT}/data/label/batches/b${String(n++).padStart(3, "0")}.txt`, "Label each of the following cases.\n\n" + rendered.slice(i, i + BATCH).join("\n")); }
const sizes = fs.readdirSync(`${ROOT}/data/label/batches`).map(f => fs.statSync(`${ROOT}/data/label/batches/${f}`).size);
console.log({ batches: n, maxChars: Math.max(...sizes), meanChars: Math.round(sizes.reduce((a, b) => a + b) / sizes.length) });
