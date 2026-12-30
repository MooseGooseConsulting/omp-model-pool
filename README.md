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
3. **Wait for both platform checks and `verify-versions` on the final commit.**
   The latter uses the base branch's calculator to check the PR title, versions,
   lock and changelogs. If the bump bot pushes a correction, its new head
   needs its own checks. A branch dispatch must identify exactly one open
   PR to `main` at that head or version verification fails.
   Standalone machines using `marketplace.autoUpdate auto`
   can pick up a version increase on `main` before a GitHub tag exists.
4. **The Release workflow checks each version's introducing merge**, not
   just today's tip. The latest full CI run on that exact `main` SHA must pass
   both platforms, Live provider acceptance, Langfuse acceptance and Native
   judge quality. After an outage use **Re-run failed jobs**. GitHub includes
   the earlier successful jobs in the new attempt. Release checks all required
   jobs and their critical steps in that latest attempt only.
   A skipped step, a different run's results, a newer commit or an offline
   dispatch cannot supply missing evidence. After successful full CI,
   Release verifies the triggering revision even if no version changed.
   Starting Release manually only scans for untagged versions. In either case
   a backfill needs its own introducing revision's proof. It tags the merge
   (e.g. `omp-skill-hints-v0.4.0`) and publishes its changelog on GitHub,
   not npm. This gates release records, not marketplace access to `main`.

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

Run `/model-pool edit cheap-coders` and choose the models you want to rotate through. Then highlight the pool’s name and press `r` to use it for a role. You can also select the pool directly with `/model` or `--model pool/cheap-coders`.

When upgrading, explicitly assign any pool you used to apply by role name. See the [model-pool guide](packages/model-pool/README.md) for configuration, rotation, fallback and migration details.

## What CI proves

GitHub requires `build-test (ubuntu-latest)`, `build-test (windows-latest)`
and `verify-versions` before merging to `main`. These checks require no
inference credentials. They cannot establish provider availability or quality.

Linux and Windows compile the TypeScript packages and run the Node tests
and host scenarios below. Coverage upload is reporting, not a quality threshold.
The direct-pool test reads back the saved edit. A missing cursor is distinct
from a malformed state file. The rule tests check the command's side effect,
and both rules and hints exercise a negative judgment as well as a positive one.
Scripted replies verify delivery, not the quality of a model's decisions.

For historical comparison only: [the pre-enforcement audit at `2fcc38f`](docs/deterministic-audit.md)
grades the old assertions, including ones since replaced.

## End-to-end test against a real OMP (offline)

```bash
npm run test:e2e
```

Real OMP runs with a temporary configuration and deterministic loopback
fixtures for inference and MCP. The picker walkthrough uses Bun 1.4.4 to drive
OMP in a pseudoterminal. The fixtures use synthetic prompts and dummy
credentials. The marketplace test needs Git history through `6e735648`
and `tar`. Its target is committed `HEAD`, not uncommitted files.

These checks use transcripts, HTTP captures, stored configuration and tool results:

- a fresh session rotates a `[B, A]` pool, asserting the assistant turn ran on
  `B` with `reasoning_effort: "high"`, then on `A` without inheriting `high`, and that the
  durable cursor reads `1` then `0`;
- an exact `--resume` of the second transcript adds one turn on `A` and leaves
  the cursor at `0`;
- delegation through the real `task` tool produces one child transcript per
  spawn, located by `parentSession`, so `slow-a:high` → `slow-b` → `slow-a`
  proves in-process wraparound on the selected pool;
- a pool whose only entry is unavailable leaves the spawn on its pinned model
  (fail open) without a wire request for the missing entry;
- `test/e2e/picker-rpc.mjs` drives `/model-pool` over `omp --mode rpc` with
  a typed pool name and menu selections (exercising real `Bun.YAML` + `Bun.Glob`, automatic
  thinking-prompt skip for `reasoning: false`, and `Change thinking level…`)
  and chains two `omp -p` turns against the loopback server using the saved
  `model-pool.json`;
- skill-hints calls OMP's native judge with a synthetic skill and forwards the
  selected hint on the next chat request;
- search-guard blocks a keyword-only query and lets a complete question reach
  the local Tavily-shaped MCP server, both as a direct tool and through OMP's
  default Bash command mounting;
- the rules plugin installs from the marketplace into a temporary profile,
  loads its prompt rules and calls the native judge for the scripted commit.
  A later shell command with a message flag produces no rule warning;
- a fresh profile installs all four plugins from an unmodified Git archive
  of the checked-out revision. A second profile upgrades the three published
  `0.3.0` extensions to that same revision. Only the **starting** rules
  package uses a synthetic older version because it has no previous release.
  The suite requires the four expected plugin names and sources independently
  of what the catalog advertises. Both profiles exercise skill hints and search
  interception from the installed plugins, alongside file checks, rendered
  rules, preserved pool state and rotation. No source extension overrides.
  It doesn't test GitHub cloning, automatic rollout or fleet configuration.

CI downloads the latest upstream Linux x64 and Windows x64 OMP binaries and
checks each against the release's `SHA256SUMS.txt`. It runs the suite on pull
requests, pushes to `main`, and daily. A failed daily run opens or comments on
the issue "CI fails on the latest OMP". Release publishing waits for passing CI.

