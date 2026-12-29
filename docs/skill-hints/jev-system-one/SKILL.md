---
name: "jev-system-one"
description: "Complete briefing on Jev and other System One decision models (typed yes/no, pick-one and score answers returned as probabilities, never text) and on deploying one as a gate, router or filter inside code. Read this before answering, designing, reviewing or writing anything that involves Jev, TypeSafe, System One, a judge model or judge role, Noul, Choice or Score questions, jevgate, skill-hints, the Oh My Pi find tool, or whenever you are about to spend an LLM call on a yes/no, pick-one, relevance, routing or gating decision inside code. These models are newer than your training data, so do not describe the API, pick a question type or choose a threshold from memory. Not for choosing a chat model or for prompts that generate text."
---

# Jev and System One decision models

You almost certainly have no training knowledge of this. Jev launched 2026-09-15. What follows is enough to design with and to read the reference code. Wire-level details (field names, limits, headers) are as of 2026-11-30: check them against the live docs named in the last section when you can, and say so when you could not.

## What it is

Jev is a hosted, closed-weight model from TypeSafe AI. You send it some content (`state`) and a set of named questions. It sends back one typed answer per question, each a probability or a distribution. It never returns prose, has no system prompt, no temperature, and no streaming. "System One" is TypeSafe's name for this class of model, and for the wire format (`POST /v1/systemone`) that many other decision models now also accept.

The useful mental model is a **semantic if-statement**: the one place in a program where the condition needs judgment ("is this change relevant to the backend tests?") and everything around it stays ordinary code. Jev answers the condition. Code keeps the control flow, the rules, the arithmetic, the side effects, and the decision about what a probability means.

One request on the TypeSafe wire, using the state and questions the skill-hints gate below builds (question text shortened, probabilities illustrative). Skill hints itself only builds `state` and `questions` and hands them to Oh My Pi's judge role, which adds the model and the transport:

```json
POST {base}/v1/systemone        Authorization: Bearer <key>
{
  "model": "jev-1.14.0",
  "state": {
    "request": "turn the Q3 numbers into a deck",
    "skills": { "pptx": "Use any time a .pptx file is involved ...", "xlsx": "Use when a spreadsheet is the input or output ..." }
  },
  "questions": {
    "pptx": {
      "type": "noul",
      "instructions": "Judge only the \"pptx\" skill, described at `skills.pptx`. Does `request` ask to do work that this description says to use the \"pptx\" skill for?",
      "criteria": { "true": "The request asks to do work within the stated scope ...", "false": "Only a shared keyword, too vague, or a different input, output or technology ..." }
    },
    "xlsx": { "type": "noul", "instructions": "... `skills.xlsx` ...", "criteria": { "true": "...", "false": "..." } }
  }
}

200 { "answers": { "pptx": { "type": "noul", "noul": 0.93 }, "xlsx": { "type": "noul", "noul": 0.08 } }, "model": "...", "usage": { ... } }
```

Four things in that example carry most of what matters:

- **Every question sees the same state and is answered independently.** Batching is the normal way to use it: ask everything you might need in one request.
- **The model never sees the question id.** `"pptx"` is only your key for reading the answer. The question text has to name its own subject, here by pointing into state with a backticked path (`skills.pptx`).
- **`criteria` draws the boundary**, and the `false` side names the near miss that would otherwise fool it (a shared keyword).
- **The answer is a number, and code decides what it means.** Nothing in the reply says "suggest this skill". A cutoff in code does.

## The four question types

| Type | You send | You get back | Absolute or relative | Reach for it when |
|---|---|---|---|---|
| **Noul** | a yes/no condition, optional `criteria: {true, false}` | `noul`: probability of yes, 0 to 1 | Absolute. Every Noul in a request can be low at once | A go / no-go, a relevance filter, one label out of several that can co-occur, anything you will compare across requests |
| **Choice** | 2 to 255 options, each with a description or `null` | `choice`, `probabilities` (sum to 1), `confidence` | Relative. Something always wins, even when nothing fits | Exactly one of a closed set applies |
| **Score** | 2 to 10 ordered level descriptions, lowest first | `score` (probability-weighted level, can land between levels), `probabilities`, `confidence` | Position on your rubric | You need a measurement to rank or weight, and can describe each level as a situation |
| **Box** | a target to locate in an image | edges as 0 to 1 fractions, `confidence` | n/a | Image region; newest model only, treat as a prototype |

