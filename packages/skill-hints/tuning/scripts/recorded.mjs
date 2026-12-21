// Source (a): recall on recorded behaviour (skill read, never hinted before), and per-kind tallies at default / label-fitted thresholds. All 269 cases, plus held-out only.
import { ROOT, VERSIONS, readJsonl, loadBuild, catalogMap } from "./lib.mjs";
const key = readJsonl(`${ROOT}/data/labels.jsonl`); const catalog = catalogMap(); const op = JSON.parse(await import("node:fs").then(f => f.readFileSync(`${ROOT}/data/operating.run1.json`, "utf8"))).res;
for (const v of VERSIONS) {
  const j = await loadBuild(v, "judge"); const req = new Map(readJsonl(`${ROOT}/data/requests/${v}.jsonl`).map(r => [r.id, r])); const ans = new Map(readJsonl(`${ROOT}/data/judge/${v}.run1.jsonl`).map(r => [r.id, r]));
  const dflt = { main: req.get(key.find(k => k.kind === "main").id).threshold, sub: req.get(key.find(k => k.kind === "sub").id).threshold };
  for (const [label, tf] of [["default", k => dflt[k.kind]], ["labelBestT", () => op[v].bestF05.t]]) {
    const o = { hints: 0, hintsMain: 0, hintsSub: 0, recPos: 0, recHit: 0, recPosMain: 0, recHitMain: 0, recPosSub: 0, recHitSub: 0, hintedThenCaseHasRecPos: 0, casesWithAnyHint: 0, hintedSkillIsRecorded: 0 };
    for (const k of key) { const a = ans.get(k.id); const h = a?.ok ? j.pick(a.answers, req.get(k.id).shortlist.map(n => catalog.get(n)), tf(k)).picked.map(x => x.skill.name) : [];
      o.hints += h.length; if (k.kind === "main") o.hintsMain += h.length; else o.hintsSub += h.length; if (h.length) o.casesWithAnyHint++;
      for (const n of k.recordedPositives) { o.recPos++; const hit = h.includes(n); if (hit) o.recHit++; if (k.kind === "main") { o.recPosMain++; if (hit) o.recHitMain++; } else { o.recPosSub++; if (hit) o.recHitSub++; } }
      for (const n of h) if (k.recordedPositives.includes(n)) o.hintedSkillIsRecorded++; }
    console.log(v.padEnd(5), label.padEnd(10), JSON.stringify(o)); }
}
