// Step 2: choose the case set mechanically (fixed seed = sha1 order), rebuild branches, mark held-out split.
import fs from "node:fs"; import path from "node:path";
import { ROOT, SESSIONS, sha, heldOut, readJsonl, writeJsonl, catalogMap, textOf, trimEntry } from "./lib.mjs";
const rows = readJsonl(`${ROOT}/data/index.jsonl`); const catalog = catalogMap(); const N = catalog.size;
const order = r => sha("sel:" + r.id, 12);
const elig = rows.filter(r => !r.skipReason && N - r.inContext.length > 0).sort((a, b) => order(a).localeCompare(order(b)));
const mainPos = elig.filter(r => r.kind === "main" && r.positives.length);
const mainOther = elig.filter(r => r.kind === "main" && !r.positives.length).slice(0, 170);
// subagents: round-robin over skills so one skill (research) cannot take over
const subPosPool = elig.filter(r => r.kind === "sub" && r.positives.length); const perSkill = {}; const subPos = [];
for (const r of subPosPool) { const k = r.positives[0]; perSkill[k] = (perSkill[k] || 0) + 1; if (perSkill[k] <= 8) subPos.push(r); }
const subOther = elig.filter(r => r.kind === "sub" && !r.positives.length).slice(0, 30);
const picked = [...mainPos, ...mainOther, ...subPos.slice(0, 30), ...subOther];
const byFile = new Map(); for (const r of picked) { if (!byFile.has(r.file)) byFile.set(r.file, []); byFile.get(r.file).push(r); }
const cases = [];
for (const [rel, rs] of byFile) {
  const raw = readJsonl(path.join(SESSIONS, rel)); const entries = raw.filter(e => e.id); const cwd = raw.find(e => e.type === "session")?.cwd || "C:/"; const byId = new Map(entries.map(e => [e.id, e]));
  for (const r of rs) {
    const p = byId.get(r.entryId); const chain = []; for (let c = p; c; c = byId.get(c.parentId)) chain.push(c); chain.reverse();
    cases.push({ id: r.id, kind: r.kind, project: r.project, ts: r.ts, cwd, text: textOf(p.message.content).trim(), branch: chain.map(trimEntry), heldOut: heldOut(r.id), recorded: { positives: r.positives, contaminated: r.contaminated, hiddenReads: r.hiddenReads, unknownReads: r.unknownReads, hintsGiven: r.hintsGiven }, inContext: r.inContext });
  }
}
cases.sort((a, b) => a.id.localeCompare(b.id));
writeJsonl(`${ROOT}/data/cases.jsonl`, cases);
const c = f => cases.filter(f).length;
console.log(JSON.stringify({ total: cases.length, main: c(x => x.kind === "main"), sub: c(x => x.kind === "sub"), heldOut: c(x => x.heldOut), heldOutPositives: c(x => x.heldOut && x.recorded.positives.length), positives: c(x => x.recorded.positives.length), mainPos: mainPos.length, projects: new Set(cases.map(x => x.project)).size, subPerSkill: perSkill }));
