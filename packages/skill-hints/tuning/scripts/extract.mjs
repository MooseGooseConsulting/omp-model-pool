// Step 1: mechanically index every real user prompt (main sessions) and every subagent task prompt, with recorded behaviour.
import fs from "node:fs"; import path from "node:path";
import { ROOT, SESSIONS, sha, readJsonl, writeJsonl, loadBuild, catalogMap, allCatalogNames, walk, textOf, trimEntry, skillReads, hintsIn } from "./lib.mjs";
const judge = await loadBuild("6c32", "judge"); const tr = await loadBuild("6c32", "transcript");
const catalog = catalogMap(); const known = allCatalogNames(); const hidden = new Set([...known].filter(n => !catalog.has(n)));
const rows = []; const stats = { files: 0, skippedTmp: 0 };
for (const proj of fs.readdirSync(SESSIONS)) {
  if (proj.includes("-tmp")) { stats.skippedTmp++; continue; }
  const pdir = path.join(SESSIONS, proj);
  for (const f of walk(pdir)) {
    stats.files++;
    const rel = path.relative(SESSIONS, f).replaceAll("\\", "/"); const isSub = path.dirname(f) !== pdir;
    const raw = readJsonl(f); const entries = raw.filter(e => e.id); if (!entries.length) continue;
    const cwd = raw.find(e => e.type === "session")?.cwd || "C:/";
    const byId = new Map(entries.map(e => [e.id, e])); const children = new Map();
    for (const e of entries) { if (!children.has(e.parentId)) children.set(e.parentId, []); children.get(e.parentId).push(e); }
    const isPrompt = e => e.type === "message" && e.message?.role === "user" && (isSub ? true : e.message.attribution === "user");
    const prompts = isSub ? [entries.find(isPrompt)].filter(Boolean) : entries.filter(isPrompt);
    for (const p of prompts) {
      const text = textOf(p.message.content).trim(); if (!text) continue;
      const chain = []; for (let c = p; c; c = byId.get(c.parentId)) chain.push(c); chain.reverse();
      const branch = chain.map(trimEntry);
      // window: descendants of p until the next user prompt
      const win = []; const stack = [...(children.get(p.id) || [])];
      while (stack.length) { const e = stack.shift(); if (!isSub && isPrompt(e)) continue; win.push(e); stack.unshift(...(children.get(e.id) || [])); }
      const wt = win.map(trimEntry);
      const skipReason = judge.invokedSkill(text) !== undefined ? "skill-invocation" : /^[\x21-\x7e]{1,16}$/.test(text) ? "short" : undefined;
      const scan = tr.scanTranscript(branch, catalog, cwd);
      const visible = new Set(scan.touches.filter(t => t.index >= scan.contextStart).map(t => t.name));
      const named = judge.namedSkillsInPrompt(text);
      const inContext = [...catalog.keys()].filter(n => visible.has(n) || named.has(n.toLowerCase()));
      const reads = skillReads(wt); const hintsWin = hintsIn(wt); const hintsBefore = new Set(hintsIn(branch).map(h => h.name));
      const positives = [], contaminated = [], hiddenReads = [], unknownReads = [];
      for (const r of reads) {
        const n = r.name;
        if (!catalog.has(n)) { (hidden.has(n) ? hiddenReads : unknownReads).push(n); continue; }
        if (inContext.includes(n)) continue;
        const hintedBeforeRead = hintsBefore.has(n) || hintsWin.some(h => h.name === n && h.index < r.index);
        (hintedBeforeRead ? contaminated : positives).push(n);
      }
      rows.push({ id: sha(rel + "|" + p.id), project: proj, kind: isSub ? "sub" : "main", file: rel, entryId: p.id, ts: p.timestamp || p.message.timestamp, promptChars: text.length, skipReason, branchLen: branch.length, inContext, positives: [...new Set(positives)], contaminated: [...new Set(contaminated)], hiddenReads: [...new Set(hiddenReads)], unknownReads: [...new Set(unknownReads)], hintsGiven: [...new Set(hintsWin.map(h => h.name))] });
    }
  }
}
writeJsonl(`${ROOT}/data/index.jsonl`, rows);
const c = (f) => rows.filter(f).length;
console.log(JSON.stringify({ ...stats, prompts: rows.length, main: c(r => r.kind === "main"), sub: c(r => r.kind === "sub"), eligible: c(r => !r.skipReason), positives: c(r => r.positives.length && !r.skipReason), positivesMain: c(r => r.positives.length && !r.skipReason && r.kind === "main"), positivesSub: c(r => r.positives.length && !r.skipReason && r.kind === "sub"), contaminated: c(r => r.contaminated.length), hiddenReadsOnly: c(r => r.hiddenReads.length && !r.positives.length), unknown: c(r => r.unknownReads.length), skillInvocation: c(r => r.skipReason === "skill-invocation") }));
