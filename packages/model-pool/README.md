# omp-model-pool

Model pools you pick like models: select `pool/<name>` anywhere OMP takes a
model, and every new subagent or session on it starts on the next model in the
pool.

Standalone [oh-my-pi](https://github.com/can1357/oh-my-pi) extension. Each pool
in your config registers as a model, `pool/<name>`, so it shows up in `/model`
and in role settings next to every other model. Choosing it is the opt-in:

```yaml
# ~/.omp/agent/config.yml
modelRoles:
  task: pool/cheap-coders # task subagents rotate through the pool
  slow: anthropic/claude-opus-5-5:high # a real model: never rerouted
```

A role, `--model`, or an agent set to a real model is never touched, even when
a pool happens to share the role's name. Rotation never switches a running
conversation's model, so prompt caches survive: a subagent or a fresh session
picks its model once, before its first turn.

Authoritative event reference:
`can1357/oh-my-pi` main `docs/extensions.md`
(`before_subagent_spawn → { model, block, reason, note }`, `registerProvider`).

## Install

Install it from this repository's marketplace; see the
[repository README](../../README.md#install).

To try a checkout without installing it:

```bash
omp --no-extensions -e ./packages/model-pool
```

The manifest entry is `omp.extensions: ["./src/index.ts"]` in
`package.json`; no OMP fork is required.

## Configure

If you use OMP's `enabledModels` allow-list, include the pool selector you
want to see in the native model picker, for example `pool/cheap-coders`
or `pool/*`. Keep the members you want to choose in the editor enabled too.

Pools are keyed by **name** and hold real model selectors in cycle order. A
name becomes the model id, so use letters, digits, `.`, `_` and `-` (a leading
`@` is stripped; anything else is skipped with a warning). A pool cannot
contain another pool.

```jsonc
// model-pool.json (see model-pool.example.json)
{
  "pools": {
    "cheap-coders": ["litellm/bloodarrow-deepseek", "isoquant/glm-5.3-flash"],
    "reviewers": ["anthropic/claude-sonnet-4-6", "openai/gpt-5.2"]
  },
  "strict": false,         // true | ["reviewers"] blocks spawns on an empty pool
  "persistCounters": false // true shares the cycle across OMP processes
}
```

Then select a pool where you want it: `/model` → `pool/cheap-coders`, a role in
settings (`modelRoles.task: pool/cheap-coders`), `--model pool/reviewers`, or
an agent's `model:`. A thinking suffix carries over to members that have none:
`pool/reviewers:high` runs `openai/gpt-5.2:high`.

End an entry with `:fast` to run it on the provider's Fast tier, after any
thinking level: `openai-codex/gpt-6.3-astra:medium:fast`. Only the subagent
picked from that entry speeds up; the session that spawned it, the pool's other
entries and a second entry for the same model keep their speed. Fast uses more
of your plan or credits. It works for `openai`, `openai-codex` and `anthropic`
models that offer Fast. An entry runs at normal speed when a main session or a
direct `pool/<name>` request picks it, when the subagent is isolated in its own
worktree, and when OMP runs the subagent on a worker thread (from the ninth one
running at once).

A thinking level on a slot (`provider/model:high`) is a request, and OMP may
lower it for a subagent. Since OMP 19.8.5 a subagent never thinks harder than
the session that spawned it, whatever set its level: a pool slot, a role such
as `modelRoles.task: provider/model:high`, or an agent definition. A parent
running at `low` therefore starts a `:high` slot at `low`. That is OMP's
default, not something the pool changes. To let slots exceed the parent's
level, set `task.capEffortAtParent: false` (OMP 19.8.7 and later); a model
tagged `^provider/model:level` in the composer keeps its level either way.

`mainSessionRole` and `enableMainSessionRotation` are retired: a main session
rotates when its model is a pool (for example `modelRoles.default:
pool/reviewers`). If they are still in your file they are ignored with a
warning. Pools from an older config that are named after a role (`slow`,
`task`) no longer apply to that role by themselves; on the first main session
the extension names any such pool and the role setting that would select it.

Flat shorthand (`{ "slow": [...] }`) is also accepted. Sources, in precedence
order:

1. Programmatic `options` passed to the factory (tests / hosts) — runtime-only.
2. `OMP_MODEL_POOLS_JSON` — inline JSON (object with `pools` or flat map) —
   runtime-only.
3. `OMP_MODEL_POOL_CONFIG` — path to an explicit JSON file as above.
4. `<OMP agent dir>/model-pool.json` — the profile-scoped default file.
5. Empty.

Sources 1 and 2 are **runtime-only**: they live in memory, are never rewritten,
and any pool edit made against them is labelled runtime-only and lost when the
process exits. Sources 3 and 4 are authoritative files, so accepted edits are
saved back to them automatically (see *Automatic saving*). Because the two
runtime sources outrank every file, while they are in effect the editor changes
the in-memory pools only.

`stateFile` also honors `OMP_MODEL_POOL_STATE` when the option is unset. A
relative `stateFile` path resolves against the OMP agent dir, never the process
CWD, so processes started from different directories still share one cycle; a
leading `~` resolves against the home directory. The explicit config file
(`OMP_MODEL_POOL_CONFIG`) is the exception: a relative path there resolves
against the process CWD, as before. The profile default file always lives at
`<OMP agent dir>/model-pool.json`.

The agent dir follows OMP's own resolution rather than assuming the default
profile: the config root is `~/<PI_CONFIG_DIR or .omp>`, a named profile
(`OMP_PROFILE`, or the legacy `PI_PROFILE`) relocates it to
`<root>/profiles/<name>/agent`, and `PI_CODING_AGENT_DIR` applies to the
default profile only — a named profile ignores it. So **by default** two
profiles get separate counter files, and a profile does not write state into
another profile's directory. An explicit `stateFile` (or
`OMP_MODEL_POOL_STATE`) overrides all of that and is taken literally, so
pointing two profiles at one path deliberately shares their cycle. XDG
relocation is **not** followed; set `stateFile` explicitly on a host that moved
its agent directory with `omp config init-xdg`.

```bash
export OMP_MODEL_POOL_CONFIG=./model-pool.json
export OMP_MODEL_POOLS_JSON='{"cheap":["litellm/bloodarrow-deepseek","isoquant/glm-5.3-flash"]}'
omp --extension ./packages/model-pool/src/index.ts
```

### First-run setup

With no source configured the extension loads, reads nothing, and rotates
nothing. To give it a persistent home, either point `OMP_MODEL_POOL_CONFIG` at
a file, copy `model-pool.example.json` to `<OMP agent dir>/model-pool.json`, or
just open `/model-pool` and add a model to a pool: the first confirmed edit
creates the profile-scoped default file in the nested shape. Loading the
extension, running `status`/`doctor`, or opening the editor never creates a
file on its own.

### Automatic saving

Each accepted pool edit is its own transaction. When a file is authoritative,
the edit is written immediately: the file's unrelated top-level keys and
unedited selectors are preserved, an existing file keeps its flat-vs-nested
shape, and a newly created default file uses the nested shape. Writes are
serialized with an atomic-directory lock on the config path, re-read and
fingerprint-checked after the lock is acquired, written through an exclusive
temp file plus atomic rename, and the in-memory pools are replaced only after
the file commit succeeds — a failed save leaves both the file and the active
pools unchanged. A resolved path that collides with the counter state file is
refused.

If a higher-priority source is set but unusable — for example malformed
`OMP_MODEL_POOLS_JSON` — routing still fails open and falls through, but pool
editing is disabled until that source is repaired, so an accepted edit can never
be written to a lower-priority file the operator did not intend to be
authoritative.

## Commands

The extension registers one user command, `/model-pool` (registered as
`model-pool`). With no argument it opens the pool editor. It also accepts the
arguments `edit [pool]`, `pick`, `status`, `doctor`, and `help`; unknown
arguments print usage and change nothing.

### Pool editor

The editor shows every pool and its models as one list, with the roles and
agents that use each pool and the model its next pick starts on. Highlight a
row with ↑/↓ (Tab goes to the next pool) and press a key; the bottom line lists
the ones that work on that row.

- **On a model:** Enter swaps it for another, `a` adds one below it, Space picks
  it up so ↑/↓ can carry it and Space drops it, ←/→ change its thinking level,
  `f` turns the Fast tier on or off where OMP has one, and `d` removes it.
- **On a pool:** `a` adds a model at the end, `r` uses the pool for a role, and
  `d` deletes the pool after asking.
- **On any row:** `u` undoes the last change made in this editor, and Esc closes
  it. While you search, name, move or assign, Esc goes back to the list.

`edit <pool>` opens on that pool, or creates it by choosing its first model.
Every change is saved as its own transaction when a file is authoritative (see
*Automatic saving*), and the `pool/<name>` models are re-registered at once, so
a new pool appears in `/model` without a restart.

`r` saves the role through OMP's own settings, as `/model` does. A new `default`
role applies to new sessions; the current one keeps its model. "Used by" covers
roles, agent files and `task.agentModelOverrides`, not fallback chains.

The screen needs OMP's terminal UI. In RPC mode, or if this OMP cannot load it,
`/model-pool` uses OMP's selection dialogs instead, with a menu for the editor,
`pick`, `status`, `doctor` and `help`; those cannot assign roles or undo.

### Other commands

`pick` switches the active model of the **main** session only. It requires an
interactive session, refuses while the session is busy, lists the authenticated
models (with a case-insensitive filter once the list is large), re-verifies
authenticated membership immediately before applying, and reports success only
after the host confirms the new active model. Selecting the current model is a
no-op. It never touches pools or counters and never switches a child session's
model.

`status` includes the parent session's recorded child dispatches: the role
when supplied, the pool, the selected member and its slot. A dispatch records
the initial selection; OMP's task result and transcript identify the model
that completed the request if a fallback was needed.

`status` reports the effective configuration source, whether edits are writable
or runtime-only, the pools, the current model, the persistence mode, and the
resolved state path. `doctor` reports per-entry resolve and
authenticated-membership results, distinguishes an unreadable registry from a
readable empty one, and performs no writes. Every command re-reads the
configuration first, so it shows what is on disk.

The editor also accepts scripted commands: `add <pool> <selector>`, `set <pool> <selector>...`, `move <pool> <from> <to>`, `remove <pool> <slot>`, and `delete <pool>`. Slots are numbered from 1. Each slot can have its own thinking level. Member choices respect the configured model allow-list.

Use `maxFallbacks` to bound the additional eligible pool members a child can try after its first pick (default 1; 0 disables additional pool members).

## Behavior

- **Provider.** The factory registers provider `pool` with one model per pool
  (`pool/<name>`). Its context window and output limit are the smallest among
  the members that resolve (conservative defaults until a registry is seen), so
  a pool never advertises more than its weakest member takes. The registration
  is refreshed whenever the pools change.
- **Fresh config.** Every spawn, session start and command re-reads the
  configuration source first; an edit to the pool file applies to the very next
  pick. An unchanged source keeps runtime-only edits.
- `before_subagent_spawn`: looks only at the spawn's primary pattern. If it is
  `pool/<name>` (optionally `:<thinking>`), each pool entry is validated with
  `ctx.models.resolve` and must also appear in `ctx.models.list()`; failures
  are skipped. The handler picks the next eligible entry and returns
  `{ model: [picked, ...bounded eligible pool members, ...the spawn's own
  fallbacks], note: "pool/<name>[i/n]: picked" }`: the child starts on the pick
  and OMP's retry policy walks the rest if it fails, as separate attempts, never
  a switch inside one conversation. Any other spawn (a role alias, a real
  model, or a pool further down the fallback list) is returned untouched. An
  empty pool fails open (spawn unmodified, logged) unless `strict` covers it,
  in which case `{ block: true, reason }` refuses the spawn. The note shows in
  the task UI; pick details go to `pi.logger`.
- `session_start`: `before_subagent_spawn` never fires for the main session, so
  a main session whose model is `pool/<name>` is resolved here, gated on
  `ctx.agent?.kind === "main"` (checked via `kind`, never `depth`: `/tan`
  clones are subs at depth 0). It switches a **genuinely new** session only.
  `session_start` also fires for a loaded session, and overriding a restored
  model mid-conversation would invalidate prompt caches, so two signals both
  mean "loaded": the session header predates this process
  (`ctx.sessionManager.getHeader().timestamp`), or the entries already hold a
  user or assistant message. The header is the decisive one because it is the
  only thing that separates a resume from a new session: `/new` and
  `omp --session <path>` both materialize a transcript immediately for a session
  that is genuinely new, so a transcript existing proves nothing, while a path
  that cannot be statted would look absent and clobber a resume. Entries alone
  are not enough either: a new session legitimately carries `session_init`,
  title/mode/model and usage records, and another extension's `session_start`
  handler may already have appended its own with `pi.appendEntry`. An unknown
  answer also skips rather than guessing.
  Otherwise: pick from the pool, resolve the selector to a `Model` with
  `ctx.models.resolve()`, await `pi.setModel(model)`, and only notify once the
  host confirms it now reports that model. A refusal (`false`), an unresolvable
  selector, or a host that keeps a different model logs a warning and leaves the
  model alone — none of them is reported as a rotation.
- **Direct calls.** Anything that calls `pool/<name>` itself rather than through
  a spawn or a fresh session (commit messages, memory, a resumed session still
  on the pool) goes through the provider's own transport: it picks one member,
  pins it to that session id so later turns stay on it, fetches that member's
  credential from the host registry, and replays the request on it. A call
  without a session id takes the next member each time. If the attempt fails
  (anything except a caller abort), the pin is released and the failed member is
  skipped by that session's next pick while another eligible member remains; the
  shared cursor alone could point back at it. A closing session releases its
  pins too.
- Handler errors fail open (log, return nothing) unless `strict` applies.
- `strict` hard-blocks only when the model registry actually answered and none
  of the pool's entries are authenticated. An unreadable registry (no
  `ctx.models`, or a throwing `list()`) is a transient failure and always fails
  open, never a refusal.
