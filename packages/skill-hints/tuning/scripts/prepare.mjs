// Step 3: per version, build exactly what the live extension would send (shortlist, digest, request). Never printed.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { ROOT, VERSIONS, readJsonl, writeJsonl, loadBuild, catalogMap } from "./lib.mjs";
const cases = readJsonl(`${ROOT}/data/cases.jsonl`); const catalog = catalogMap();
fs.mkdirSync(`${ROOT}/data/requests`, { recursive: true });
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "sh-empty-")); // no config.json => each version's own defaults
const summary = {};
for (const v of VERSIONS) {
  const [judge, tr, dg, pf, cfgMod] = await Promise.all(["judge", "transcript", "digest", "prefilter", "config"].map(m => loadBuild(v, m)));
  const settings = cfgMod.createConfigReader(emptyDir).read();
  const out = []; let noCand = 0;
  for (const c of cases) {
    const scan = tr.scanTranscript(c.branch, catalog, c.cwd);
    const visible = new Set(scan.touches.filter(t => t.index >= scan.contextStart).map(t => t.name));
    const named = judge.namedSkillsInPrompt ? judge.namedSkillsInPrompt(c.text) : new Set();
    const inContext = [], remaining = [];
    for (const s of catalog.values()) (visible.has(s.name) || named.has(s.name.toLowerCase()) ? inContext : remaining).push(s);
    if (!remaining.length) { noCand++; out.push({ id: c.id, skip: "no-candidates", inContext }); continue; }
    const digest = settings.context ? (v === "main" ? dg.buildDigest(c.branch, scan.contextStart, c.text) : dg.buildDigest(c.branch, scan.contextStart, c.text, settings.contextMaxChars)) : undefined;
    const query = digest ? `${judge.clipPrompt(c.text)}\n${digest}` : judge.clipPrompt(c.text);
    const shortlist = settings.prefilterLimit > 0 ? pf.prefilterCandidates(query, remaining, settings.prefilterLimit).kept : remaining;
    const threshold = c.kind === "main" ? settings.threshold : settings.subagentThreshold;
    const request = judge.buildRequest(c.text, shortlist, digest);
    out.push({ id: c.id, inContext: inContext.map(s => s.name), remaining: remaining.map(s => s.name), shortlist: shortlist.map(s => s.name), digestChars: digest?.length ?? 0, threshold, request });
  }
  writeJsonl(`${ROOT}/data/requests/${v}.jsonl`, out);
  summary[v] = { threshold: settings.threshold, subThreshold: settings.subagentThreshold, prefilterLimit: settings.prefilterLimit, ctxMax: settings.contextMaxChars, noCand, meanShortlist: +(out.filter(o => o.shortlist).reduce((a, o) => a + o.shortlist.length, 0) / out.filter(o => o.shortlist).length).toFixed(2) };
}
console.log(JSON.stringify(summary, null, 1));
// shared case-level facts (candidate set identical across versions?)
const reqs = Object.fromEntries(VERSIONS.map(v => [v, readJsonl(`${ROOT}/data/requests/${v}.jsonl`)]));
let diffIn = 0, diffShort = 0; for (let i = 0; i < cases.length; i++) { const a = reqs.main[i], b = reqs["6c32"][i]; if (JSON.stringify(a.inContext) !== JSON.stringify(b.inContext)) diffIn++; if (JSON.stringify(a.shortlist) !== JSON.stringify(b.shortlist)) diffShort++; }
const dig = reqs["6c32"].filter(o => o.digestChars !== undefined).map(o => o.digestChars).sort((a, b) => a - b);
console.log({ diffInContext: diffIn, diffShortlist: diffShort, digestMedian: dig[dig.length >> 1], digestP90: dig[Math.floor(dig.length * .9)], digestMax: dig.at(-1), zeroDigest: dig.filter(x => x === 0).length });
