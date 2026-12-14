# OMP Skill Hints

Suggests up to three relevant skills for a prompt without loading them, showing each description up to 300 characters. Hints name every skill as `skill://<name>`, and when external skills are enabled (see below), the extension also redirects that read to the file for skills OMP has not loaded itself. After compaction, it reminds the agent about skills whose instructions or unread suggestions fell out of context.

From the repository root, run `omp plugin link ./packages/skill-hints`, then start a new OMP session. If you already installed the standalone extension, disable that copy before linking this package to avoid duplicate hints.

Upgrading? Run `omp plugin uninstall omp-skill-selector`, then link the new path.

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

A skill is suggested when the judge scores it at `0.8` or higher (three skills at most). To change the bar, set `threshold` in the same file to a number above 0 and at most 1:

```json
{ "threshold": 0.9, "exclude": ["grill-me"] }
```

## Subagents

Prompts handed to subagents are judged and hinted like your own. To hint only the main chat, set `subagents` to `false` in the same file:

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

The judge receives your current prompt, the candidate skills' descriptions, and by default a digest of the recent conversation still in context. The digest includes up to two previous user messages (300 characters each), the latest assistant turn's last 12 tool names and intent labels, and the last 400 characters of its final reply. It omits tool arguments, tool results, and thinking, and is capped at 2,500 characters. The judge uses it to understand the current prompt, not to suggest skills for work already finished.

To send only the prompt and skill descriptions, set `context` to `false` in `<agentDir>/skill-hints/config.json`:

```json
{ "context": false }
```
