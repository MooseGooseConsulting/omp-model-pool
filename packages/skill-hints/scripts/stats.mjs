#!/usr/bin/env node
/**
 * Local summary of ~/.omp/agent/skill-hints/hints.log:
 *   node packages/skill-hints/scripts/stats.mjs [--days 7] [--log /path/to/hints.log] [--json]
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function parseArgs(argv) {
  let days;
  let logPath = path.join(os.homedir(), ".omp", "agent", "skill-hints", "hints.log");
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--days" && argv[i + 1]) days = Number(argv[++i]);
    else if (arg === "--log" && argv[i + 1]) logPath = argv[++i];
    else if (arg === "--json") json = true;
  }
  return { days, logPath, json };
}

export function summarizeHintsLog(text, cutoffMs = 0) {
  const judgesById = new Map();
  // Log lines written before `judgeId`/`wasHinted` existed: fall back to "was this skill hinted earlier
  // to the same agent in the same session".
  const hintedByAgent = new Map();
  const agentKey = entry => `${entry.session ?? ""}:${entry.agent?.id ?? ""}`;
  let judged = 0;
  let hintedTurns = 0;
  let totalHints = 0;
  let skipped = 0;
  let failed = 0;
  let followed = 0;
  let missed = 0;
  let noneSum = 0;
  let noneCount = 0;
  const bySkill = new Map();
  const ensure = name => {
    let row = bySkill.get(name);
    if (!row) {
      row = { hinted: 0, followed: 0, missed: 0 };
      bySkill.set(name, row);
    }
    return row;
  };
  const countedFollow = new Set();

  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    const ts = Date.parse(entry.t ?? entry.ts ?? "");
    if (cutoffMs && Number.isFinite(ts) && ts < cutoffMs) continue;

    if (entry.event === "judge") {
      judged++;
      const hinted = Array.isArray(entry.hinted) ? entry.hinted : [];
      if (hinted.length) hintedTurns++;
      totalHints += hinted.length;
      if (typeof entry.noneP === "number" && Number.isFinite(entry.noneP)) {
        noneSum += entry.noneP;
        noneCount++;
      }
      for (const name of hinted) ensure(name).hinted++;
      if (entry.judgeId) judgesById.set(entry.judgeId, new Set(hinted));
      if (hinted.length) {
        const seen = hintedByAgent.get(agentKey(entry)) ?? new Set();
        for (const name of hinted) seen.add(name);
        hintedByAgent.set(agentKey(entry), seen);
      }
    } else if (entry.event === "load" && typeof entry.name === "string") {
      const name = entry.name;
      const hintedSet = entry.judgeId ? judgesById.get(entry.judgeId) : undefined;
      // A read whose judgment is outside the window (or rotated out of the log) belongs to neither count.
      if (entry.judgeId && !hintedSet) continue;
      const wasHinted = typeof entry.wasHinted === "boolean"
        ? entry.wasHinted
        : hintedSet?.has(name) ?? hintedByAgent.get(agentKey(entry))?.has(name) ?? false;
      if (wasHinted) {
        const key = `${entry.judgeId ?? entry.session ?? ""}:${name}`;
        if (!countedFollow.has(key)) {
          countedFollow.add(key);
          followed++;
          ensure(name).followed++;
        }
      } else {
        missed++;
        ensure(name).missed++;
      }
    } else if (entry.event === "skip") {
      skipped++;
    } else if (entry.event === "judge-failed") {
      failed++;
    }
  }

  const skills = [...bySkill.entries()]
    .map(([name, s]) => ({
      name,
      hinted: s.hinted,
      followed: s.followed,
      acceptRate: s.hinted ? Math.round((s.followed / s.hinted) * 1000) / 10 : null,
      missed: s.missed,
    }))
    .sort((a, b) => (b.hinted + b.missed) - (a.hinted + a.missed));

  return {
    judged,
    hintedTurns,
    hintRate: judged ? Math.round((hintedTurns / judged) * 1000) / 10 : 0,
    totalHints,
    followed,
    acceptRate: totalHints ? Math.round((followed / totalHints) * 1000) / 10 : 0,
    missed,
    skipped,
    failed,
    avgNoneP: noneCount ? Math.round((noneSum / noneCount) * 1000) / 1000 : null,
    skills,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("stats.mjs")) {
  const { days, logPath, json } = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(logPath)) {
    console.error(`No hints log found at ${logPath}`);
    process.exit(1);
  }
  const cutoffMs = Number.isFinite(days) && days > 0 ? Date.now() - days * 86_400_000 : 0;
  const summary = summarizeHintsLog(fs.readFileSync(logPath, "utf8"), cutoffMs);
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
    process.exit(0);
  }
  console.log(`Log: ${logPath}${days ? ` (last ${days}d)` : ""}`);
  console.log(`Judged: ${summary.judged} | Hinted turns: ${summary.hintedTurns} (${summary.hintRate}%) | Skipped: ${summary.skipped} | Failed: ${summary.failed}`);
  console.log(`Hints shown: ${summary.totalHints} | Accepted: ${summary.followed} (${summary.acceptRate}%) | Missed (unhinted loads): ${summary.missed}${summary.avgNoneP !== null ? ` | Avg noneP: ${summary.avgNoneP}` : ""}`);
  if (summary.skills.length) {
    console.log("\nSkill                          Hinted  Accepted  Accept%  Missed");
    console.log("-".repeat(64));
    for (const s of summary.skills) {
      const rate = s.acceptRate === null ? "   -" : `${s.acceptRate.toFixed(1)}%`.padStart(6);
      console.log(`${s.name.slice(0, 30).padEnd(30)} ${String(s.hinted).padStart(6)}  ${String(s.followed).padStart(8)}  ${rate}  ${String(s.missed).padStart(6)}`);
    }
  }
}