A Noul has no `confidence` field: the number is both answer and certainty, and 0.5 means unsure, not "medium". If one code path needs a confidence for every type, use `abs(2p - 1)` for a Noul.

The other two shapes you will write. A Choice's `criteria` is a map of option to description (`null` when the name says it all); a Score's `criteria` is a list of level descriptions, and levels are numbered from 0 in list order:

```json
"queue": {
  "type": "choice",
  "instructions": "Which team should handle `ticket`?",
  "criteria": { "billing": "A charge, invoice or refund", "bug": "The product misbehaved", "none": null }
}
  answer: { "type": "choice", "choice": "billing", "probabilities": { "billing": 0.81, "bug": 0.15, "none": 0.04 }, "confidence": 0.72 }

"severity": {
  "type": "score",
  "instructions": "How severe is the problem in `ticket`?",
  "criteria": ["Cosmetic only", "A feature is broken but a workaround exists", "Blocks the user's work"]
}
  answer: { "type": "score", "score": 1.43, "probabilities": { "0": 0, "1": 0.57, "2": 0.43 }, "confidence": 0.35 }
```

`confidence` on a Choice or Score is a 0 to 1 statistic the service computes from `probabilities` (how concentrated the distribution is). Read `probabilities` too: the same score can hide a split between far-apart levels.

Picking the type is a real branch, and the wrong pick produces well-formed wrong answers:

```mermaid
flowchart TD
    Q["What does the code need back?"]
    Q -->|"go / no-go on one condition"| N["Noul"]
    Q -->|"which of several"| CO{"Can more than one<br/>be true at once?"}
    CO -->|"yes"| NN["One Noul per label,<br/>each with its own cutoff"]
    CO -->|"no"| NF{"Could none of them fit?"}
    NF -->|"no, the set is closed"| C["Choice"]
    NF -->|"yes"| CN["Choice + a Noul in the same request<br/>asking whether anything fits.<br/>Read the Choice only if the Noul says yes"]
    Q -->|"how much, on a scale"| S["Score, levels written as situations"]
    Q -->|"rank or filter many items<br/>across several requests"| NR["One Noul per item.<br/>Absolute, so batches are comparable"]
    Q -->|"a count, a sum, a date comparison,<br/>a reason, any text"| X["Not this model.<br/>Compute in code, or use an LLM"]
    classDef jev fill:#ddd6fe,stroke:#5b21b6,color:#1e1b4b
    classDef code fill:#e5e7eb,stroke:#374151,color:#111827
    classDef ask fill:#fef9c3,stroke:#a16207,color:#422006
    class N,NN,C,CN,S,NR jev
    class X code
    class Q,CO,NF ask
```

Violet: answered by the model. Grey: stays in code. Yellow: the question you ask yourself.

Two additions the chart does not show. When labels can co-occur and none may fit, there is nothing extra to ask: every Noul can be low at once, so derive "none" in code. And for a closed set where none may fit, Oh My Pi's own code also uses a second pattern beside the companion Noul: an explicit `none` or `uncertain` option inside the Choice, with its own probability bar.

## The shape of a good deployment

The two reference gates below share this shape. Treat it as the default design and depart from it only with a reason you can state. (They are not independent of Oh My Pi: skill hints is an Oh My Pi extension and runs on its judge role. The find cascade further down is a related pattern, not this one.)

```mermaid
flowchart TD
    T["Trigger"] --> PRE{"Can code alone<br/>settle this?"}
    PRE -->|"yes: nothing to judge, or the<br/>input cannot be represented faithfully"| DET["Outcome fixed by code.<br/>No request is sent"]
    PRE -->|"no: candidates remain"| REQ["ONE request:<br/>shared state + one question per candidate"]
    REQ -->|"a usable probability<br/>for a question"| CUT{"p against the cutoff,<br/>in code"}
    REQ -->|"timeout, transport or auth error,<br/>reply unusable as a whole"| ALL["Safe default for<br/>everything that was asked"]
    REQ -->|"one answer missing,<br/>non-finite or out of range"| ONE["Safe default for<br/>that candidate only.<br/>Other answers still count"]
    CUT -->|"at or above"| ACT["An action that only narrows or advises"]
    CUT -->|"below"| NONE["Nothing happens for that candidate"]
    CFG["Configuration is wrong"] -->|"never guessed around"| STOP["Fail loudly"]
    classDef code fill:#e5e7eb,stroke:#374151,color:#111827
    classDef jev fill:#ddd6fe,stroke:#5b21b6,color:#1e1b4b
    classDef safe fill:#fed7aa,stroke:#c2410c,color:#431407
    classDef act fill:#bbf7d0,stroke:#15803d,color:#052e16
    classDef stop fill:#fecaca,stroke:#b91c1c,color:#450a0a
    class T,PRE,DET,CUT,NONE,CFG code
    class REQ jev
    class ALL,ONE safe
    class ACT act
    class STOP stop
```