## Live provider acceptance

```bash
OMP_LIVE_KILO_ANONYMOUS=1 OMP_LIVE_REQUIRE_INFERENCE=1 npm run test:live
```

On `main`, pushes and the daily run include **Live provider acceptance**,
**Native judge quality** and **Langfuse acceptance**. Check **Also verify real
inference** for the same checks in a manual run on `main`. A branch with an
open PR can select disposable Langfuse separately without provider secrets.
PRs and offline dispatches receive no inference credentials.
The anonymous command above checks rotations and
resume only. To exercise the full provider job locally, also supply the
restricted key below and set `OMP_LIVE_REQUIRE_OPENROUTER=1`.

Set `OPENROUTER_API_KEY` in the `openrouter-live` GitHub environment, restricted
to `main`. Use an inference key with a $0 limit including BYOK, never a management
key. Use a dedicated OpenRouter workspace without BYOK credentials so requests
cannot be routed to your own upstream provider accounts. The job checks the cap,
then probes up to six verified free models per provider with a short synthetic
request. It prefers two models from OpenRouter's account-filtered catalog,
reserving one with tools for resume, the function check and the child. If
only one answers, anonymous Kilo can supply a different model for the first
turn. OpenRouter must serve a rotation and the resume. No model names are
pinned in CI. Monitor the expiration date printed in the run. If the approved
models disappear or lack tool support, refresh the workspace guardrail using
the current free catalog. Rotate the inference secret before expiry; never
raise the spending limit to get a green run.

- routes must be marked free by the provider's own catalog (`isFree` for Kilo)
  *and* carry all-zero monetary fields. Live catalogs return prices as strings
  (`"0"`), so zero is accepted as a number or a numeric string; `"-1"`, blank,
  boolean and null pricing are unknown, never free. IDs must be concrete
  `owner/model:free` entries — routing aliases and upstream pins are rejected;
- locally, export `KILO_API_KEY` or `OPENROUTER_API_KEY` for authenticated runs,
  or use the anonymous Kilo command above. The sandbox never receives these keys;
- a test-only loopback relay admits only the allowlisted chat path and exact
  model id. It forwards the messages and model with fixed streaming,
  temperature and token settings. The relay never retries; OMP itself can.
- each fresh process must answer a random token exactly, on the correct
  model, with a successful response and clean stop. Cursors must be `1`
  then `0`. Resume must append a new suffix to the prior token **without**
  being given that token again, on the same route, without consuming a slot;
- the OpenRouter job also requires one structured call to a synthetic function
  with exact arguments, then the exact nonce generated after the call. This
  checks the provider protocol directly, not OMP's own tool execution;
- separately, a scripted parent uses OMP's real `task` tool. The first child
  route returns a controlled HTTP 400. The linked child must recover via
  OpenRouter, answer exactly and deliver the result, consuming one pool slot.
  This does not test autonomous delegation or a real provider outage.

With `OMP_LIVE_REQUIRE_INFERENCE=1`, both rotations and the resume must
complete against the selected real models. An unavailable catalog, a rate
limit, or too few free routes can leave the workflow red even when offline CI
is green. Local runs without strict mode report provider unavailability as a skip.

`OMP_LIVE_ROUTES=provider/owner/b:free,provider/owner/a:free` fixes the rotation
order instead of discovering models. A third selector at the front is also
accepted for existing configurations. Every selector is verified, and malformed
or proven-unfree selections fail instead of silently choosing another route.

## Skill-hints: scoring and quality are separate

**Langfuse acceptance** starts an ephemeral self-hosted project on a Linux
runner. Run `bash test/live/langfuse-stack.sh` after building with `OMP_BIN`
set, on a disposable Linux machine with Docker Compose. It uses generated
credentials and synthetic prompts. A scripted judge makes the outcome known;
the OMP exporter and score writer are real. The test correlates traces,
observations and scores for unread hints (`hint_followed=0`), actual skill
reads after a hint (`hint_followed=1`) and reads without a hint (`missed_hint=1`).
Full capture must contain the prompt marker; disabled capture must omit it.
This tests neither production retention nor a production deployment.

**Native judge quality** uses the `skill-hints-judge` environment restricted
to `main`. Set `LITELLM_API_KEY` to a homelab LiteLLM key limited to the
`judge-local` model on `/v1/systemone`. Locally use `npm run test:judge`.
Each full run sends 30 requests to that self-hosted judge (Kev-27B), so it uses
no provider quota but needs the homelab to be up, and says nothing about the
hosted judge a user may have configured. The first request can take minutes
while the model loads. Only [fixed synthetic cases](test/live/judge-cases.mjs)
and six skill descriptions are used, with the shipped question, picker and
default thresholds. No user history is uploaded.

Against a fixed reference of 12 correct positives and one false alarm on
12 negatives, allow at most one additional miss and one additional false
alarm. Require ≥80% precision, at least one correct positive in each category,
and no category with both negatives misclassified. The six separate context
switches allow at most two false alarms. Any service or format error fails.
These small regression checks don't measure field accuracy, run OMP's
catalog selection or replace the
[evaluation on real prompts](docs/skill-hints/evaluation.md).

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
