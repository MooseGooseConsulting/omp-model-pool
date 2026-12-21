# Evaluation of the judge question, 2026-12-21

This is the report of an independent evaluation of what skill hints asks its judge. The evaluator was an agent kept separate from the author of the question. It chose the cases, the labelling method and the measures, and fixed its case list and answer key before reading any version's wording. The numbers below are its own. The scripts that produced them and the command to replay the evaluation arrive in a follow-up pull request.

## What it found

- **The data cannot rank the versions once each has a sensible cut-off.** Five versions were scored: the earlier one-yes/no-per-skill question and four wordings of the multiple-choice question. Tuned, they all land within each other's error bars. There are only 59 right answers in the whole set and 11 in the held-out part.
- **The one solid result is about the cut-off.** A multiple-choice version with a cut-off of 0.6 hints on about half of ordinary prompts, and most of those hints are wrong. Near 0.9 and above, hints are rare and mostly right.
- **Almost no prompt needs two skills.** One case in 269 had two right skills.
- **Text cut mid-character broke requests.** The judge service rejected 3 of 269 requests from the first three multiple-choice versions because the conversation digest ended in half a character. The shipped version makes the text well-formed first, and none of its 269 requests failed.

## The versions

| Name | What it is |
|---|---|
| `main` | One yes/no question per skill (the version before this change) |
| `d333` | Multiple choice, first wording: "pick the skill the request directly requires"; "none" lists ordinary work, a sanity check, a lookup, delegation |
| `b64c` | Multiple choice, second wording: "the skill whose description matches what the request is asking"; winner plus runners-up |
| `6c32` | Multiple choice, third wording: which description covers what the conversation and request show is "being asked for or worked on" |
| `34e4` | Multiple choice, fourth wording, **shipped**: which description covers what the request is asking for, read with the conversation; only the top skill is hinted |

## Results

Each hint is counted as right, wrong or arguable against the labels; "missed" is a right skill that got no hint.

**At each version's default cut-offs when tested** (hints / right / wrong / arguable / missed):

| Version (cut-off main / subagent) | Held-out, 74 cases | All 269 cases |
|---|---|---|
| `main` (0.8 / 0.9) | 3 / 3 / 0 / 0 / 8 | 12 / 12 / 0 / 0 / 47 |
| `d333` (0.8 / 0.9) | 2 / 2 / 0 / 0 / 9 | 14 / 10 / 3 / 1 / 49 |
| `b64c` (0.6 / 0.75) | 40 / 10 / 20 / 10 / 1 | 137 / 46 / 65 / 26 / 13 |
| `6c32` (0.6 / 0.75) | 46 / 10 / 27 / 9 / 1 | 174 / 49 / 95 / 30 / 10 |
| `34e4` (0.6 / 0.75) | 39 / 10 / 21 / 8 / 1 | 142 / 50 / 68 / 24 / 9 |

On 170 randomly chosen ordinary prompts, `main` gave no hint at all, `b64c` hinted on 73, `6c32` on 84 and `34e4` on 75 (47 of those wrong). The 0.8 / 0.9 defaults of `main` and `d333` are too high: they find about a fifth of the right skills. The 0.6 / 0.75 defaults are far too low for the other three.

**Cut-offs fitted on the 195 development cases, then scored on the held-out 74:**

| Version | Fitted main / subagent | Hints / right / wrong / arguable / missed |
|---|---|---|
| `main` | 0.70 / 0.55 | 9 / 6 / 1 / 2 / 5 |
| `d333` | 0.60 / 0.60 | 12 / 8 / 2 / 2 / 3 |
| `b64c` | 0.90 / 0.85 | 14 / 8 / 3 / 3 / 3 |
| `6c32` | 0.95 / 0.95 | 5 / 5 / 0 / 0 / 6 |
| `34e4` | 0.95 / 0.90 | 7 / 5 / 2 / 0 / 6 |

`34e4` was written after the first four were scored, in response to those results, so its held-out line is a second look at the same 74 cases and not a fresh test.

**Best score over all the data** (F0.5, which weights a wrong hint more than a missed one; in-sample, so exploratory): `main` 0.765, `d333` 0.744, `34e4` 0.743, `b64c` 0.728, `6c32` 0.695. Every difference from `main` has a 95% interval that includes zero.

**The shipped setting.** For `34e4` the data pins the main cut-off only to 0.90–0.95 and the subagent cut-off to 0.85–0.90. The defaults are 0.92 and 0.90. On the 170 random ordinary prompts:

| Main cut-off | Hints per 100 prompts | Of those, wrong |
|---|---|---|
| 0.90 | 8.8 (15 hints) | 6 |
| 0.92 | 5.9 (10 hints) | 4 |
| 0.95 | 1.8 (3 hints) | 1 |

At 0.92 it finds 5 of the 21 right skills in that sample, where `main` at its defaults found none. For subagent prompts at 0.90 it hinted 19 times in 51 cases: 13 right, 3 wrong, 3 arguable. These counts are small.

**Where wrong hints come from.** For `6c32` they clustered on skills about a general activity: `diagnosing-bugs` 29 wrong against 4 right, `code-review` 27 wrong against 6 right. The evaluator traced this to wording that let the topic of a conversation count as a match, which `34e4` removed.

## How it was done

- **Cases.** All 8,553 real prompts in 3,904 OMP session files were indexed (4,979 from main sessions, 3,574 from subagents). 269 were chosen by a fixed hash order: every main prompt where a visible skill was read with no hint beforehand (48), 170 other main prompts at random, 21 subagent prompts with such a read, and 30 other subagent prompts at random. 74 were held out by hash before anything ran. No prompt was written by anyone.
- **Skills.** The list and descriptions came from a running OMP: 36 skills, 11 visible to the judge.
- **Each version** was built from its commit and run through its own compiled shortlist, digest, request and picking code.
- **Judge.** The model in OMP's `judge` role, `clef-flash` on Cloudflare Workers AI, called directly. A second run gave the same result on 251 of 266 and 249 of 269 cases for the two versions repeated.
- **Right answers.** Three labelling models from three families (`meta/muse-ember-1.1`, `kilo/nvidia/nemotron-3.5-super-vl:free`, `opencode-go/deepseek-v4.1-flash`) each read the same digest the judge gets, the newest message and all 11 descriptions, and marked each skill as clearly applying, maybe, or not. A skill is right when at least two of three said clearly; wrong when none did and at most one said maybe; otherwise arguable and counted neither way. Agreement between pairs of labellers (kappa) was 0.70 to 0.77.
- **Recorded behaviour** was used as a second check: 81 times a skill was read with no hint beforehand. Only 27 of those were also labelled right, so a skill being read is weak evidence that hinting it would have been right, and a skill not being read is no evidence it would have been wrong.
- **Result:** 58 of the 269 cases have a right skill, one has two, and 211 have none.

## Limits

- The labellers are models, not the person who uses the agent. The order of versions is stable across four ways of building the answer key; the absolute numbers are not.
- Only 11 skills are visible to the judge, 9 from one pack. Right answers are dominated by `research` (30 of 59) and `writing-for-agents` (14).
- With 11 right answers held out, one hint moves a held-out rate by about 9 points.
- Only the request and the judge's answer were tested, not the display.
- A cut-off does not carry over to another judge model or another wording.

## Cost

About 1,900 judge requests in total across five versions, within the provider's free daily allowance, and 204 labelling calls on two free models and one flat-rate one.
