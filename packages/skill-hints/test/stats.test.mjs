import assert from "node:assert/strict";
import test from "node:test";
import { summarizeHintsLog } from "../scripts/stats.mjs";

const line = entry => JSON.stringify(entry);
const main = { kind: "main", name: "main", id: "Main" };

test("summarizeHintsLog counts hints, followed hints and unhinted reads, per skill", () => {
  const log = [
    line({ t: "2026-12-20T10:00:00.000Z", session: "s1", event: "judge", judgeId: "j1", noneP: 0.02, hinted: ["research"], agent: main }),
    line({ t: "2026-12-20T10:00:05.000Z", session: "s1", event: "load", name: "research", judgeId: "j1", wasHinted: true, agent: main }),
    // The same hinted skill read twice in one turn counts once.
    line({ t: "2026-12-20T10:00:06.000Z", session: "s1", event: "load", name: "research", judgeId: "j1", wasHinted: true, agent: main }),
    line({ t: "2026-12-20T10:01:00.000Z", session: "s1", event: "judge", judgeId: "j2", noneP: 0.9, hinted: [], agent: main }),
    line({ t: "2026-12-20T10:01:05.000Z", session: "s1", event: "load", name: "pr", judgeId: "j2", wasHinted: false, agent: main }),
    line({ t: "2026-12-20T10:02:00.000Z", session: "s1", event: "judge", judgeId: "j3", noneP: 0.04, hinted: ["code-review"], agent: main }),
    line({ t: "2026-12-20T10:03:00.000Z", session: "s1", event: "skip", reason: "short", agent: main }),
    line({ t: "2026-12-20T10:04:00.000Z", session: "s1", event: "judge-failed", error: "timeout", agent: main }),
    "not json",
    "",
  ].join("\n");
  const summary = summarizeHintsLog(log);
  assert.equal(summary.judged, 3);
  assert.equal(summary.hintedTurns, 2);
  assert.equal(summary.totalHints, 2);
  assert.equal(summary.followed, 1);
  assert.equal(summary.acceptRate, 50);
  assert.equal(summary.missed, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.avgNoneP, 0.32);
  const bySkill = Object.fromEntries(summary.skills.map(s => [s.name, s]));
  assert.deepEqual(bySkill.research, { name: "research", hinted: 1, followed: 1, acceptRate: 100, missed: 0 });
  assert.deepEqual(bySkill["code-review"], { name: "code-review", hinted: 1, followed: 0, acceptRate: 0, missed: 0 });
  assert.deepEqual(bySkill.pr, { name: "pr", hinted: 0, followed: 0, acceptRate: null, missed: 1 });
});

test("summarizeHintsLog handles older log lines without judgeId or wasHinted, and the --days cut-off", () => {
  const log = [
    line({ t: "2026-12-01T09:00:00.000Z", session: "old", event: "judge", hinted: ["tdd"], agent: main }),
    line({ t: "2026-12-19T09:00:00.000Z", session: "s2", event: "judge", hinted: ["research"], agent: main }),
    // Hinted earlier to the same agent in the same session: followed.
    line({ t: "2026-12-19T09:00:10.000Z", session: "s2", event: "load", name: "research", agent: main }),
    // Same skill name, another agent: an unhinted read.
    line({ t: "2026-12-19T09:00:20.000Z", session: "s2", event: "load", name: "research", agent: { kind: "sub", name: "worker", id: "w1" } }),
  ].join("\n");
  const all = summarizeHintsLog(log);
  assert.equal(all.judged, 2);
  assert.equal(all.followed, 1);
  assert.equal(all.missed, 1);
  const recent = summarizeHintsLog(log, Date.parse("2026-12-10T00:00:00.000Z"));
  assert.equal(recent.judged, 1);
  assert.equal(recent.totalHints, 1);
  assert.equal(recent.followed, 1);
});

test("summarizeHintsLog ignores a read whose judgment is outside the window", () => {
  const log = [
    line({ t: "2026-12-01T09:00:00.000Z", session: "s", event: "judge", judgeId: "old", hinted: ["tdd"], agent: main }),
    line({ t: "2026-12-19T09:00:00.000Z", session: "s", event: "load", name: "tdd", judgeId: "old", wasHinted: true, agent: main }),
    line({ t: "2026-12-19T10:00:00.000Z", session: "s", event: "judge", judgeId: "new", hinted: ["research"], agent: main }),
    line({ t: "2026-12-19T10:00:05.000Z", session: "s", event: "load", name: "research", judgeId: "new", wasHinted: true, agent: main }),
  ].join("\n");
  const recent = summarizeHintsLog(log, Date.parse("2026-12-10T00:00:00.000Z"));
  assert.equal(recent.totalHints, 1);
  assert.equal(recent.followed, 1);
  assert.equal(recent.acceptRate, 100);
});
