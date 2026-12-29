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

**The meaning of `threshold` changed in 0.4.0.** Before, it was a yes/no score for each skill on its own (default `0.8`). Now it is the share that all skills together must reach (`1 - p(none)`), so an old value such as `0.8` that used to be strict is now loose: hints come far more often and are mostly wrong (at `0.6`, on about half of ordinary prompts). The extension does not change a value you set. When `threshold` or `subagentThreshold` in your config is below `0.85`, it shows one warning when a session starts (once per OMP process) saying so and naming the defaults; remove the setting to take the defaults, or raise it.

## Scores & TUI renderer

A custom TUI renderer (`skill-hint`) shows one line with the serving judge model, the hinted skill's percentage and the `none` percentage (expanded, it shows the full `provider/model`, each `skill://` reference and the descriptions) in your terminal, while keeping the agent-facing `message.content` clean and unbiased by default. Set `showScores` to `true` only if you also want the percentage included inside the text sent to the agent:

```json
{ "showScores": true }
```

## Judge model

A hint is only given when the judge you chose answered. The extension finds that model, the lead model, in this order: `judgeLeadModel` in the skill-hints config, else the `judge:` line under `modelRoles:` in `<agentDir>/config.yml` (normally `~/.omp/agent/config.yml`). Only that one line is read, in block style; a project's `.omp/config.yml`, flow-style `modelRoles: { ... }` and a role that points at a pool or alias are not understood, so set `judgeLeadModel` in those cases. You can also set it to ask OMP for a particular model first:

```json
{ "judgeLeadModel": "provider/model-name" }
```

If the lead model does not answer (quota, outage, timeout) OMP falls back to the next model in the `judge` role's fallback chain. That model was not tested, and a fallback can answer with confident scores that hint the wrong skill. So by default an answer from any other model is discarded: no hint is given, and the log records a `skip` entry with `reason: "judge-model-mismatch"` naming `judgeLeadModel` and `servedModel`. While the lead model is down, no hints appear. OMP can report a judge variant under its base name (`gpt-6-luna-decisions` answers as `gpt-6-luna`); an answer whose model is the configured name without its last `-suffix` counts as the lead model.

`strictLeadModel` is `true` by default. Set it to `false` to accept an answer from a fallback model instead; the answer is used and the log records one `lead-model-substituted` entry per session naming both models:

```json
{ "strictLeadModel": false }
```

If neither `judgeLeadModel` nor a `judge` role can be found, the extension cannot tell a fallback from the lead model, so it hints as before and shows one warning at session start (once per OMP process) that the check is off; the log records `lead-model-unknown`. It does not take the first model that answers as the lead, because a session can start during an outage. Setting `judgeLeadModel`, or `strictLeadModel` to `false`, ends the warning.

## When the judge stops working

If five hint attempts in a row produce nothing (timeouts, errors, or answers discarded because a fallback judge answered), the extension shows one warning and logs a `judge-degraded` entry. The count is shared by the main agent and its subagents, since they use the same judge; if the fifth failure happens in a subagent that cannot show a warning, the next agent that can shows it. The warning says whether the latest failure was the judge or came before it (listing or shortlisting skills), and each `judge-failed` log entry carries the same `stage`. The warning repeats only after a judgment has worked again and five more attempts have failed.

A hint has 2 seconds to be judged (`SKILL_HINTS_TIMEOUT_MS` changes that). OMP gives each judge model `judgment.attemptTimeoutMs` before it moves to the next one in the `judge` fallback chain, and that defaults to 3 seconds: longer than the hint budget, so a slow or failing first judge uses the whole budget and the fallback never answers. A fallback judge's answer is discarded by default (see Judge model). If you want a fallback judge to be able to hint, set `strictLeadModel` to `false` and set the attempt timeout below the budget:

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

When `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` points at a Langfuse OTLP endpoint (with `OTEL_EXPORTER_OTLP_TRACES_HEADERS`), the extension adds attributes to each `judgment` span.

- **Tags** (`skill-hints`, `agent:main` or `agent:sub`, `hinted` or `no-hint`, `host:<hostname>`) are set only on a judgment that produced an answer to act on. A judgment that failed, timed out, or was discarded because a fallback model answered has no tags (a discarded one carries only the `skill_hints.*` attributes below, including `skill_hints.modelMismatch`).
- **Trace metadata**: `project` is the working folder's name, so one project's judgments group together.
- **Session**: `langfuse.session.id` is OMP's session id, so a conversation's judgments group as one Langfuse session. It is left out if the id is not US-ASCII or is 200 characters or longer.
- **Observation metadata**: `host`, `agentKind`, `agentName`, `cwd` (the folder name only, not the path), `threshold`, `contextChars`, `hintedCount`, `noneP`, `confidence`, `parentId` (subagents only), and `topSkill` and `topScore` (when any skill was scored).
- **`skill_hints.*` attributes**: `threshold`, `candidates`, `prefilterCandidates`, `prefilterKept`, `prefilterDropped`, `noneP`, `confidence`, `hinted`, `scores` (the top five), `judgeLeadModel` (when a lead model is known), and `servedModel` with `leadSubstituted` when a fallback model's answer was accepted.
- `telemetryPayload`: `"auto"` (default, follows `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`), `"full"`, or `"none"` controls whether JSON `langfuse.observation.input` and `langfuse.observation.output` are attached to the span.
- `langfuseScores`: `true` (default) posts fire-and-forget scores to `/api/public/scores`, and does nothing when Langfuse is not configured. Each score has a stable id, and each is sent once per judgment:
  - `hint_followed` is `1` for a hinted skill the agent read, and `0` for one it did not read by the time the agent run ends (or, if that did not happen, when the next prompt starts or the session shuts down). A skill read after that point is not counted, and a hint that was scored is not scored again if the same prompt is retried.
  - `missed_hint` is `1` when the agent reads a skill that was not hinted. It is not sent for a skill the prompt named as `skill://<name>`, one already in context before the prompt, or one you excluded.