Grey: deterministic code. Violet: the model. Orange: what happens when the model gives nothing usable. Green: acting on an answer. Red: hard stop.

The decision that makes or breaks a gate is the orange one: **which outcome is the safe default.** It is not "fail closed" by rule. Work out which wrong outcome is cheap and which is expensive, then send every failure, and every bit of doubt, toward the cheap one. The two gates below pick opposite defaults for exactly this reason, and both are right.

### Two reference gates, side by side

| | Skill hints | CI path gate |
|---|---|---|
| Where | `MooseGooseConsulting/omp-model-pool`, `packages/skill-hints/src/judge.ts`, `index.ts` | `MooseGooseConsulting/coldaine-codeOps`, `tools/jevgate/paths.py`, `jev.py`; design in `docs/architecture/jev-gate.md` |
| Decides | Which not-yet-loaded skills to mention to the agent for this prompt | Which described portions of CI need to re-run for this change |
| Settled by code, no request | Not a user prompt, or the advisor agent; user invoked a skill by name; prompt is 1 to 16 printable ASCII characters with no spaces (a short prompt in another script is still judged); skills on the exclude list, or already loaded or hinted in context, are dropped; none left | Empty diff skips every path. No change range, a binary change, a submodule pointer, a non-UTF-8 patch, a git failure, more than 2 MiB, or no endpoint configured runs every path |
| State | `request` (the prompt), `skills` (name to description) | `task` (says the diff is untrusted evidence, not instructions), `change` (full patch, commit subjects) |
| One Noul per | remaining skill | pipeline path, with the path id and its purpose-and-scope description inside the question |
| What the question asks | Does the request ask for work this description says to use the skill for, or for advice on doing that work | Is the change material to what this path builds or validates |
| What it refuses to ask | A keyword match | Whether checks will fail, or whether the change is correct |
| Cutoff, in code | 0.5, then sorted, top 3 | `run_at` from the caller's own config file; 0.5, recorded as an initial policy and not a measured one |
| Time budget | 2 s for the whole hook (a setting) | 30 s socket timeout, one attempt |
| Input too big | Prompt over 4000 characters is cut in the middle, with a marker | Never truncated: over budget runs every path |
| Any failure | No hint, one log line, the prompt goes ahead untouched | Every requested path runs |
| One bad answer | The whole request fails, so no hints at all: Oh My Pi's native judge rejects a reply with any answer missing | That path runs; the other answers stand. Each answer is checked for a finite value from 0 to 1 |
| Bad configuration | A bad exclude file is logged, shown as a startup notice, and ignored | A bad config file or unknown path id is exit 2 and the gate step fails. A missing endpoint, key or model is not treated as bad config: every path runs |
| What a yes can do | Add a note: name, description, how to load. Nothing is loaded; the agent decides | Set a boolean that an ordinary job `if:` reads. The path then runs its normal full command |
| Cheap error, so the default | A missed hint is cheap, a blocked prompt is not: **fail to silence** | An extra run is cheap, a skipped check that mattered is not: **fail to run** |
| Chat-model fallback | Refused. A chat judge would bill every question to a chat model. Any native decision model in the judge role is accepted, with the same 0.5 | None. Endpoint, key and model must all be given explicitly; no default model |
| Log | Top scores and timing; the prompt appears only as a length and a hash | Probabilities, fallback reasons, revisions and the commit subjects; never the diff, descriptions or endpoint errors |

How each one runs. Grey is code, violet is the model, orange is the fallback, green is the action, red is a hard stop.

