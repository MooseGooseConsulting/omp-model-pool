# Evaluating the skill-hints judge

These scripts test what the judge is asked on real prompts. They were designed, written and run on 2026-12-21 by an agent that was kept separate from the author of the question: it chose the cases, the labelling method and the measures, wrote the labellers' instructions, and fixed its case list and answer key before reading any version's wording. The results are in [docs/skill-hints/evaluation.md](../../../docs/skill-hints/evaluation.md).

Keep that separation when rerunning: whoever changes the question should not also pick the cases, label them or score them.

Nothing here contains session text. The scripts read your own OMP session files and write everything derived from them to `data/` next to this file, which git ignores. Do not commit it.

## Rerun

All paths are relative to this folder.

1. Add a detached worktree per version under `builds/<name>` (for example `git worktree add --detach builds/main origin/main`), compile each with `tsc -p tsconfig.json` in its `packages/skill-hints`, and list the names in `VERSIONS` in `scripts/lib.mjs`.
2. Get the installed skills from a running OMP: `CATALOG_OUT=<absolute path>/data/catalog.raw.json omp -p --no-session -e catalog-ext/index.ts "say ok" < /dev/null`. Write `data/catalog.json` from the entries whose `hide` is not true.
3. `node scripts/extract.mjs`, then `select.mjs`, then `prepare.mjs`: index every real prompt, pick the cases and the held-out part by hash, and build each version's request with that version's own compiled code.
4. Labels: build `data/label/instructions.txt` from `scripts/labeller-instructions.template.txt` plus the catalog; `node scripts/make-batches.mjs 4`; `scripts/run-labels.sh` (resumable; it runs three labelling models through `omp -p` with extensions off); `node scripts/labels.mjs` writes the answer key. Freeze it before the next step.
5. For each version, with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_WORKERS_AI_API_TOKEN` in the environment: `node scripts/call-judge.mjs <version> --tag=run1`. The judge model is read from the `judge` role in `~/.omp/agent/config.yml`.
6. `node scripts/score.mjs`, then `curves.mjs`, `operating.mjs`, `recorded.mjs`, `bykind.mjs`, `byskill.mjs`, `randomonly.mjs`, `sensitivity.mjs` and `agreement.mjs`.

## Files

| File | What it does |
|---|---|
| `scripts/lib.mjs` | Shared helpers: paths, held-out hash, build loader, transcript trimming, skill-read detection |
| `scripts/survey.mjs` | Counts session files, prompts, reads and hints |
| `scripts/extract.mjs` | Indexes every real prompt with its recorded behaviour |
| `scripts/select.mjs` | Picks the cases and the held-out flag |
| `scripts/prepare.mjs` | Builds each version's request, shortlist and digest |
| `scripts/make-batches.mjs`, `label-one.sh`, `run-labels.sh` | Write the labeller batches and run the labellers |
| `scripts/labeller-instructions.template.txt` | The labellers' instructions |
| `scripts/labels.mjs` | Parses labels and writes the answer key |
| `scripts/call-judge.mjs` | Calls the judge |
| `scripts/score.mjs` | Scores, fits cut-offs, runs the held-out bootstrap |
| `scripts/curves.mjs`, `operating.mjs`, `ship34.mjs` | Cut-off sweeps and hints per 100 prompts |
| `scripts/recorded.mjs`, `bykind.mjs`, `byskill.mjs`, `randomonly.mjs` | Breakdowns: against recorded skill reads, main vs subagent, by skill, random prompts only |
| `scripts/sensitivity.mjs`, `agreement.mjs` | Scoring under four answer keys; labeller agreement |
| `catalog-ext/index.ts` | Throw-away OMP extension that writes the active skills to a file |

Three small edits were made to the scripts after the run, none to how anything is chosen or scored: absolute paths were replaced with the home folder and this folder; a comment naming a private secret store was reworded; and, after code review, `labels.mjs` now stops when a labeller has not answered every case, where before it would have counted the gap as "no skill applies". In the recorded run all three labellers answered all 269 cases, so the answer key is unaffected.
