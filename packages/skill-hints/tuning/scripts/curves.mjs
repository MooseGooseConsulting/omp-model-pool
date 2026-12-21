// Threshold curves and threshold-free AUC (right vs wrong items; arguable excluded) per version, on dev / held-out / all, main prompts and subagent prompts.
import fs from "node:fs";
import { ROOT, VERSIONS, readJsonl, loadBuild, catalogMap } from "./lib.mjs";
const tag = process.argv.find(a => a.startsWith("--tag="))?.split("=")[1] || "run1";
const key = readJsonl(`${ROOT}/data/labels.jsonl`); const catalog = catalogMap(); const out = {};
const GRID = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.99];
for (const v of VERSIONS) {
  const j = await loadBuild(v, "judge"); const req = new Map(readJsonl(`${ROOT}/data/requests/${v}.jsonl`).map(r => [r.id, r])); const ans = new Map(readJsonl(`${ROOT}/data/judge/${v}.${tag}.jsonl`).map(r => [r.id, r]));
  // item score: the p that pick() reports for the skill (ranked)
  const items = []; const perT = {};
  for (const k of key) { const a = ans.get(k.id); if (!a?.ok) continue; const sl = req.get(k.id).shortlist.map(n => catalog.get(n)); const r = j.pick(a.answers, sl, 0.01);
    for (const { skill, p } of r.ranked) if (k.cls[skill.name] && k.cls[skill.name] !== "arguable") items.push({ id: k.id, kind: k.kind, held: k.heldOut, p, pos: k.cls[skill.name] === "right" });
    for (const t of GRID) { const h = j.pick(a.answers, sl, t).picked.map(x => x.skill.name); (perT[t] ??= []).push({ kind: k.kind, held: k.heldOut, h, k }); } }
  const auc = rows => { const pos = rows.filter(r => r.pos), neg = rows.filter(r => !r.pos); if (!pos.length || !neg.length) return null; let s = 0; for (const a of pos) for (const b of neg) s += a.p > b.p ? 1 : a.p === b.p ? 0.5 : 0; return +(s / (pos.length * neg.length)).toFixed(3); };
  const sel = (f) => items.filter(f);
  out[v] = { auc: { all: auc(items), dev: auc(sel(r => !r.held)), held: auc(sel(r => r.held)), main: auc(sel(r => r.kind === "main")), sub: auc(sel(r => r.kind === "sub")) }, n: { pos: items.filter(r => r.pos).length, neg: items.filter(r => !r.pos).length }, curve: {} };
  for (const t of GRID) { const c = {}; for (const [name, f] of Object.entries({ all: () => true, main: r => r.kind === "main", sub: r => r.kind === "sub" })) { let tp = 0, fp = 0, fn = 0, arg = 0; for (const r of perT[t].filter(f)) { for (const n of r.h) { const c2 = r.k.cls[n]; if (c2 === "right") tp++; else if (c2 === "wrong") fp++; else arg++; } fn += Object.entries(r.k.cls).filter(([n, c2]) => c2 === "right" && !r.h.includes(n)).length; } c[name] = { tp, fp, fn, arg, p: tp + fp ? +(tp / (tp + fp)).toFixed(2) : null, r: tp + fn ? +(tp / (tp + fn)).toFixed(2) : null }; } out[v].curve[t] = c; }
}
fs.writeFileSync(`${ROOT}/data/curves.${tag}.json`, JSON.stringify(out, null, 1));
for (const v of VERSIONS) { console.log(v, JSON.stringify(out[v].auc), JSON.stringify(out[v].n)); for (const t of GRID) { const c = out[v].curve[t].all; console.log("  t=" + t, `tp=${c.tp} fp=${c.fp} fn=${c.fn} arg=${c.arg} P=${c.p} R=${c.r}`, "| main", `tp=${out[v].curve[t].main.tp} fp=${out[v].curve[t].main.fp}`, "| sub", `tp=${out[v].curve[t].sub.tp} fp=${out[v].curve[t].sub.fp}`); } }