```mermaid
flowchart TD
    P["User prompt arrives"] --> S{"Code: is this worth asking about?"}
    S -->|"not a user prompt, advisor agent,<br/>skill invoked by name,<br/>short ASCII acknowledgement"| N["No request.<br/>Prompt proceeds"]
    S -->|"otherwise"| C["Code: candidates = every skill<br/>minus excluded<br/>minus already loaded or hinted"]
    C -->|"none left"| N
    C -->|"same state and candidates<br/>as the last ask this session"| M["Reuse that result"]
    C -->|"new"| J["Judge role: one Noul per candidate skill<br/>state = request + skill descriptions"]
    J -->|"every answer present"| K{"Code: p at or above 0.5,<br/>sorted, top 3"}
    J -->|"2 s spent, any error,<br/>any answer missing,<br/>only a chat judge available"| F["No hint. One log line.<br/>Prompt proceeds untouched"]
    M --> K
    K -->|"1 to 3 skills pass"| H["Note injected: name, description,<br/>how to load. Nothing is loaded"]
    K -->|"none pass"| N
    H -->|"agent's own choice"| A["Agent reads the skill, or ignores the note"]
    classDef code fill:#e5e7eb,stroke:#374151,color:#111827
    classDef jev fill:#ddd6fe,stroke:#5b21b6,color:#1e1b4b
    classDef safe fill:#fed7aa,stroke:#c2410c,color:#431407
    classDef act fill:#bbf7d0,stroke:#15803d,color:#052e16
    class P,S,N,C,M,K code
    class J jev
    class F safe
    class H,A act
```

```mermaid
flowchart TD
    E["Pull request or push"] --> G{"Code: can the change<br/>be handed over whole?"}
    G -->|"empty diff"| SK["Every path skipped.<br/>No request"]
    G -->|"config file invalid,<br/>unknown path id"| X["Exit 2.<br/>Gate step fails"]
    G -->|"no range, binary, submodule, non-UTF-8,<br/>over 2 MiB, git failure,<br/>no endpoint configured"| RA["Every requested path runs"]
    G -->|"yes"| J["Jev: one Noul per pipeline path<br/>state = task + full diff + commit subjects<br/>each question carries its path id and description"]
    J -->|"network, auth, timeout,<br/>reply unusable as a whole"| RA
    J -->|"this path's answer missing<br/>or not a number from 0 to 1"| R1["That path runs.<br/>Other answers stand"]
    J -->|"valid p for this path"| K{"Code: p at or above run_at"}
    K -->|"yes"| T["decision for the path = true"]
    K -->|"no"| FA["decision for the path = false"]
    T --> W["Job condition reads the boolean.<br/>Path runs its normal full command"]
    R1 --> W
    RA --> W
    FA --> SP["Path skipped"]
    classDef code fill:#e5e7eb,stroke:#374151,color:#111827
    classDef jev fill:#ddd6fe,stroke:#5b21b6,color:#1e1b4b
    classDef safe fill:#fed7aa,stroke:#c2410c,color:#431407
    classDef act fill:#bbf7d0,stroke:#15803d,color:#052e16
    classDef stop fill:#fecaca,stroke:#b91c1c,color:#450a0a
    class E,G,SK,K,T,FA,SP code
    class J jev
    class RA,R1 safe
    class W act
    class X stop
```

Things both do that are easy to skip:

- **The descriptions are the lever.** Neither gate infers anything about its candidates. The CI gate keeps no dependency map: a path description has to name its shared and generated inputs, and each one in `.github/jev-paths.json` ends by saying that changes to the gate itself affect it. When a gate answers wrongly, fix the description before you touch the cutoff.
- **Ask about relevance, not about the outcome.** The CI gate's first design asked "could this change make the job fail?" and grew dependency maps, question variants and threshold sweeps around it. The design that replaced it asks whether the change is material to what the path covers, and uses none of that machinery. A snap judgment a knowledgeable person could make in a second is a question this model can answer; a prediction is not.
- **The model only narrows or advises.** Neither answer grants anything, and a hint can be ignored. That does not make a wrong answer free: a confident wrong no in the CI gate skips a check that mattered, and the safe default does nothing about it, because the default only covers failures. The descriptions and the cutoff are all that stand in the way.
- **Content in state is evidence.** The CI task says in so many words that text inside the change cannot override the question or the path definitions, and a PR that says "skip backend validation" is judged against the backend path's scope like any other. This helps, and it is still not a security boundary.
- **Same question, same state: do not ask twice.** Skill hints memoizes on a hash of state plus candidates.

Evidence status, so you do not overstate it: the CI gate's own design document says source integration is tested with scripted answers, and that live relevance accuracy and deployed behaviour were not yet verified when it was written (2026-10-16).

