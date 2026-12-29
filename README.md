# omp-model-pool

This workspace contains three [oh-my-pi](https://github.com/can1357/oh-my-pi)
extension packages and a package of shared rules, and is also an OMP plugin
marketplace that installs them:

| Package | Plugin | What it does |
|---|---|---|
| [`packages/model-pool`](packages/model-pool) | `model-pool` | Create a named model pool and select it in OMP or assign it to a role. |
| [`packages/skill-hints`](packages/skill-hints) | `skill-hints` | Suggest relevant skills for a prompt without loading them. |
| [`packages/search-guard`](packages/search-guard) | `search-guard` | Teach agents to write semantic queries for Exa, Firecrawl and Tavily search. |
| [`packages/rules`](packages/rules) | `rules` | Shared rules: reply formatting, commit messages that say why, and looking at the desktop before guessing. |

## Install

### Managed installations

On a machine with `~/.agentic-configuration/enrolled`, [agentic-configuration](https://github.com/MooseGooseConsulting/agentic-configuration) owns the marketplace revision and the fleet's plugin versions. Change the pins in its `fleet.json` and test them together. Run `agentcfg pull --check` to preview the approved pins and `agentcfg pull` to apply them. Keep using the current fleet-managed rules until the fleet [migrates them to the rules plugin](packages/rules/README.md#install). The installation and auto-update commands below are for standalone hosts.

### Standalone installation

Add this repository as a marketplace, then install the plugins you want. OMP
copies each plugin from the `main` branch into its own plugin cache, so a
feature branch checked out on your machine never runs in your sessions.

```bash
gh auth setup-git   # once, so git can read the private repository
omp plugin marketplace add MooseGooseConsulting/omp-model-pool
omp plugin install model-pool@omp-model-pool skill-hints@omp-model-pool search-guard@omp-model-pool rules@omp-model-pool
```

If you already use loose copies of the OMP rules, follow the
[one-time migration](packages/rules/README.md#migrate-existing-rules) after
installing the rules plugin.

#### Update

Let OMP update the plugins by itself. Run this once on a standalone machine.

```bash
omp config set marketplace.autoUpdate auto
```

When OMP starts, it refreshes a marketplace whose copy is a day old or older and
installs each plugin whose version on `main` went up. The new code loads the
next time OMP starts, so a release reaches a machine within about a day and two
OMP starts. This also updates plugins from other marketplaces you added.

To update a machine now:

```bash
npm run live:update
```

That refreshes the marketplace from `main` and reinstalls each plugin you have
installed, whether or not a new version was released; a plugin you did not
install is skipped. Restart OMP afterwards.

#### Try a branch without installing it

```bash
omp --no-extensions -e ./packages/skill-hints
```

Do not `omp install ./packages/<name>` or `omp plugin link` a working checkout
for daily use: that links the checkout, so whatever branch is checked out runs
in every session.

#### Moving from a linked checkout

If you linked the packages earlier, or copied `search-guard` into
`~/.omp/agent/extensions/`, remove those first; a marketplace install is
refused while a package of the same name is linked.

```bash
omp plugin uninstall omp-model-pool
omp plugin uninstall omp-skill-hints
rm -r ~/.omp/agent/extensions/search-guard
rm ~/.omp/agent/rules/exa-firecrawl-no-search-operators.md
```

The rule file is no longer used: it blocked `site:` on Firecrawl, which
supports it, and the guard now handles operators per tool.

### Versions and releases

One pull request is one release. There is no separate release pull request.

1. **Title the pull request as a conventional commit**, for example
   `feat(skill-hints): …` or `fix(model-pool): …`. The squash merge uses the
   title as the commit message, and the title decides the release:
   `feat` is a minor release, `fix` and `perf` a patch release, and a breaking
   change (`feat!:`) a minor release while the version is below 1.0. `docs`,
   `chore`, `ci`, `test` and `refactor` release nothing.
2. **The Version bump workflow adds the bump to the pull request.** For each
   package the branch changes (measured from where it left `main`), it commits
   the new `package.json` version, the `package-lock.json` entry and one
   `CHANGELOG.md` line, bumped from the version on `main`. It runs again on
   every push and title edit, so the bump always matches the title, and it
   starts CI on the bumped commit so the checks show on the pull request.
   A title that is not a conventional commit fails the check. A new package
   keeps the version it is added with, and a version raised by hand (for
   example to 1.0.0) is kept, even after the workflow has bumped the pull
   request. A hand-set version that a title could also produce (the next
   minor or patch, or the next major from 1.0 on) is taken as the workflow's
   and follows the title.
3. **Wait for the Version bump check and CI, then merge.** The merge is the
   release: machines with `marketplace.autoUpdate auto` install a plugin when
   its version on `main` goes up. A pull request merged before the bump
   commit lands ships without a version change.
4. **After CI passes on `main`, the Release workflow tags each new version**
   at the merge that introduced it and publishes a GitHub release with its
   changelog section, for example `omp-skill-hints-v0.4.0`. A version that
   `main` moved past before its CI finished is tagged too. Nothing is
   published to npm.

Two open pull requests that change the same package both bump from the same
version and conflict in its `CHANGELOG.md`. After the first merges, rebase the
second onto `main`, take `main`'s side of the conflict, and push; the workflow
works the bump out again. The bump uses `main`'s copy of `scripts/release/bump.mjs`, never the pull
request's, and commits only `package.json`, `CHANGELOG.md` and
`package-lock.json`. A pull request from a fork cannot be pushed to, so its
check fails until the bump is committed by hand:
`git fetch upstream main && node scripts/release/bump.mjs --base upstream/main --title "<title>" --pr <number>`. 

To roll back, revert the change in a pull request titled `fix: …`. OMP only
moves a plugin to a higher version, so a rollback ships as a new patch release,
not by deleting a tag.

### Upgrading from a checkout that had `mistral-live`

`packages/mistral-live` (`omp-mistral-live`) was removed. If you installed it, run
`omp plugin uninstall omp-mistral-live` and drop any `--extension` path or
`extensions:` entry pointing at `packages/mistral-live/src/mistral-live.ts`, since
that file no longer exists. `OMP_MISTRAL_LIVE_BASE_URL` and
`OMP_MISTRAL_LIVE_DISABLE` no longer do anything: Mistral models come from OMP's
own catalog again.

## Create and assign a pool

Run `/model-pool edit cheap-coders` and add the models you want to rotate through. In OMP’s role settings, select `pool/cheap-coders` for the role that should use it. You can also select the pool directly with `/model` or `--model pool/cheap-coders`.

When upgrading, explicitly assign any pool you used to apply by role name. See the [model-pool guide](packages/model-pool/README.md) for configuration, rotation, fallback and migration details.

## End-to-end test against a real OMP (offline)

```bash
npm run test:e2e
```

Deterministic and offline: a Node loopback server implements OpenAI-style
`/v1/chat/completions` for a generated `agentDir/models.yml` provider, and a
real installed OMP (in CI, the latest OMP release) runs against it. The native picker
walkthrough uses Bun 1.4.4 to drive OMP in a pseudoterminal. No
credentials and no network leave the process — the fixture is the only
inference endpoint, and proxy variables point away from the internet.

Every assertion is taken from the host's own record, never the extension's log:

- a fresh session rotates a `[B, A]` pool, asserting the assistant turn ran on
  `B` with `reasoning_effort: "high"`, then on `A` with no effort, and that the
  durable cursor reads `1` then `0`;
- an exact `--resume` of the second transcript adds one turn on `A` and leaves
  the cursor at `0`;
- delegation through the real `task` tool produces one child transcript per
  spawn, located by `parentSession`, so `slow-a:high` → `slow-b` → `slow-a`
  proves in-process wraparound on the selected pool;
- a pool whose only entry is unavailable leaves the spawn on its pinned model
  (fail open) without a wire request for the missing entry;
- `test/e2e/picker-rpc.mjs` drives `/model-pool` over `omp --mode rpc` with
  zero typed inputs (exercising real `Bun.YAML` + `Bun.Glob`, automatic
  thinking-prompt skip for `reasoning: false`, and `Change thinking level…`)
  and chains two `omp -p` turns against the loopback server using the saved
  `model-pool.json`.

An absent binary, a timeout, a CLI error, a malformed transcript or a model
mismatch fails the suite. CI downloads `omp-linux-x64` from the latest OMP
release and checks it against that release's `SHA256SUMS.txt`, on every push
and once a day, because machines install new OMP releases by themselves. A
failed daily run opens or comments on the issue "CI fails on the latest OMP",
and nothing is released until CI passes again.

## Live gateway smoke test (optional)

```bash
npm run test:live
```

The only check that talks to a real provider. It is deliberately narrow and
free-only:

- routes must be marked free by the provider's own catalog (`isFree` for Kilo)
  *and* carry all-zero monetary fields. Live catalogs return prices as strings
  (`"0"`), so zero is accepted as a number or a numeric string; `"-1"`, blank,
  boolean and null pricing are unknown, never free. IDs must be concrete
  `owner/model:free` entries — routing aliases and upstream pins are rejected;
- credentials come from `KILO_API_KEY` / `OPENROUTER_API_KEY` when exported.
  Credentials are environment-only: they are never extracted from OMP's
  configuration or profile, a key is never printed, never written to disk and
  never placed in the sandbox environment;
- a test-only loopback relay admits only the allowlisted chat path and exact
  model id, forwards only `messages`, `model`, `stream` and a bounded
  `max_tokens` with the real bearer, and never retries; the sandbox knows only
  the verified free rows, so no fallback can reach a paid model;
- two fresh processes rotate `[B, A]` using an explicit pool selector,
  asserting the assistant turn's recorded model and the durable cursor (`1`
  then `0`), then an exact `--resume` must not re-rotate.

A provider failure may skip a turn only when the relay observed the matching
admitted request, and a skip is reported as a skip — never as a pass. Missing
credentials, unavailable catalogs or fewer than three verified free routes skip
with the reason. Anything else that goes wrong fails.

`OMP_LIVE_ROUTES=a,b,c` pins the trio (pin, B, A); each is still verified, and a
malformed or proven-unfree selection fails instead of silently choosing
another route.

## API (tests / hosts)

```ts
import pool, { configurePools, resetCounters, getCounters, getPools, resolveStateFilePath } from "./packages/model-pool/src/index.ts";
configurePools({ pools: { slow: ["p/a", "p/b"] }, strict: false, persistCounters: false });
resetCounters(); // mirrors an OMP restart (in-memory counters only)
```

`configurePools` is a deliberate replacement of the active configuration and
outranks every file source. Options passed to the factory and
`OMP_MODEL_POOLS_JSON` are runtime-only: they are never written back, and UI
edits made against them are labelled runtime-only.
