// Parse labeller outputs, settle disagreements, write data/labels.jsonl (frozen answer key) and agreement stats.
import fs from "node:fs";
import { ROOT, readJsonl, writeJsonl } from "./lib.mjs";
export const LABELLERS = { ember: "meta_muse-ember-1.1", nemotron: "kilo_nvidia_nemotron-3.5-super-vl_free", deepseek: "opencode-go_deepseek-v4.1-flash" };
export function loadLabels() {
  const names = new Set(JSON.parse(fs.readFileSync(`${ROOT}/data/catalog.json`, "utf8")).map(s => s.name)); const out = {}; const bad = { unknownName: 0, unparsable: 0 };
  for (const [k, prefix] of Object.entries(LABELLERS)) {
    out[k] = new Map();
    for (const f of fs.readdirSync(`${ROOT}/data/label/out`).filter(f => f.startsWith(prefix + "__") && f.endsWith(".jsonl"))) {
      for (const line of fs.readFileSync(`${ROOT}/data/label/out/${f}`, "utf8").split("\n")) {
        const m = /\{.*\}/.exec(line); if (!m) continue; let o; try { o = JSON.parse(m[0]); } catch { bad.unparsable++; continue; } if (!o.id) continue;
        const clean = a => (Array.isArray(a) ? a : []).filter(n => { if (names.has(n)) return true; bad.unknownName++; return false; });
        out[k].set(o.id, { skills: new Set(clean(o.skills)), maybe: new Set(clean(o.maybe)) });
      }
    }
  }
  return { labels: out, bad };
}
if (process.argv[1].endsWith("labels.mjs")) {
  const cases = readJsonl(`${ROOT}/data/cases.jsonl`); const req = new Map(readJsonl(`${ROOT}/data/requests/6c32.jsonl`).map(r => [r.id, r]));
  const { labels, bad } = loadLabels(); const key = [];
  const cov = Object.fromEntries(Object.keys(labels).map(k => [k, [...labels[k].keys()].length]));
  for (const c of cases) {
    const universe = req.get(c.id).remaining; const per = {};
    for (const k of Object.keys(labels)) { const l = labels[k].get(c.id); per[k] = l ? { skills: [...l.skills].filter(n => universe.includes(n)), maybe: [...l.maybe].filter(n => universe.includes(n)) } : null; }
    const cls = {};
    for (const n of universe) {
      const have = Object.values(per).filter(Boolean); const clear = have.filter(l => l.skills.includes(n)).length; const may = have.filter(l => l.maybe.includes(n)).length;
      cls[n] = clear >= 2 ? "right" : clear === 0 && may <= 1 ? "wrong" : "arguable";
    }
    key.push({ id: c.id, kind: c.kind, heldOut: c.heldOut, universe, labels: per, cls, recordedPositives: c.recorded.positives, recordedContaminated: c.recorded.contaminated });
  }
  // A case a labeller did not answer would otherwise count as that labeller saying "no skill applies".
  const short = key.filter(k => Object.values(k.labels).some(l => !l)).length;
  if (short && !process.argv.includes("--allow-missing")) throw new Error(`${short} of ${key.length} cases are missing a labeller's answer; rerun the labellers, or pass --allow-missing to write the key anyway`);
  writeJsonl(`${ROOT}/data/labels.jsonl`, key); console.log(JSON.stringify({ coverage: cov, bad }));
}