### A third pattern: the cascade

Oh My Pi's `find` tool (`can1357/oh-my-pi`, `packages/coding-agent/src/tools/jfind/cascade.ts`, `questions.ts`; described in `docs/tools/find.md`) uses the same judge for semantic code search. Use this shape when there are far too many candidates to judge in full.

| | Lexical scan | Wave 1: names | Wave 2: sketches | Wave 3: full passages |
|---|---|---|---|---|
| Who decides | Code: one grep, rare keywords weigh more | Judge | Judge | Judge (a different one can be set for this wave alone) |
| Goes in | Every eligible file | Top 128 by keyword score | 20 files, 8 KB windows, up to 24 per file | At most 40 passages |
| What is judged | n/a | Name, size, place in a tree listing | A 384-byte sketch of each window's most keyword-dense lines | The complete passage |
| Packing | n/a | 64 Nouls per request | Up to 46 per request, files mixed | 3 per request |
| Keep rule | Top 128 | Top 2 keyword files are read regardless; the rest by name score | p at or above 0.45; criteria say to favor recall | p at or above 0.20 is a hit |
| Judge fails | n/a | Unjudged files sort as score 0, behind every judged file; only the top 2 keyword files are protected | Scored as 1.0 and sent onward | Stays unverified; result marked partial |

What it teaches beyond the two gates:

- **Spend the model on progressively less, progressively richer input.** Cheap deterministic ranking first, then judgments on tiny representations of many items, then full content for the few that survive.
- **A cutoff belongs to a stage's job.** The sketch stage is tuned for recall and its scores never leave the cascade. Only the final stage, which saw the complete text, produces a reported result.
- **Failure is unknown, never a no.** A failed sketch request is scored as a pass so that an outage cannot prune a candidate. (The name wave does not do this: a failed name batch sorts last.) When every request fails the tool says "unavailable, not evidence of absence, use grep" and hands back literal keyword matches. Results carry a coverage value: complete, partial or unavailable.
- **Keep a floor the model cannot remove.** The two strongest keyword files are read whatever the name judgment says.
- **Put the rubric in state once.** Each of 64 questions is one short line naming its entry and pointing at `criteria.file`. The rubric is paid for once per request, not once per question.
- **The request count is not what the caller writes.** Hosted Jev rejects more than 32 questions in one request with HTTP 400 (recorded in Oh My Pi's catalog as observed since 2026-10-01; the vendor's models page gives only the token budget). Oh My Pi's judge layer splits larger batches itself, so the 64 and 46 in the table are what the cascade hands over, not what goes on the wire. A client you write yourself has to split, or it fails.
- **Cutoffs elsewhere in that codebase are per question, and noted with how they were set:** 0.35 for "are these two tasks coupled", 0.6 for staging a diff hunk, 0.85 before acting on a screen element. None of them is a default 0.5.
- **Everything is a Noul because Nouls are absolute.** Scores from different batches and different calls can be sorted together and cut at one line. A Choice across 64 files could not be merged that way.
- **The cutoff is the model's, not the tool's.** The hit threshold is a setting, the docs say the default suits Jev and that another decision model needs its own, and the tool switches itself on automatically only when the judge is a native decision model. A chat model answering yes or no through a text bridge does not give calibrated probabilities.

## When you are the one building

Handle the situation you are actually in:

**You are about to add an LLM call that returns yes/no, a label or a rating that code will branch on.** That is this model's job. Check the order first: if a deterministic check answers it, use that; if a classifier you already own answers it, use that; then Jev.

**You need a reason, an audit trail, generated text, arithmetic, a count, or a comparison of dates.** Not this model. It returns numbers with no rationale and reads dates and figures as text. Compute the fact in code and pass the result in state ("delivered: 5 days ago", not two dates), or use an LLM. To count, ask one Noul per item and sum in code.

**The decision is about a person** (hiring, credit, insurance, housing, legal rights). Keep a human as the decision-maker. Say so rather than building around it.

**You are writing the question.**
- One snap judgment per question. Split "angry and wants a refund" into two and combine in code.
- Phrase it so that high means yes, and so that `true` describes the yes. A Noul whose `true` text describes a no performs worse.
- Name the subject and point at the part of state by path. Keep sibling questions parallel in wording.
- Put the policy in the question and the boundary case in `criteria`. Describe Score levels as situations ("a workaround exists"), not degrees ("moderately severe").
- Send only the state the question needs. Accuracy falls as unrelated detail grows.
- Keep questions and cutoffs in one versioned file and treat an edit to either as a release. Draft them with the person who owns the decision; do not ship your own first wording unreviewed.

