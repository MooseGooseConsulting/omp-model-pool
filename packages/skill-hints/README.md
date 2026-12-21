# OMP Skill Hints

Suggests the skill that fits a prompt without loading it, showing its description up to 1,000 characters. What the judge is asked, word for word, is in [docs/skill-hints](../../docs/skill-hints/README.md). Hints name every skill as `skill://<name>`, and when external skills are enabled (see below), the extension also redirects that read to the file for skills OMP has not loaded itself. After compaction, it reminds the agent about skills whose instructions or unread suggestions fell out of context.

Install it from this repository's marketplace (see the [repository README](../../README.md#install)), then start a new OMP session. If you already installed the standalone extension, disable that copy first to avoid duplicate hints.

Upgrading from `omp-skill-selector`? Run `omp plugin uninstall omp-skill-selector` first.

- `SKILL_HINTS_TIMEOUT_MS` sets the native judge timeout in milliseconds (default: `2000`).
- `SKILL_HINTS_DEBUG` adds up to 300 characters of the judge's error message to failure lines in the log when set to a nonempty value. A provider error can quote the request, so with this on the log may contain parts of the prompt or the conversation digest. Leave it unset unless you are debugging.
- The log is at `<agentDir>/skill-hints/hints.log` (normally `~/.omp/agent/skill-hints/hints.log`). When an append would bring it over 1 MiB, it rotates to `hints.log.1`. Judge entries record prompt and digest lengths and a truncated SHA-256 hash of the prompt, not conversation text, except as noted for `SKILL_HINTS_DEBUG`.
- To disable the package, run `omp plugin disable omp-skill-hints` and restart OMP.

## Excluding skills

To keep skills out of suggestions, create `<agentDir>/skill-hints/config.json` with an exclusion list:

```json
{ "exclude": ["grill-me", "to-*"] }
```

Each pattern matches the whole skill name, case-insensitively. `*` is the only wildcard and matches any run of characters, including none. Edits apply from the next prompt, and the excluded skill names are shown when a session starts.
You can still invoke excluded skills yourself.

## Match threshold

The judge evaluates one `choice` question across the shortlisted skills plus an explicit `"none"` option (so every skill competes against `"none"` in a single probability distribution summing to 1). A hint fires when `1 - p(none)` reaches the threshold and the top skill beats `"none"`. The top skill, and only that one, is then hinted. Main-chat prompts and subagent prompts have separate bars: `threshold` applies to your own prompts (default `0.92`), and `subagentThreshold` applies to prompts handed to subagents (default `0.9`). The defaults come from a test on real prompts ([evaluation](../../docs/skill-hints/evaluation.md)): below about `0.9` this question hints on close to half of ordinary prompts. They were fitted to one judge model and one wording; re-check them if either changes. Set either one to a number above 0 and at most 1:

```json
{ "threshold": 0.95, "subagentThreshold": 0.9, "exclude": ["grill-me"] }
```

## Scores & TUI renderer

A custom TUI renderer (`skill-hint`) shows one line with the serving judge model, the hinted skill's percentage and the `none` percentage (expanded, it shows the full `provider/model`, each `skill://` reference and the descriptions) in your terminal, while keeping the agent-facing `message.content` clean and unbiased by default. Set `showScores` to `true` only if you also want the percentage included inside the text sent to the agent:

```json
{ "showScores": true }
```

## Judge model

By default the judge uses whatever model OMP's judge settings resolve to. Set `judgeLeadModel` to a full `provider/model` name to ask for that model first:

```json
{ "judgeLeadModel": "provider/model-name" }
```

If that model does not answer and OMP falls back to another judge, the other model's answer is used, and the log records one `lead-model-substituted` entry per session naming both models. A lead model that is down therefore costs some speed, not every hint.

To discard any answer that did not come from the lead model, also set `strictLeadModel`:

```json
{ "judgeLeadModel": "provider/model-name", "strictLeadModel": true }
```

In strict mode each discarded answer is logged as a `judge-model-mismatch` skip. OMP can report a judge variant under its base name (`gpt-6-luna-decisions` answers as `gpt-6-luna`); an answer whose model is the configured name without its last `-suffix` counts as the lead model. Use it only for comparing judges: while the lead model is unavailable, strict mode produces no hints at all.

## When the judge stops working

