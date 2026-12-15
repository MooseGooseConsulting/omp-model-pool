# omp-model-pool

This workspace contains three [oh-my-pi](https://github.com/can1357/oh-my-pi)
extension packages, and is also an OMP plugin marketplace that installs them:

| Package | Plugin | What it does |
|---|---|---|
| [`packages/model-pool`](packages/model-pool) | `model-pool` | Create a named model pool and select it in OMP or assign it to a role. |
| [`packages/skill-hints`](packages/skill-hints) | `skill-hints` | Suggest relevant skills for a prompt without loading them. |
| [`packages/search-guard`](packages/search-guard) | `search-guard` | Teach agents to write semantic queries for Exa, Firecrawl and Tavily search. |

## Install

Add this repository as a marketplace, then install the plugins you want. OMP
copies each plugin from the `main` branch into its own plugin cache, so a
feature branch checked out on your machine never runs in your sessions.

```bash
gh auth setup-git   # once, so git can read the private repository
omp plugin marketplace add MooseGooseConsulting/omp-model-pool
omp plugin install model-pool@omp-model-pool skill-hints@omp-model-pool search-guard@omp-model-pool
```

### Update

Let OMP update the plugins by itself. Set this once on every machine:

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

### Try a branch without installing it

```bash
omp --no-extensions -e ./packages/skill-hints
```

Do not `omp install ./packages/<name>` or `omp plugin link` a working checkout
for daily use: that links the checkout, so whatever branch is checked out runs
in every session.

### Moving from a linked checkout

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

Releases are automatic. When CI passes on the tip of `main`, the Release
workflow lets [release-please](https://github.com/googleapis/release-please)
work out each changed package's version from the commit messages, merges its
release pull request (new `package.json` version and `CHANGELOG.md`) and tags
the package, for example `omp-skill-hints-v0.2.1`. A `feat` commit makes a minor
release while the version is below 1.0, a `fix` a patch release; `docs`, `chore`,
`test`, `ci` and `refactor` commits release nothing. Nothing is published to npm:
machines install from `main`, so the merged version bump is the release.

Review bots comment on the release pull request's changelog. The org ruleset
requires every review thread to be resolved, so the workflow resolves bot
threads and lists them in the run summary; a thread from a person stops the
release until it is resolved. The workflow needs the repository setting "Allow
GitHub Actions to create and approve pull requests".

The release commit itself does not run CI: the workflow's token does not
start workflows. It changes only versions and changelogs, and it is merged
only onto the commit CI just passed, while that commit is still the tip of
`main`. A release that was held back, for example by a person's review thread,
is retried after the next passing CI run, including the daily one.

release-please tags a merged release by reading the release pull request's
description, so a review bot must not replace it (in Kody, ignore the title
keyword `chore: release main`). The workflow refuses to merge a release pull
request whose description is no longer release-please's, and while a merged
release is untagged it fails and releases nothing else; otherwise
release-please would propose the same changes again as a new version.

To roll back, revert the change in a commit typed `fix:`. OMP only moves a
plugin to a higher version, so a rollback ships as a new patch release, not by
deleting a tag.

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