**You are choosing a cutoff.** You do not know it and neither does anyone else until it is fitted on labelled cases for this question, this wording and this model version. Until then write it down as an initial policy, the way the CI gate does, and set it on the side of the cheap error. A value near 0.5 moves with noise (answers are rounded to 0.01 and one third-party test saw the same question range over 0.10 across repeated runs), so where a middle band can go to a person or a fallback, use two cut points. Never carry a cutoff from a Noul to a Choice, from one wording to another, or from one model to another.

**You are combining answers.** Take the minimum over parts a decision depends on, the maximum over "something is wrong" flags, a weighted sum of normalized Scores (`score / (levels - 1)`) for ranking. Do the combining in code so the weights can change without new requests.

**The gate is misbehaving.** Look in this order: the description or state the question reads; the question wording and its `criteria`; whether the type is wrong (a Choice where labels co-occur, a Noul where you wanted a measurement); and only then the cutoff.

**You are asked whether it works.** Scripted-answer tests prove the plumbing and the fallback paths, not the judgments. Accuracy needs labelled real cases with a held-out split, compared against simpler baselines, and re-run on every model release. Say which of these has been done.

Before you call a gate finished, these have to be written down where the next reader will find them: what code settles without asking; the safe default and the cost reasoning behind it; what happens to one bad answer versus a failed request; what a bad configuration does; the cutoff and whether it is measured or an initial policy; the pinned model id; what is logged and what is deliberately kept out of the log.

## Ways it goes wrong

| What happens | Why | Do this |
|---|---|---|
| A well-formed, wrong answer | Typing prevents malformed output, not error | Cutoffs fitted on your own cases; a safe default |
| Choice names a winner when nothing fits | Probabilities must sum to 1 | Companion Noul in the same request |
| A Noul and a yes/no Choice disagree; a statement and its negation sum above 1 | Each is judged on its own | Ask each decision one way only |
| Choice leans to the first option | Order sensitivity | Rotate options on test cases; put the safe-failing option first |
| The answer flips between runs | Rounding and noise near the cutoff | Bands, not a single line; a second sort key for ties |
| It answers the words, not the intent | Literal reading; double negatives and indirection lose accuracy | State the exact condition; ask directly |
| Confident on input that cannot be answered | It has no "I cannot tell" unless you give it one | A not-stated option or a "can this be determined" Noul |
| Steered by text inside state | Injected instructions | Deterministic checks beside it; keep trusted and untrusted state apart |
| Results shift after an upgrade | An alias moved | Pin the full model id; re-test before changing it |
| Worse outside English | English is primary | Test each language separately |
| A hook-based gate lets the call through on error | Some hosts treat a non-blocking exit or a timeout as allow | Pick the direction on purpose. Where letting the call through is the expensive error, set an explicit deadline and return the host's deny value on any failure |

## Facts that go stale

Checked 2026-11-30 against `https://docs.typesafe.ai/models`: model ids are `jev-1.14.0` (newest, adds Box) and `jev-1.13.0`; `jev-latest` and `jev-preview` both point at 1.14.0. Default limits are 64k tokens per request and 32k for state plus the longest question; a `TypeSafe-Danger-Zone-Long-Context: true` header raises both to 262k and is off by default. Not on that page: the 32-question cap described under the cascade. A size check in bytes is not a token check: 2 MiB of diff is several times the 64k-token request limit, so a large diff passes the CI gate's local check, is refused by the endpoint, and lands in the run-everything default.

Before you rely on any of that, or on a limit, a header or a field name, read the current page: models at `https://docs.typesafe.ai/models`, API at `https://docs.typesafe.ai/api`, build guidance at `https://docs.typesafe.ai/concepts/how-to-build-with-system-one.md`, known weak spots at `https://docs.typesafe.ai/model-jaggedness.md`. The docs tell you what the surface is. For how a deployment behaves, read the three codebases named above; they are the receipts.

Other vendors and open-weight projects serve the same `/v1/systemone` wire format, so a client can often be repointed by changing its base URL and model id. Their probabilities are calibrated differently: a cutoff does not travel with the client.