- Authenticated membership is required, not just resolution: an entry that
  resolves but is absent from `ctx.models.list()` is unavailable, including
  when the list is readable but empty. A missing or throwing registry still
  fails open.
- Host compatibility: routing hooks are registered before optional command
  registration, so a host without command registration keeps rotating pools and
  gets a compatibility warning instead of failing. A host without
  `registerProvider` cannot show pools as models, so nothing routes, and the
  extension logs that once. Commands that mutate state require an interactive
  main session; non-interactive contexts never open dialogs or mutate
  configuration.

## Counter semantics

- Strict in-order round-robin per pool. Random / shuffle-bag is out.
- The cursor is an index into the **configured** pool, stored modulo its
  length, so it stays bounded. An entry that is temporarily unauthenticated is
  skipped without re-phasing the rotation, and a pool with nothing eligible
  consumes no cursor step. Modding a filtered list instead re-phases the cycle
  whenever availability changes, which emits a duplicate pick at the swap.
- Module-level `Record<string, number>`, shared in-process across every
  session this OMP binds. Parallel spawns advance in handler-execution order
  (nondeterministic under concurrency).
- By default the counters are **in-memory only**: separate OMP processes never
  share, and restarting OMP resets the cycle. Set `persistCounters: true` to
  continue one cycle across sequential `omp` processes (each launch is a fresh
  OS process), which is the usual case for `omp -p`.
