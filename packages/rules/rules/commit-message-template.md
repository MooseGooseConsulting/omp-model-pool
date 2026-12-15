---
description: Warn when a commit message omits why — trigger, approach over the closest alternative, deciding fact/cost — or fails to mark unrun checks untested
condition:
  - '\bgit\s+(?:-c\s+\S+\s+)*commit\b[^\n]*?\s(?:-[a-z]*m(?![a-z-])|--message\b|-F\b|--file\b)'
  - '\.commit\(\s*\\?["''`]'
question: "Does this output make, draft, or report a commit whose message body omits why — trigger, chosen approach over the closest alternative, deciding fact/cost — or fails to mark unrun checks as untested?"
scope:
  - tool:bash
  - tool:eval
repeatMode: always
---

<!-- Keep the frontmatter in every copy. In OMP this is a two-part TTSR rule: the regex condition is the deterministic gate, and the judge only warns when a commit output actually omits the why — it is not injected every turn. Claude Code and Codex do not parse it, but it marks the block. Install as ~/.omp/agent/rules/commit-message-template.md, or paste into CLAUDE.md/AGENTS.md. One entry per independent change; split unrelated work into separate commits. -->

For every commit, the subject says what changed and the body says why. Delete any body line that adds nothing; never pad a commit to fill the format. The reason for the change is the point of the body, so a commit whose body only restates the diff is incomplete.

Subject: `type(scope): what changed` — lowercase, imperative mood, no trailing period, under 72 characters. Types: feat, fix, refactor, chore, test, docs. Match the subjects already in this repository's history.

Body, each line optional but the why is not:

```
[What triggered this: the problem, failure, request, or issue, with a link]

Why this approach: [chosen approach over the closest alternative]. Deciding fact: [constraint and source — file:line, requirement, measurement, ticket]. Cost: [trade-off accepted].

Not done here: [adjacent work a reviewer would expect in this commit but that it leaves out, with the reason or follow-up link]

Untested: [check that was not run, and why not]

Verified: [scenario] — [observed result] — rerun: [exact command]
```

Example:

```
fix(bridge): publish the clamped head pose in joint feedback

A 5.0 rad command clamped on the wire but fed back unclamped, so /joint_states disagreed with the pose the servos were sent.

Why this approach: return the clamped firmware pose from firmware_head over clamping again in node.py. Deciding fact: the firmware limits are the only authority and the board cannot report position (transport.py:65-70). Cost: a head remount means editing the limits there.

Untested: moving the head on hardware — no robot on the bench.

Verified: head conversion at a5b2136 — (+0.4, +0.2) sent as (-0.4, -0.2), +60° tilt clamps to -30° — rerun: PYTHONPATH=robot/src/beast_bridge python -c "…"
```

Rules:
- Link the deciding fact and the trigger. A claim with no source is a guess.
- Name the existing caller or contract the change must keep working, when one exists.
- One commit per independently revertible change. If a line's removal would break nothing else in the commit, it belongs in its own commit.
- Never record a check as run when it was not. Put unrun checks under `Untested:`.
