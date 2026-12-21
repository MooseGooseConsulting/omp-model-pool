// Fine threshold sweep (0.05..0.99 step 0.01) over all cases (exploratory, in-sample) + bootstrap over cases. Also checks run1 vs run2 for two versions.
import fs from "node:fs";
import { ROOT, VERSIONS, readJsonl, loadBuild, catalogMap } from "./lib.mjs";
const key = readJsonl(`${ROOT}/data/labels.jsonl`); const catalog = catalogMap(); const GRID = Array.from({ length: 95 }, (_, i) => +(0.05 + i * 0.01).toFixed(2));
const fb = (tp, fn, fp, b = 0.5) => tp ? ((1 + b * b) * tp) / ((1 + b * b) * tp + b * b * fn + fp) : 0;
const tag = process.argv.find(a => a.startsWith("--tag="))?.split("=")[1] || "run1"; const pre = {};
for (const v of VERSIONS) {
  const j = await loadBuild(v, "judge"); const req = new Map(readJsonl(`${ROOT}/data/requests/${v}.jsonl`).map(r => [r.id, r])); const ans = new Map(readJsonl(`${ROOT}/data/judge/${v}.${tag}.jsonl`).map(r => [r.id, r]));
  pre[v] = key.map(k => { const a = ans.get(k.id); const rights = Object.entries(k.cls).filter(([, c]) => c === "right").map(([n]) => n); const per = GRID.map(t => { if (!a?.ok) return [0, rights.length, 0]; const h = j.pick(a.answers, req.get(k.id).shortlist.map(n => catalog.get(n)), t).picked.map(x => x.skill.name); return [h.filter(n => k.cls[n] === "right").length, rights.filter(n => !h.includes(n)).length, h.filter(n => k.cls[n] === "wrong").length]; }); return { kind: k.kind, per }; });
}
const agg = (v, idx, ti) => idx.reduce((a, i) => { const x = pre[v][i].per[ti]; return [a[0] + x[0], a[1] + x[1], a[2] + x[2]]; }, [0, 0, 0]);
const all = key.map((_, i) => i); const best = (v, idx) => { let b = { f: -1 }; GRID.forEach((t, ti) => { const [tp, fn, fp] = agg(v, idx, ti); const f = fb(tp, fn, fp); if (f >= b.f) b = { f, t, tp, fn, fp }; }); return b; };
const res = {}; let s = 7; const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32; const B = 1000; const boots = Object.fromEntries(VERSIONS.map(v => [v, []]));
for (let b = 0; b < B; b++) { const idx = all.map(() => Math.floor(rnd() * all.length)); for (const v of VERSIONS) boots[v].push(best(v, idx).f); }
const q = (a, p) => a.slice().sort((x, y) => x - y)[Math.floor(p * (a.length - 1))];
for (const v of VERSIONS) {
  const b = best(v, all); const atR = target => { let r = null; GRID.forEach((t, ti) => { const [tp, fn, fp] = agg(v, all, ti); if (tp + fn && tp / (tp + fn) >= target) r = { t, P: +(tp / (tp + fp)).toFixed(2), tp, fp }; }); return r; }; const atP = target => { let r = null; GRID.forEach((t, ti) => { const [tp, fn, fp] = agg(v, all, ti); if (tp + fp && tp / (tp + fp) >= target) { const R = tp / (tp + fn); if (!r || R > r.R) r = { t, R: +R.toFixed(2), tp, fp }; } }); return r; };
  res[v] = { bestF05: { ...b, f: +b.f.toFixed(3) }, ci: [q(boots[v], .025), q(boots[v], .975)].map(x => +x.toFixed(3)), precisionAtRecall50: atR(0.5), precisionAtRecall70: atR(0.7), recallAtPrecision80: atP(0.8), recallAtPrecision90: atP(0.9) };
}
const dboot6 = {}; for (const v of VERSIONS) dboot6[v] = (() => { const d = boots[v].map((x, i) => x - boots["6c32"][i]); return [q(d, .025), q(d, .5), q(d, .975)].map(x => +x.toFixed(3)); })(); console.log("best-F0.5 difference vs 6c32:", JSON.stringify(dboot6));
const dboot = {}; for (const v of VERSIONS) dboot[v] = (() => { const d = boots[v].map((x, i) => x - boots.main[i]); return [q(d, .025), q(d, .5), q(d, .975)].map(x => +x.toFixed(3)); })();
fs.writeFileSync(`${ROOT}/data/operating.${tag}.json`, JSON.stringify({ res, dboot }, null, 1)); console.log(JSON.stringify(res, null, 0).replace(/\},"/g, "},\n\"")); console.log("best-F0.5 difference vs main (bootstrap 2.5/50/97.5):", JSON.stringify(dboot));
