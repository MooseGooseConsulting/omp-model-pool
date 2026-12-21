import { ROOT, VERSIONS, readJsonl, loadBuild, catalogMap } from "./lib.mjs";
const key = readJsonl(`${ROOT}/data/labels.jsonl`); const catalog = catalogMap(); const op = JSON.parse((await import("node:fs")).readFileSync(`${ROOT}/data/operating.run1.json`, "utf8")).res;
for (const v of VERSIONS) { const j = await loadBuild(v, "judge"); const req = new Map(readJsonl(`${ROOT}/data/requests/${v}.jsonl`).map(r => [r.id, r])); const ans = new Map(readJsonl(`${ROOT}/data/judge/${v}.run1.jsonl`).map(r => [r.id, r]));
  const dflt = k => req.get(k.id).threshold; const tally = {}; let multi = 0, twoRightCaseHit = 0;
  for (const k of key) { const a = ans.get(k.id); if (!a?.ok) continue; const h = j.pick(a.answers, req.get(k.id).shortlist.map(n => catalog.get(n)), dflt(k)).picked.map(x => x.skill.name); if (h.length > 1) multi++; for (const n of h) { const c = k.cls[n]; (tally[n] ??= { right: 0, wrong: 0, arg: 0 })[c === "right" ? "right" : c === "wrong" ? "wrong" : "arg"]++; } }
  console.log(v, "casesWithMultipleHints", multi, JSON.stringify(tally)); }
const nc = key.filter(k => k.kind === "main" && !Object.values(k.cls).some(c => c !== "wrong")); console.log("main cases where every skill is clearly wrong:", nc.length);
