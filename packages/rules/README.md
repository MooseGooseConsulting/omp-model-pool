# OMP Rules

Rules every OMP session on every machine should follow. OMP loads each
`rules/*.md` file in an installed plugin the same way as a file in
`~/.omp/agent/rules/`. Edit the rules here, not in a machine's own folder.
Each change ships through the normal release, like the other plugins.

| Rule | When it applies |
|---|---|
| `reply-formatting.md` | Every turn (`alwaysApply: true`). Use callouts, steps, stats and details blocks. This replaces `~/.omp/agent/RULES.md`, which plugins cannot provide. |
| `commit-message-template.md` | When a `git commit` with a message runs. The judge warns if the commit body leaves out why, or reports an unrun check as run. |
| `computer-first.md` | Main agent only. For questions about live desktop state, look at the window before guessing from files. |

## Install

See the [repository README](../../README.md#install):

```bash
omp plugin install rules@omp-model-pool
```

Then remove the copies these rules replace, so no rule loads twice:

```bash
rm ~/.omp/agent/RULES.md ~/.omp/agent/rules/commit-message-template.md ~/.omp/agent/rules/computer-first.md
```

To check a change before it is released, install this checkout into a
throwaway OMP config directory and print the system prompt. Rules that always
apply show under `<generic-rules>`, rules scoped to agents under
`<domain-rules>`. Conditional rules such as `commit-message-template.md` are
not listed; they fire when their condition matches.

```bash
export PI_CONFIG_DIR="$(mktemp -d)/.omp" OMP_SKIP_SETUP=1
omp plugin marketplace add "$PWD"
omp plugin install rules@omp-model-pool
omp render-system --no-skills
```
