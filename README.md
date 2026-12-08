# omp-model-pool

This workspace contains two [oh-my-pi](https://github.com/can1357/oh-my-pi)
extension packages:

| Package | Extension | What it does |
|---|---|---|
| [`packages/model-pool`](packages/model-pool) | `omp-model-pool` | Create a named model pool and select it in OMP or assign it to a role. |
| [`packages/skill-hints`](packages/skill-hints) | `omp-skill-hints` | Suggest relevant skills for a prompt without loading them. Install and disable steps are in [its README](packages/skill-hints/README.md). |

## Install

Install the package:

```bash
omp install ./packages/model-pool
# or, from the package dir in a dev checkout: `omp install .`
# or, for a dev checkout:
omp --extension ./packages/model-pool/src/index.ts
```

The package declares `omp.extensions: ["./src/index.ts"]` in its manifest, so no
OMP fork is required. Distribute it via npm or a Git/marketplace entry.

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
real installed OMP (CI pins v19.4.9) runs against it. The native picker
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
mismatch fails the suite. CI pins a published `omp-linux-x64` release asset
(kept up to date by Renovate with its matching `SHA256SUMS.txt` digest) and
verifies its SHA-256 before use.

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