- With `persistCounters: true` the pick becomes a read-modify-write against
  `stateFile` (`~/.omp/agent/model-pool-state.json` by default),
  serialized by an atomic-directory lock so parallel processes on the **same
  machine and filesystem** never draw the same slot. The lock is not
  distributed: state is not shared across machines, and a network filesystem
  with weak attribute caching weakens the staleness check.
- The lock is never broken on a timeout. It records its owner's pid, and is
  reclaimed only when that process is provably gone (or when an ownerless lock
  — a crash between `mkdir` and the ownership stamp — is older than two
  minutes). Reclaiming claims the lock by atomic rename and re-verifies the
  owner, so a live-but-slow holder cannot lose its lock; release is
  token-guarded, so a holder whose lock was reclaimed never deletes its
  successor's.
- Every failure is fail-open: a bad read/write logs and falls back to the
  in-memory counter, and a state file that is malformed or carries an unknown
  `version` is left untouched for the operator to repair or delete rather than
  silently reset.
- The state file is written as `version: 2`. A `version: 1` file — written by
  the earlier release, which also used a different extension name — is
  **replaced, not reinterpreted**: v1 stored an unbounded running count that
  was reduced modulo the *filtered* list of authenticated entries, while v2
  stores an index into the *configured* pool, so the same integer means a
  different slot and no translation is sound. Rotation restarts from a fresh
  cursor, the old file moves to `<stateFile>.v1.bak` so nothing is destroyed,
  and persistence keeps working. Only a schema we positively identified is
  superseded this way; a file we cannot recognize at all is left alone, as
  above.
- Revived / resumed children do not advance (the event fires once per new
  child, never on revive/resume).
- Every path that picks from a pool (spawns, fresh main sessions, direct calls)
  shares that pool's counter.
- Editing a pool never advances or resets a cursor. Duplicate entries are
  preserved as distinct configured slots, and removing the last entry deletes
  the pool after confirmation; anything still set to `pool/<name>` then stops
  resolving. A direct-request pin survives an edit that keeps its member (a
  reorder, or adding an unrelated entry), so a live session does not change
  models mid-conversation; it is dropped when the pinned member leaves or the
  pool is deleted.


## Controls

| Variable | Effect |
|---|---|
| `OMP_MODEL_POOL_CONFIG` | Path to an explicit JSON config file |
| `OMP_MODEL_POOLS_JSON` | Inline JSON config (runtime-only) |
| `OMP_MODEL_POOL_STATE` | Counter state file for `persistCounters` |

## Development

```bash
npm run build            # from the repo root (or: npm run build -w packages/model-pool)
npm run build && node --test packages/model-pool/test/*.test.mjs
```
