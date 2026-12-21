import { ROOT, readJsonl } from "./lib.mjs";
const key = readJsonl(`${ROOT}/data/labels.jsonl`); const L = ["ember", "nemotron", "deepseek"];
const items = (mode) => key.flatMap(k => k.universe.map(n => ({ k, n, v: Object.fromEntries(L.map(l => [l, k.labels[l] ? (k.labels[l].skills.includes(n) || (mode === "incl" && k.labels[l].maybe.includes(n))) : false])) })));
const kappa = (a, b, rows) => { let n = rows.length, both = 0, ca = 0, cb = 0; for (const r of rows) { if (r.v[a]) ca++; if (r.v[b]) cb++; if (r.v[a] && r.v[b]) both++; } const po = rows.filter(r => r.v[a] === r.v[b]).length / n, pe = (ca / n) * (cb / n) + (1 - ca / n) * (1 - cb / n); return { kappa: +((po - pe) / (1 - pe)).toFixed(3), both, ca, cb }; };
for (const mode of ["strict", "incl"]) { const rows = items(mode); console.log(mode, "items", rows.length); for (const [a, b] of [["ember", "nemotron"], ["ember", "deepseek"], ["nemotron", "deepseek"]]) console.log(" ", a, b, JSON.stringify(kappa(a, b, rows))); console.log("  votes dist (0..3):", [0, 1, 2, 3].map(c => rows.filter(r => L.filter(l => r.v[l]).length === c).length).join(" ")); }
const cls = {}; for (const k of key) for (const c of Object.values(k.cls)) cls[c] = (cls[c] || 0) + 1; console.log("class counts", cls);
const per = {}; for (const l of L) per[l] = key.reduce((a, k) => a + (k.labels[l]?.skills.length || 0), 0); console.log("clear labels per labeller", per);
// label vs recorded behaviour
let rp = 0, rpRight = 0, rpArg = 0, rpWrong = 0, rpAny = 0; const rows2 = []; for (const k of key) for (const n of k.recordedPositives) { rp++; const c = k.cls[n]; if (c === "right") rpRight++; else if (c === "arguable") rpArg++; else if (c === "wrong") rpWrong++; const votes = L.filter(l => k.labels[l]?.skills.includes(n)).length; if (votes > 0) rpAny++; }
console.log("recorded positives", rp, "labelRight", rpRight, "arguable", rpArg, "wrong", rpWrong, "atLeastOneLabellerClear", rpAny);
const byKind = (kind) => { let rp = 0, r = 0, a = 0, w = 0; for (const k of key.filter(x => x.kind === kind)) for (const n of k.recordedPositives) { rp++; const c = k.cls[n]; if (c === "right") r++; else if (c === "arguable") a++; else w++; } return { rp, right: r, arguable: a, wrong: w }; };
console.log("main", JSON.stringify(byKind("main")), "sub", JSON.stringify(byKind("sub")));
// among label-right items, how many recorded
let lr = 0, lrRec = 0; for (const k of key) for (const [n, c] of Object.entries(k.cls)) if (c === "right") { lr++; if (k.recordedPositives.includes(n)) lrRec++; } console.log("label-right items", lr, "of which recorded", lrRec);
// cases with a recorded positive vs not: label right rate
const pc = key.filter(k => k.recordedPositives.length), nc = key.filter(k => !k.recordedPositives.length); const hasR = k => Object.values(k.cls).includes("right"); console.log("cases w/ recorded positive having any label-right", pc.filter(hasR).length + "/" + pc.length, " others", nc.filter(hasR).length + "/" + nc.length);
const hist = {}; for (const k of key) { const n = Object.values(k.cls).filter(c => c === "right").length; hist[n] = (hist[n] || 0) + 1; } console.log("right-per-case histogram", hist);
const bySkill = {}; for (const k of key) for (const [n, c] of Object.entries(k.cls)) if (c === "right") bySkill[n] = (bySkill[n] || 0) + 1; console.log("right by skill", JSON.stringify(bySkill));
