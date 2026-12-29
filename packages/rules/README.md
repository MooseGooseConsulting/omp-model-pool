# OMP Rules

Rules every OMP session on every machine should follow. OMP loads each
`rules/*.md` file in an installed plugin the same way as a file in
`~/.omp/agent/rules/`. Edit the rules here, not in a machine's own folder.
Each change ships through the normal release, like the other plugins.

| Rule | When it applies |
|---|---|
| `reply-formatting.md` | Every turn (`alwaysApply: true`). Use callouts, steps, stats and details blocks. This replaces `~/.omp/agent/RULES.md`, which plugins cannot provide. |
| `commit-message-template.md` | When the conditional rule matches a Git commit with a message or file argument, or an eval `.commit(...)` call. The judge checks for missing rationale and claims about unrun checks. |
| `computer-first.md` | Main agent only. For questions about live desktop state, look at the window before guessing from files. |

## Install

On a machine enrolled in `agentic-configuration`, wait to install
`rules@omp-model-pool` until the fleet manifest adds the plugin and the managed
rule files are migrated. Keep using the fleet-managed rules in the meantime.
The instructions below are for standalone installations.

See the [repository README](../../README.md#install):

```bash
omp plugin install rules@omp-model-pool
```

### Migrate existing rules

Once the plugin is installed, back up the loose copies and move the rules it
replaces out of OMP's discovery paths. Look for the reply-formatting block in
`~/.omp/agent/RULES.md` and the loose `commit-message-template.md` and
`computer-first.md` in `~/.omp/agent/rules/`. Preserve any unrelated content
in `RULES.md` and any local additions you want to keep. Fresh installs can skip
this step.

## Verify a checkout

To check a change before it is released, install this checkout into a
throwaway OMP config directory and print the system prompt. Rules that always
apply show under `<generic-rules>`, rules scoped to agents under
`<domain-rules>`. Conditional rules such as `commit-message-template.md` are
absent from the startup prompt. This smoke test verifies installation and
prompt rendering. `node --test test/rules/commit-trigger.test.mjs` verifies the
conditional pattern without invoking the model judge.

```bash
(
  test_home="$(mktemp -d)" || exit 1
  export HOME="$test_home" PI_CONFIG_DIR=.omp OMP_SKIP_SETUP=1
  export PI_CODING_AGENT_DIR="$test_home/.omp/agent"
  omp plugin marketplace add "$PWD" &&
    omp plugin install rules@omp-model-pool &&
    omp render-system --no-skills --no-project
)
```
