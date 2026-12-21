// Step 5: score every version against the frozen answer key (data/labels.jsonl) and the recorded behaviour. Writes data/results.json.
import fs from "node:fs";
import { ROOT, VERSIONS, readJsonl, loadBuild, catalogMap } from "./lib.mjs";
const key = readJsonl(`${ROOT}/data/labels.jsonl`); const cases = new Map(readJsonl(`${ROOT}/data/cases.jsonl`).map(c => [c.id, c]));
const catalog = catalogMap(); const tag = process.argv.find(a => a.startsWith("--tag="))?.split("=")[1] || "run1";
const GRID = Array.from({ length: 19 }, (_, i) => +(0.05 + i * 0.05).toFixed(2));
const fb = (tp, fn, fp, b = 0.5) => tp === 0 ? 0 : ((1 + b * b) * tp) / ((1 + b * b) * tp + b * b * fn + fp);
const mods = {}; const reqs = {}; const ans = {}; const cfgs = {};
for (const v of VERSIONS) {
  mods[v] = await loadBuild(v, "judge"); reqs[v] = new Map(readJsonl(`${ROOT}/data/requests/${v}.jsonl`).map(r => [r.id, r]));
  ans[v] = new Map(readJsonl(`${ROOT}/data/judge/${v}.${tag}.jsonl`).map(r => [r.id, r]));
}
// hinted names for (version, case, threshold); undefined when the judge produced nothing (live: no hint)
function hinted(v, id, t) {
  const a = ans[v].get(id); if (!a?.ok) return { failed: true, names: [] };
  const sl = reqs[v].get(id).shortlist.map(n => catalog.get(n));
  const r = mods[v].pick(a.answers, sl, t); return { failed: false, names: r.picked.map(p => p.skill.name), noneP: r.noneP, ranked: r.ranked?.map(x => [x.skill.name, x.p]) };
}
function tally(v, rows, tOf) {
  const t = { cases: rows.length, failed: 0, hints: 0, right: 0, wrong: 0, arguable: 0, redundant: 0, rightTotal: 0, rightHit: 0, missed: 0, casesWithRight: 0, casesWithRight2: 0, casesNoRight: 0, casesNoRightAllWrong: 0, casesHintedWhereNoRight: 0, casesAnyHint: 0, casesWithWrongHint: 0, casesAllRightHit: 0, recPos: 0, recPosHit: 0, recPosCases: 0 };
  for (const k of rows) {
    const h = hinted(v, k.id, tOf(k)); if (h.failed) t.failed++;
    const rights = Object.entries(k.cls).filter(([, c]) => c === "right").map(([n]) => n); const anyArg = Object.values(k.cls).includes("arguable");
    t.rightTotal += rights.length; if (rights.length) t.casesWithRight++; if (rights.length >= 2) t.casesWithRight2++; if (!rights.length) { t.casesNoRight++; if (!anyArg) t.casesNoRightAllWrong++; }
    if (h.names.length) t.casesAny = 0, t.casesAnyHint++;
    let wrongHere = 0;
    for (const n of h.names) { t.hints++; const c = k.cls[n]; if (c === "right") { t.right++; t.rightHit++; } else if (c === "wrong") { t.wrong++; wrongHere++; } else if (c === "arguable") t.arguable++; else t.redundant++; }
    if (wrongHere) t.casesWithWrongHint++; if (!rights.length && h.names.length) t.casesHintedWhereNoRight++;
    t.missed += rights.filter(n => !h.names.includes(n)).length; if (rights.length && rights.every(n => h.names.includes(n))) t.casesAllRightHit++;
    if (k.recordedPositives.length) { t.recPosCases++; for (const n of k.recordedPositives) { t.recPos++; if (h.names.includes(n)) t.recPosHit++; } }
  }
  const tp = t.right, fp = t.wrong, fn = t.missed; t.precision = tp + fp ? +(tp / (tp + fp)).toFixed(3) : null; t.recall = t.rightTotal ? +(tp / t.rightTotal).toFixed(3) : null; t.f05 = +fb(tp, fn, fp).toFixed(3); t.f1 = +fb(tp, fn, fp, 1).toFixed(3); t.net = tp - fp;
  return t;
}
const dev = key.filter(k => !k.heldOut), held = key.filter(k => k.heldOut); const by = (rows, kind) => rows.filter(k => k.kind === kind);
const defaults = v => ({ main: reqs[v].get(key.find(k => k.kind === "main").id).threshold, sub: reqs[v].get(key.find(k => k.kind === "sub").id).threshold });
const R = { grid: GRID, defaults: {}, fitted: {}, held: {}, all: {}, dev: {}, curves: {}, heldBy: {} };
for (const v of VERSIONS) {
  const d = defaults(v); R.defaults[v] = d; const at = (tm, ts) => k => k.kind === "main" ? tm : ts;
  // fit thresholds on dev only (F0.5 on right/wrong/missed; ties -> higher threshold)
  const fit = kind => { let best = { t: null, f: -1 }; const curve = []; for (const t of GRID) { const tt = tally(v, by(dev, kind), () => t); curve.push({ t, tp: tt.right, fp: tt.wrong, fn: tt.missed, f05: tt.f05 }); if (tt.f05 >= best.f) best = { t, f: tt.f05 }; } return { best, curve }; };
  const fm = fit("main"), fs_ = fit("sub"); R.curves[v] = { main: fm.curve, sub: fs_.curve };
  const devSubRight = by(dev, "sub").reduce((a, k) => a + Object.values(k.cls).filter(c => c === "right").length, 0);
  const tFit = { main: fm.best.t, sub: devSubRight >= 8 ? fs_.best.t : null, devSubRight };
  R.fitted[v] = tFit;
  R.held[v] = { default: tally(v, held, at(d.main, d.sub)), fitted: tally(v, held, at(tFit.main, tFit.sub ?? d.sub)) };
  R.all[v] = tally(v, key, at(d.main, d.sub)); R.dev[v] = tally(v, dev, at(d.main, d.sub));
  R.heldBy[v] = { main: tally(v, by(held, "main"), () => d.main), sub: tally(v, by(held, "sub"), () => d.sub) };
}
// labels-wide facts
const facts = (rows) => ({ cases: rows.length, withRight: rows.filter(k => Object.values(k.cls).includes("right")).length, withRight2: rows.filter(k => Object.values(k.cls).filter(c => c === "right").length >= 2).length, noRight: rows.filter(k => !Object.values(k.cls).includes("right")).length, noRightNoArguable: rows.filter(k => !Object.values(k.cls).some(c => c !== "wrong")).length, rightTotal: rows.reduce((a, k) => a + Object.values(k.cls).filter(c => c === "right").length, 0), recPosCases: rows.filter(k => k.recordedPositives.length).length });
R.facts = { all: facts(key), held: facts(held), dev: facts(dev) };
// paired bootstrap on held-out cases at default thresholds: net (right - wrong) and F0.5 difference vs 6c32
function rng(seed) { let s = seed; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32; }
const rand = rng(12345); const B = 2000; R.boot = {};
for (const v of VERSIONS) {
  const diffs = { net: [], f05: [] };
  for (let b = 0; b < B; b++) { const rows = Array.from({ length: held.length }, () => held[Math.floor(rand() * held.length)]); const d = defaults(v); const best = defaults("6c32"); const a = tally(v, rows, k => k.kind === "main" ? d.main : d.sub), c = tally("6c32", rows, k => k.kind === "main" ? best.main : best.sub); diffs.net.push(a.net - c.net); diffs.f05.push(a.f05 - c.f05); }
  const q = (arr, p) => arr.slice().sort((x, y) => x - y)[Math.floor(p * (arr.length - 1))];
  R.boot[v] = { netVs6c32: [q(diffs.net, .025), q(diffs.net, .5), q(diffs.net, .975)], f05Vs6c32: [+q(diffs.f05, .025).toFixed(3), +q(diffs.f05, .5).toFixed(3), +q(diffs.f05, .975).toFixed(3)] };
}
fs.writeFileSync(`${ROOT}/data/results.${tag}.json`, JSON.stringify(R, null, 1));
const row = (n, t) => `${n.padEnd(10)} cases=${t.cases} failed=${t.failed} hints=${t.hints} right=${t.right} wrong=${t.wrong} arguable=${t.arguable} missed=${t.missed} (rightTotal=${t.rightTotal}) P=${t.precision} R=${t.recall} F0.5=${t.f05} net=${t.net} recPos=${t.recPosHit}/${t.recPos}`;
console.log("FACTS", JSON.stringify(R.facts)); console.log("DEFAULTS", JSON.stringify(R.defaults)); console.log("FITTED(dev)", JSON.stringify(R.fitted));
for (const v of VERSIONS) console.log(row("held " + v, R.held[v].default)); for (const v of VERSIONS) console.log(row("heldFit " + v, R.held[v].fitted));
for (const v of VERSIONS) console.log(row("all " + v, R.all[v]));
console.log("BOOT", JSON.stringify(R.boot));
