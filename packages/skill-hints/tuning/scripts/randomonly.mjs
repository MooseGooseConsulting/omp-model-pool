import { ROOT, VERSIONS, readJsonl, loadBuild, catalogMap } from "./lib.mjs";
const key = readJsonl(`${ROOT}/data/labels.jsonl`); const catalog = catalogMap();
const rows = key.filter(k => k.kind === "main" && !k.recordedPositives.length);
console.log("random main prompts (no recorded skill read):", rows.length, "with label-right:", rows.filter(k => Object.values(k.cls).includes("right")).length);
for (const v of VERSIONS) { const j = await loadBuild(v, "judge"); const req = new Map(readJsonl(`${ROOT}/data/requests/${v}.jsonl`).map(r => [r.id, r])); const ans = new Map(readJsonl(`${ROOT}/data/judge/${v}.run1.jsonl`).map(r => [r.id, r])); let hints = 0, right = 0, wrong = 0, arg = 0, casesHint = 0;
  for (const k of rows) { const a = ans.get(k.id); const h = a?.ok ? j.pick(a.answers, req.get(k.id).shortlist.map(n => catalog.get(n)), req.get(k.id).threshold).picked.map(x => x.skill.name) : []; if (h.length) casesHint++; for (const n of h) { hints++; const c = k.cls[n]; if (c === "right") right++; else if (c === "wrong") wrong++; else arg++; } }
  console.log(v.padEnd(5), JSON.stringify({ hints, right, wrong, arg, casesHint, perCaseHintRate: +(casesHint / rows.length).toFixed(2) })); }
