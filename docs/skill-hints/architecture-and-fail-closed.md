# Skill Hints — Architecture, Changes & Fail-Closed Proof

This document records the `v0.4.0` redesign of `packages/skill-hints` (PR #49, branch `feat/skill-hints-choice-tui-langfuse`) and proves that every failure mode **fails closed to silence** (zero hints injected, prompt proceeds unblocked, zero bogus Langfuse scores).

---

## 1. What Changed & Why

| Area | Before (`v0.3.0`) | Now (`v0.4.0`) | Files |
| :--- | :--- | :--- | :--- |
| **Judge primitive** | N isolated yes/no (`noul`) questions — no competition against `"none"`, letting shared keywords (`"review"`) drift to `0.85`. | **One `type: "choice"` question** (`questions.skill`) where BM25-shortlisted skills compete head-to-head against `"none"` (collision-safe `__no_skill__` fallback, hard-capped at 254 skills + `none` = 255 options). | [judge.ts](../../packages/skill-hints/src/judge.ts), [host.ts](../../packages/skill-hints/src/host.ts) |
| **Context window** | 2,500-char skeleton (2 prior user turns @ 300 chars + 400 chars of 1 reply). | **12,000-char multi-turn digest** (`contextMaxChars`, configurable `0..40000`), up to 8 recent turns (user & assistant replies up to 1,500 chars each, 12 tool intents on latest turn, 4 on older turns). | [digest.ts](../../packages/skill-hints/src/digest.ts), [config.ts](../../packages/skill-hints/src/config.ts) |
| **Prefilter & dedupe** | BM25 cap `12`; re-hinted skills already named via `skill://<name>` in the prompt. | BM25 cap **`18`**; deterministically skips skills explicitly named via `skill://<name>` in the current prompt. | [config.ts](../../packages/skill-hints/src/config.ts), [judge.ts](../../packages/skill-hints/src/judge.ts), [index.ts](../../packages/skill-hints/src/index.ts) |
| **TUI & Agent bias** | No custom renderer; `showScores: false` hid scores behind `(possible match)` / `(strong match)` and never stored `judgeModel`. | **Custom `ExtensionRows` TUI renderer** (`skill-hint · clef-flash · <skill> 85%`, expanded shows full `provider/model` + `none %` + wrapped description, display-width-safe for CJK). Agent `message.content` stays clean and neutral (no score/band bias). | [render.ts](../../packages/skill-hints/src/render.ts), [judge.ts](../../packages/skill-hints/src/judge.ts) |
| **Langfuse observability** | `judgment` spans had blank Input/Output, no `host` tag, no `hint_followed` / `missed_hint` scores, and `process.env` could not see OMP's isolated `~/.omp/agent/.env`. | Reads OMP's isolated `<agentDir>/.env`, attaches `langfuse.trace.tags` (`host:<hostname>`, `agent:main|sub`, `hinted|no-hint`) and optional Input/Output JSON, logs synchronous non-zero `traceId`/`spanId` to `hints.log`, and posts `hint_followed` (`1`/`0`) and `missed_hint` (`1`) on `tool_result` (including `;`-joined paths), next turn, `agent_end`, and `session_shutdown`. | [langfuse.ts](../../packages/skill-hints/src/langfuse.ts), [index.ts](../../packages/skill-hints/src/index.ts) |
| **Lead-model matching** | `servedLeadModel` failed on `cloudflare-workers-ai/@cf/cloudflare/clef-flash` (which answers as `model: "clef-flash"`). | Handles path-prefixed catalog IDs (`@cf/cloudflare/clef-flash` → `clef-flash`) as well as `-decisions` variant suffixes. | [judge.ts](../../packages/skill-hints/src/judge.ts) |
| **Local hook & CI** | Duplicate `windows-latest` + `ubuntu-latest` CI runners for typecheck + unit tests. | `scripts/hooks/pre-push` runs `npm run typecheck` + `npm test` locally (~7s, wired via `npm run prepare`); `.github/workflows/ci.yml` runs one lean `ubuntu-latest` job. | [pre-push](../../scripts/hooks/pre-push), [ci.yml](../../.github/workflows/ci.yml), [package.json](../../package.json) |

---

## 2. Fail-Closed Proof Matrix

In `skill-hints`, **"fail closed"** means: **any ambiguous, malformed, timed-out, errored, or unverified judge/telemetry outcome produces zero hints, never blocks or throws on the user's prompt, and never emits bogus Langfuse scores.**

| # | Failure Mode | Enforced In | Proof (Executable Test) |
| :-: | :--- | :--- | :--- |
| **1** | Judge omits `"none"` from `choice.probabilities` (or returns `NaN`/`Infinity`) | `pick()` in [judge.ts](../../packages/skill-hints/src/judge.ts) returns `{ ranked: [], picked: [], noneP: 1, confidence: 0 }` instead of defaulting `noneP` to `0`. | `packages/skill-hints/test/judge.test.mjs` (`pick handles ... missing none (fail closed)`) & `extension.test.mjs` (`fail-closed proof` #1) |
| **2** | Judge returns wrong answer type (e.g. `noul` instead of `choice`, or missing `answers.skill`) | `pick()` checks `answer?.type !== "choice"` and returns `picked: []`, `noneP: 1`. | `extension.test.mjs` (`fail-closed proof` #2) |
| **3** | Single skill scores below `threshold` while `"none"` is tiny (e.g. `0.80` on subagent `0.90`) | `pick()` requires `split.length >= 2` (and `>= 0.35` when `threshold >= 0.9`) to use the split branch — a single skill below `threshold` cannot slip through. | `judge.test.mjs` (`pick handles ... subagent threshold`) |
| **4** | Judge provider throws network / auth / HTTP error | `before_agent_start` catches all errors, calls `resolveOutcome?.(undefined)` (preventing 500ms `onChatUsage` hang), evicts `memo`, logs `judge-failed`, and returns `undefined`. | `extension.test.mjs` (`fail-closed proof` #3a) |
| **5** | Judge role falls back to a non-native chat model | `askJudge()` throws inside `withCandidate` when `kind !== "native"`; caught by `before_agent_start` → returns `undefined` (zero hints, zero chat-model billing). | `extension.test.mjs` (`fail-closed proof` #3b) |
| **6** | `strictLeadModel: true` and a fallback model answers | `leadModelOutcome()` returns `"rejected"` → evicts `memo`, logs `skip` (`judge-model-mismatch`), returns `undefined`. | `extension.test.mjs` (`fail-closed proof` #3c) |
| **7** | Judge exceeds `SKILL_HINTS_TIMEOUT_MS` (default 2,000ms) | `Promise.race([timeout, select()])` + `AbortSignal.timeout(timeoutMs)` aborts, unblocks `onChatUsage`, logs `judge-failed` (`error: "timeout"`), returns `undefined`. | `extension.test.mjs` (`fail-closed proof` #3d) |
| **8** | OTel disabled (`NonRecordingSpan` / all-zero `traceId` or `spanId`) | `askJudge()` checks `span.isRecording?.() !== false` + `isValidSpanContext()` (`!/^0+$/`); `postLangfuseScore()` also re-validates `isValidSpanContext()`. Zero fake IDs logged, zero HTTP requests sent. | `judge.test.mjs`, `langfuse.test.mjs`, `extension.test.mjs` (`NonRecordingSpan posts nothing`) |
| **9** | Langfuse `/api/public/scores` unreachable / HTTP 500 / timeout | `postLangfuseScore()` wraps `fetch` with a 2s `AbortSignal.timeout` inside `try/catch` and returns `false` silently — never throws during `tool_result`, `agent_end`, or `session_shutdown`. | `langfuse.test.mjs` & `extension.test.mjs` (`fail-closed proof` #3e) |
| **10** | Invalid/corrupted `config.json` or oversized catalog (>254 skills) | `config.ts` falls back to safe defaults with a startup warning; `buildRequest()` slices candidates to `MAX_CHOICE_SKILLS = 254` (+ `none` = 255) so Workers AI never rejects with HTTP 400. | `config.test.mjs` (`invalid config values`) & `judge.test.mjs` (`capped at 255 options`) |

---

## 3. How to Re-Run the Proof

```bash
npm run typecheck
node --test packages/skill-hints/test/*.test.mjs
```

All tests in `packages/skill-hints/test/` (including `extension.test.mjs`'s end-to-end fail-closed proof) run automatically on every `git push` via [scripts/hooks/pre-push](../../scripts/hooks/pre-push).