If five hint attempts in a row produce nothing (timeouts, errors, or strict-mode mismatches), the extension shows one warning and logs a `judge-degraded` entry. The count is shared by the main agent and its subagents, since they use the same judge; if the fifth failure happens in a subagent that cannot show a warning, the next agent that can shows it. The warning says whether the latest failure was the judge or came before it (listing or shortlisting skills), and each `judge-failed` log entry carries the same `stage`. The warning repeats only after a judgment has worked again and five more attempts have failed.

A hint has 2 seconds to be judged (`SKILL_HINTS_TIMEOUT_MS` changes that). OMP gives each judge model `judgment.attemptTimeoutMs` before it moves to the next one in the `judge` fallback chain, and that defaults to 3 seconds: longer than the hint budget, so a slow or failing first judge uses the whole budget and the fallback never answers. If you rely on a fallback judge, set the attempt timeout below the budget:

```
omp config set judgment.attemptTimeoutMs 1000
```

## Prefilter

Before the judge runs, skills already explicitly referenced as `skill://<name>` in the prompt are skipped, and the remaining candidates are narrowed with a quick BM25 keyword ranking of your prompt — plus the conversation digest, when one is included — against each skill's name and description. The default shortlist is 18: when more than 18 candidates remain, only the top 18 with a positive lexical match reach the judge, while a catalog at or under the limit is judged in full. If nothing matches lexically, every remaining candidate is sent instead, so an unusual prompt still gets a full judge pass. Set `prefilterLimit` to a different shortlist size (0 to 100), or to `0` to turn the prefilter off and judge every candidate:

```json
{ "prefilterLimit": 0 }
```

## Subagents

Prompts handed to subagents are judged and hinted like your own, against the separate `subagentThreshold` bar (default `0.9`; see Match threshold). To hint only the main chat, set `subagents` to `false` in the same file:

```json
{ "subagents": false }
```

## External skills

By default, only skills OMP has loaded (active skills) are suggested. To also scan for skills OMP has not loaded itself, set `externalSkills` to `true` in the same file:

```json
{ "externalSkills": true }
```

This scans ancestor `.agents/skills` directories and `~/.claude/skills` recursively (the Claude scan descends at most two group levels below `~/.claude/skills`, so a skill nested deeper with no `SKILL.md` in an intermediate group is not discovered), and redirects `skill://<name>` reads for those external skills to their files. Edits apply from the next prompt, like the other settings above.

## What the judge sees

The judge receives your current prompt, the shortlisted candidate skills' descriptions inside a single `choice` question (competing against `"none"`), and by default a multi-turn digest of the recent conversation still in context. The digest covers up to eight recent turns (user prompts and assistant replies up to 1,500 characters each, plus up to 12 tool names and intent labels on the latest turn and 4 on older turns), omits tool arguments, tool results, and thinking, and is capped at `contextMaxChars` (default `12000`, up to `40000`). The judge reads the digest together with the prompt to work out what the prompt is asking for; a skill that fitted an earlier part of the conversation, or work the digest shows is already finished, does not count.

To adjust the context budget or send only the prompt and skill descriptions:

```json
{ "contextMaxChars": 16000 }
```
```json
{ "context": false }
```

## How often hints fire and are followed

`node packages/skill-hints/scripts/stats.mjs` reads the log and prints how many prompts were judged, how many got a hint, how many hinted skills the agent then read, and which skills were read with no hint, per skill. Add `--days 7` for the last week, `--log <path>` for another log file, or `--json`.

## Langfuse observability

When `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` points at a Langfuse OTLP endpoint (with `OTEL_EXPORTER_OTLP_TRACES_HEADERS`), every `judgment` span is tagged with `skill-hints`, `agent:main`/`agent:sub`, `hinted`/`no-hint`, and `host:<hostname>`, plus metadata (`host`, `cwd`, `threshold`, `noneP`, `confidence`, `topSkill`, `topScore`).

- `telemetryPayload`: `"auto"` (default, follows `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`), `"full"`, or `"none"` — controls whether JSON `langfuse.observation.input` and `langfuse.observation.output` are attached to the span.
- `langfuseScores`: `true` (default) — posts fire-and-forget `hint_followed` (`1` when loaded, `0` when unread by the next turn) and `missed_hint` (`1` when an unhinted skill is loaded) scores to `/api/public/scores`. No-ops silently when Langfuse is not configured.
