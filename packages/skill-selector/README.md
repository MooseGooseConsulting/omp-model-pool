# OMP Skill Selector

Suggests up to three relevant skills for a prompt without loading them. After compaction, it reminds the agent to re-read skills whose instructions fell out of context.

From the repository root, run `omp plugin link ./packages/skill-selector`, then start a new OMP session. If you already installed the standalone extension, disable that copy before linking this package to avoid duplicate hints.

- `SKILL_SELECTOR_TIMEOUT_MS` sets the native judge timeout in milliseconds (default: `2000`).
- The log is at `<agentDir>/skill-selector/selector.log` (normally `~/.omp/agent/skill-selector/selector.log`). It rotates on extension startup if it exceeds 1 MiB. Prompt entries contain a character count and a truncated SHA-256 hash, not prompt text.
- To disable the package, run `omp plugin disable omp-skill-selector` and restart OMP.
