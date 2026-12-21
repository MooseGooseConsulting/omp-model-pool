# Judge models: what is known about each one

Skill hints asks a small decision model, the "judge", which skills fit a prompt. This page compares the judges OMP can use, so that a change of judge or of question type is made from published figures and not from memory. It was researched on the web on 2026-12-21. These models are months old and their prices, ids and limits change: check a figure before relying on it.

For what a decision model is and how to ask it a question, read [jev-system-one/SKILL.md](jev-system-one/SKILL.md) first. For how skill hints uses its judge, read [README.md](README.md).

## The short version

- **The judge in use is Clef-flash**, Cloudflare's 9B model, through Workers AI. Every judgment logged between 2026-12-15 and 2026-12-21 (330 of them) was answered by it.
- **It is free at the current rate of use.** Workers AI gives 10,000 neurons a day, and Clef-flash costs 3,455 neurons per million input tokens, so about 2.9 million input tokens a day cost nothing. One judgment is a few thousand input tokens at most (the conversation digest is capped at 12,000 characters). Past the allowance the price is $0.038 per million input tokens.
- **Clef-flash's weak spot is the one skill hints cares about most.** On Cloudflare's own table it scores 66.77 on recognising requests that fit none of the options, against 97.43 for the larger Clef. A hint for a prompt that needs no skill is exactly that mistake.
- **Names that are easy to get wrong.** Kev is not a Cloudflare model and not a variant of Jev: it is an independent open-weights family that Cloudflare lists as a competitor. Cloudflare's family is Clef, Clef-flash, clef-2 and clef-omni. OpenAI has no separate decision model: `gpt-6-luna-decision` is the Decisions API running ordinary GPT-6 Luna.
- **No vendor says which question type to use for picking one or more of many skills.** The nearest guidance is in section 3.

How to read the labels:
- **[V]** = verified: I fetched the page and read it with the fetch tool. The fetch tool summarises pages with a small model, so figures are as that tool reported them; quoted phrases should be re-checked against the page before they are reused as verbatim quotes.
- **[U]** = unverified: search snippet only, or a third-party aggregator I could not tie to a primary source.
- **(vendor)** = the vendor reporting on its own product. Treat as an upper bound.
- **(indep)** = academic paper or independent leaderboard.

## 1. What was and wasn't found

**All the product families exist.** Names that needed correcting:

| Name in the request | What is actually true |
|---|---|
| `jev`, `jev-1.13-free`, "Jev 1.14" | Real. Jev is TypeSafe AI's "System One" decision model. Released versions on the docs page: `jev-1.13.0`, `jev-1.14.0` (2026-10-14), `jev-1.16.0` (launched 2026-12-16 per the blog header; the page metadata says 12-18). `jev-1.15` is not mentioned on the docs page. [V] `jev-1.13-free` exists on OpenCode Zen as a free, "limited time" row. [V] |
| "noul" | Not a typo. It is TypeSafe's name for the yes/no question type and is used by Cloudflare and Google too. OpenAI calls the same type `predicate`. [V] |
| Cloudflare "Kev", "a variant of Jev 1.14" | **Wrong.** Kev is not a Cloudflare product and not a Jev variant. Kev is an independent open-source family (0.8B, 4B, 9B, 27B; Apache-2.0) by Jared Palmer, released 2026-10-01, built on Qwen3.5 bases. It is Jev-API-compatible, and its author says Jev outputs were not used in training. [V] Cloudflare's own blog lists "Kev 9B (jaredpalmer/kev-9b)" only as a competitor in its benchmark table. [V] Cloudflare's Workers AI pricing page and Clef changelog list no Kev and no Jev. [V] |
| Cloudflare "variants" | The real Cloudflare family is **Clef** (27B), **Clef-flash** (9B), and, as of the current pricing page, also **clef-2** and **clef-omni** (30B MoE, 3B active, adds audio and video). [V] The config id `@cf/cloudflare/clef-flash` is correct. |
| `google/gemini-decision-1`, "Gemini Decision Model 2" | Both real. `gemini-decision-1` is documented on aistudio.google.com. Decision 2 (`gemini-decision-2`) launched 2026-12-15. [V] |
| `opencode-go/gpt-6-luna-decision`, `gpt-6-luna-decisions`, `openai-codex/gpt-6-luna` | There is no separate OpenAI "decision model". It is the **Decisions API** (`POST /v1/decisions`) running the ordinary `gpt-6-luna` model, which is the only accepted model value. [V] `gpt-6-luna-decision` (singular) is the OpenCode id, and `gpt-6-luna-decisions` (plural) is the id on OpenRouter, Vercel AI Gateway and Pydantic AI [U]. `openai-codex/gpt-6-luna` looks like the ordinary text-generating Luna route, not the Decisions endpoint. I did not verify what that route serves, so this is an inference. |
| OpenCode Go ids | OpenCode's Go page lists `jev-1.16`, `jev-1.14`, `gemini-decision-1`, `gpt-6-luna-decision`. It does not list `jev-1.13-free`, which is under Zen only. [V] |

**Not found:**
- A TypeSafe-published benchmark. TypeSafe's own pages state none (the Jev 1.14 and 1.16 blog posts say they carry no benchmarks).
- A published numeric calibration figure for Clef-flash, Gemini Decision 1 or 2, or the OpenAI Decisions API. All three vendors only describe the outputs as calibrated or probabilistic.
- Latency percentiles with methodology for Gemini and OpenAI.
- Free-tier quotas (numbers) for Gemini and for Cloudflare beyond the general Workers AI allowance.
- Microsoft-Decision-1's primary page. I only reached secondary coverage, so the figures for it are [U] except the System1-Arena numbers.
- The Every article by Mike Taylor was fetched but gives no yes/no vs choice guidance.
- Neither System1-Arena nor TypedBench evaluates Clef-flash or Gemini Decision. TypedBench evaluates Jev 1.13.0, Laya and Kev. System1-Arena evaluates Jev 1.13, OpenAI Decisions API, Microsoft-Decision-1, Laya, CLM and Decision-2.0 models.

## 2. Comparison table

Index scores come from Artificial Analysis (AA) Decision Index v2.1, read through the BenchLM mirror (snapshot 2026-12-21) [V for the mirror, U for AA itself because I could not open AA's own board]. AA's own v2 article (2026-11-08) lists no Clef-flash, Gemini, Kev or OpenAI Decisions rows. Higher index is better; it folds accuracy and Brier calibration into one number.

| Model | Accuracy / quality | Calibration | Latency | Limits | Question types | Price / free tier |
|---|---|---|---|---|---|---|
| **Jev 1.13 / 1.14 / 1.16** (TypeSafe, hosted only) | AA index v2.1: 1.14 = 66.2 (rank 26 of 37), 1.16 = 73.3 (rank 12) [V mirror]. System1-Arena (indep): Jev 1.13 72.6% mean accuracy over 87 tasks, Brier 0.349, second of nine (Table 1) [V]. TypedBench (indep): Jev 1.13.0 priority score 0.874, queue and attack class 1.000, phishing yes/no 0.984, but accuracy swings 0.708 to 0.946 across wordings [V]. Jev-Medical (indep): 84.89% MedMCQA, 87.35% MedQA-US, 90.24% MedQA-MAINLAND with Jev 1.14.0 [V]. TypeSafe publishes no benchmark [V]. | No vendor calibration numbers; the method is called RLCD (vendor) [V]. TypedBench: "systematically underconfident", smooth ECE 0.081 on the priority score, refit temperature 0.66 [V]. System1-Arena Brier 0.349 [V]. | Vendor: "70 to 500 milliseconds" [V, via third-party page]. AA article: Jev 1.14 92 ms per task [V]. TypedBench p50 233 ms [V]. System1-Arena p50 321 ms via gateway [V]. | 64k tokens per request and 32k per question by default; 262k with the `TypeSafe-Danger-Zone-Long-Context` header (not recommended for production) [V]. No fixed question cap; any number fitting the context [V]. Choice up to 255 options [V]. Images accepted behind a danger-zone header [V]. | noul, choice, score (2 to 10 levels per the third-party page); `box` (bounding box) on 1.14 and 1.16 only [V]. | $0.042 per 1M input, output free [V]. 1.16 intro price $0.021 through 2026-12-31 UTC; US-only endpoint 1.1x [V]. Free: `jev-1.13-free` on OpenCode Zen, "limited time" [V]. A third-party page says new accounts get $5 credit [U; not on TypeSafe's pages I read]. |
| **Clef-flash** (Cloudflare, 9B, Qwen3.5-9B base, open weights Apache-2.0) | All vendor, on the "Jev Decision Index" (Cloudflare blog) [V]: BFCL 98.76 case exact; ToolRet 66.43 nDCG@10; API-Bank 93.11; Home appliances 97.73; When2Call 65.58; BANKING77 90.93 macro-F1; CLINC150+OOS **66.77** macro-F1 (Clef 97.43); BRIGHT 39.26; Amazon ESCI 57.39; PhishNChips 75.05. Typesafe workflow evals: invoice 57.1, customer service 77, security incidents 61.7, agent traces 69.8 (Jev 61.8, 76.0, 61.7, 71.6). AA: Clef-flash only has a v1.0 score of 45.8, rank 22 of 23, not comparable to v2.1 [U, aggregator]. Parent Clef (27B): AA-Paperclip 36% raw accuracy, Brier 0.27 [V, indep]; AA v2.1 index 60.3 [V mirror]. | None published. Training uses label-smoothed cross-entropy plus a Brier term (vendor) [V]. | Vendor: median 38.8 ms, p95 122.4 ms, across 43 eval benchmarks (Clef 209.3 / 238.6 ms, Jev 524.1 / 536.0 ms) [V]. No independent figure found. | Model page says 24,576-token window; the Cloudflare changelog says 64K for both Clef models, so the two Cloudflare pages disagree [V]. 1 to 64 questions per request; up to 4 images (4 MiB each); `state` is silently truncated to fit; no remote image URLs [V]. | noul, choice, score [V]. | $0.038 per 1M input (3,455 neurons per 1M), output not billed [V]. Workers AI free allowance: 10,000 neurons per day on Free and Paid plans, which is about 2.9M input tokens per day for this model (my arithmetic) [V]. Rate limits not listed on the model page. |
| **Gemini Decision 1** (`gemini-decision-1`) | AA index v2.1 66.0, rank 27 of 37 [V mirror]. JevBench 78.5 [U, aggregator]. No Google benchmark on the model page [V]. | AA calibration error 0.013, reported as lowest of 22 decision models [U, aggregator systemonemodels.org] | No latency on the model page [V]. Decision 1 150 to 250 ms is a secondary claim [U]. | 262,144-token context; up to 1,000 questions per request sharing one input; choice 2 to 255 options; score 2 to 255 levels (2 to 10 recommended); inputs text, image, video, audio, PDF; yes/no output clamped to 0.01 to 0.99 [V]. | noul, choice, score ("rubric") [V]. | $0.10 per 1M input, output not billed, shared input billed once per request [V]. Free tier: input free on the Gemini Developer API standard tier, with data possibly used to improve products [V]. No batch, no caching [V]. Also on OpenCode Zen and Go at $0.10 [V]. |
| **Gemini Decision 2** (`gemini-decision-2`, launched 2026-12-15) | Google (vendor): AA Decision Index 79, "ties for the top spot", +13 points over Decision 1 [V]. BenchLM mirror: 78.6, rank 3 [V mirror]. No other numbers published [V]. | No numeric figure; yes/no range widened to the full 0 to 1 and score confidence is spread-aware [V]. | Vendor: 120 to 170 ms end to end; 2,330 decisions in 9.7 s [V]. | Up to 256K context per Google's blog (Google's guide page says 262,144) [V]. Same question limits as Decision 1 per the Decisions API guide; not a drop-in swap [V]. | noul, choice, score [V]. | $0.10 per 1M input, $0 output, no-cost AI Studio tier for prototyping, no quota numbers [V blog]. |
| **OpenAI Decisions API on GPT-6 Luna** (`POST /v1/decisions`, `gpt-6-luna`) | System1-Arena (indep): 68.6% mean accuracy, Brier 0.424, fifth of nine; best System-1 on event forecasting at 48.3% vs 61.6% for Claude Opus 5.5 [V]. AA index v2.1: 60.2, rank 35 of 37 [V mirror]. Another aggregator lists 75.7 and AA's own article lists "GPT-6 Luna (Max)" at 76, which is the reasoning LLM, not the Decisions endpoint [V]. | Brier 0.424 in System1-Arena [V]. Paired against plain GPT-6 Luna the Decisions API is 2.6 points less accurate but has Brier 0.037 lower [V]. OpenAI publishes no calibration numbers [V]. | Vendor: "about 10x faster than the Responses API", no method given [V]. System1-Arena p50 140 ms, fastest hosted System-1 there [V]. | 1 to 400 questions per request (200 in beta); score levels 2 to 10; no stated option cap; context not stated on the page (OpenCode prices a 272K tier) [V]. Text and images; no files or audio [V]. | `predicate` (yes/no), `choice`, `score` [V]. | $0.10 per 1M uncached input, no output charge [V]; OpenCode lists $0.10 up to 272K tokens, $0.20 above [V]. No free tier found. $0.111 per 1,000 requests in System1-Arena [V]. |
| **Kev** (Jared Palmer, open weights; included because Cloudflare and papers compare against it) | Author's harness (vendor): held-out index 23.3 / 38.0 / 41.0 / 52.3 for 0.8B / 4B / 9B / 27B (Jev 54.0) [V]. TypedBench (indep): Kev 9B priority score 0.565, queue 1.000, phishing 0.739 [V]. AA board: "Kev not found" on v2.1 [V mirror]. Cloudflare table: Kev 9B scores below Clef-flash on 8 of 10 rows [V]. | Kev-27B pooled calibration error 0.019; Kev-9B after temperature fit 0.041 on new sources [V]. TypedBench: every model's ECE exceeds its noise floor [V]. | Kev 9B: 24 ms model time, 80 req/s on an H100 (author, Modal) [V]. TypedBench p50 325 ms for Kev 9B on a GB10 [V]. | Validated context 8,192 tokens (0.8B/4B/9B), 65,536 (27B); server accepts 65,536 tokens plus 8,192 per question; no cap on question count [V]. | noul, choice (1 to 255 options), score (1 to 255 levels) [V]. | Free weights. You host it; GPU cost estimate $13.80 per 1M for the 9B (author) [V]. Kev-4B on OpenRouter at $0.042 is a [U] aggregator claim. |
| **Microsoft-Decision-1** (9B, Qwen3.5-9B base) | System1-Arena (indep): 70.9% accuracy, Brier 0.369, third of nine [V]. AA index v2.1: 62.1 [V mirror]. Microsoft's own "highest accuracy across 36 benchmarks" claim [U, secondary]. | Brier 0.369 [V]. | System1-Arena p50 304 ms [V]. | Text only; 32,768 tokens on the Foundry listing [U]. | Not verified | $0.042 per 1M input via Foundry [U]; System1-Arena $0.038 per 1,000 requests [V]. |

Other models that the sources benchmark against these (not researched further): Laya (421M, local encoder), Decision-2.0 family (vLLM Semantic Router team), GLiDE (Fastino), Mammoth 27B, Drex Max, Koa Decisions, Celeris. [V that they appear in the AA article or System1-Arena, U for the rest.]

## 3. Guidance: yes/no per item vs one multiple choice with a "none" option vs graded score

No vendor gives a rule for "route to one or more of many skills". The closest statements are below. Quotes are as returned by the fetch tool.

**TypeSafe (vendor docs), primitives page [V]**
- Choice is for "one of a known set of options with no order", such as routing a ticket, and you should give the full set of options. Noul is for a yes/no where the probability itself is the output. Score is for a spectrum where you define each level.
- Tiebreaker: "If two types both seem to fit, prefer the one whose answer your code can act on directly."
- On a none option: pair the Choice with a yes/no "does any listed option apply" question and trust the Choice only when that yes/no says yes. "In our tests, this works better than an `other` or `none of the above` option." The Choice page adds: "A `none of the above` option may not work well in many use cases." (Their own tests; no data shown.) The same page elsewhere says to add `other` when the list may not cover every input, so the docs are not fully consistent.
- Noul should not measure degree. For "is the candidate strong in Python?" they recommend a Score with described levels. A Noul near 0.5 means uncertainty, not a middle level (spice.ai third-party page and primitives page agree).
- Patterns page [V]: "Send many questions in a single request, including speculative ones, and let your code decide what's relevant." Also "Ask one cheap yes/no question first, and run the expensive stage only when it passes." The page has no routing-among-many pattern and no multi-label pattern.
- Choice page [V]: give the full list "rather than a shortlist", up to 255 options; for deep taxonomies chain Choice questions level by level with a beam search.
- Questions in one request are independent and share the state; adding questions barely changes latency. Adding options costs a few tokens each.
- Thresholds [V]: Noul starting points 0.7 yes and 0.3 no; Choice, threshold the chosen option's probability (example 0.67 to send to a human, 0.93 for high stakes); Score, use `confidence` unless one level drives the decision. "Start with conservative thresholds, test with your own data, and adjust."
- Third-party page: scores "are not measured quantities and are weakly calibrated numerically" [V that the page says it; it is not TypeSafe's own page].

**Google, Decisions API guide [V]**
- "Choice questions always distribute probability across your options, even when none fits." Remedies: threshold the confidence; pair with a separate yes/no scope check; or add a catch-all such as `other` with an explicit description. Do not use positional keys like `none_of_the_above`, because option keys are sorted alphabetically, so that key won't land last.
- For many policy checks, ask several independent yes/no questions; keep questions narrow and combine in code. Use Score for ranking or filtering against a rubric, keep scales linear, 2 to 10 levels recommended.
- "Re-tune cutoffs per question type on labeled examples from your traffic." Decision 2's yes/no range differs from Decision 1, so do not hard-code [0.01, 0.99].
- Google lists "tool selection" and "request routing" as use cases but does not say which type to use for them.

**OpenAI Decisions guide [V]**
- `predicate` for a condition; `choice` "for categories without an order, such as departments"; `score` for ordered levels such as severity.
- "Include a fallback option such as "other" when your categories don't cover every possible input." Use meaningful labels, not UUIDs. For decisions that depend on an earlier answer, send separate requests.
- Its routing example is a single `choice` question over four departments. It has no guidance for many tools.

**Kev author [V]:** supply all relevant options; Kev only scores the options you give it; plan for none being correct; answer order can slightly shift probabilities.

**Independent evidence on order and per-item yes/no**
- "Consider, Then Choose: Order-Invariant Decisions in System One Models" (arXiv 2610.18233, indep) [V]: choice answers depend on option order and more so as options grow (Qwen3-8B flip rate 4.7% at 2 options to 17.0% at 20 on Banking20). Mean flip rates over five datasets with one shuffle: Jev 1.13 5.3%, GPT-6 Luna 13.2%, Kev 9B 12.5%, Laya 30.6%. Flips concentrate where the model is already unsure (top probability below 0.9). The paper says it does not compare yes/no, choice and score formats and does not discuss a none option. It does show that scoring each option with its own yes/no, without seeing the others, "leads to wrong answers": 63.3% accuracy vs 69.0% for its method that shortlists with yes/no and then runs multiple choice over the shortlist in every rotation (open models, ablation). That is the closest independent data on per-item yes/no versus a single choice.
- TypedBench (arXiv 2610.11392, indep) [V]: Score is the most discriminating type (priority: Jev 0.874 vs Kev 9B 0.565). Yes/no phishing detection separates models, and Jev's phishing accuracy fell from 0.99 to 0.76 under a paraphrased negation. Posing the anger question as a two-option choice instead changed 0 to 8.4% of answers. Jev accuracy on one question varied by 24 points across wordings.
- AA Decision Index v2 [V]: tests reordered options, swapped labels and negated yes/no (AA-Symmetry), and varies the wording of the "I don't know" option (AA-Omniscience-Decision). Same-answer rate across variations: Mammoth 27B 99%, Drex Max 91%, GLiDE 88%, Clef 67%. Jev's rate is not reported.
- Every's Mike Taylor and Dan Shipper test [V]: narrow, specific pass/fail checks worked; no formal advice on yes/no vs categories. Jev caught six of seven planted defects where a frontier LLM caught all seven.

**What the sources imply for a skill-hints judge (an inference by the researcher, not a claim any source makes):** the sources support (a) one Choice over the skill names plus a separate yes/no "does any skill apply" gate, TypeSafe's recommended pattern, with Google and OpenAI accepting an explicit `other` instead; (b) for "one or more skills", independent per-skill yes/no questions are the vendors' multi-rule pattern, but the one independent ablation found per-item yes/no less accurate than choosing among the options; and (c) shuffling or permuting option order and checking agreement matters more for models with higher flip rates (Jev is lowest measured, 5.3%).

## 4. Sources

Verified means I fetched the page. Vendor = the vendor describing its own product.

| Source | Type | Vendor? | Status |
|---|---|---|---|
| https://blog.cloudflare.com/clef-decision-models (benchmarks, latency, Kev/Laya as competitors) | vendor blog | Cloudflare | V |
| https://developers.cloudflare.com/workers-ai/models/clef-flash/ (limits, price) | vendor docs | Cloudflare | V |
| https://developers.cloudflare.com/workers-ai/models/clef-2/ and https://developers.cloudflare.com/workers-ai/models/clef-omni/ | vendor docs | Cloudflare | V |
| https://developers.cloudflare.com/workers-ai/platform/pricing/ (free allowance, per-model prices) | vendor docs | Cloudflare | V |
| https://developers.cloudflare.com/changelog/post/2026-10-01-clef-workers-ai/ | vendor changelog | Cloudflare | V |
| https://aistudio.google.com/docs/models/gemini-decision-1 | vendor docs | Google | V |
| https://aistudio.google.com/docs/decisions-api | vendor docs | Google | V |
| https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-decision-2/ | vendor blog | Google | V |
| https://developers.openai.com/api/docs/guides/decisions | vendor docs | OpenAI | V |
| https://docs.typesafe.ai/models | vendor docs | TypeSafe | V |
| https://docs.typesafe.ai/primitives.md, /primitives/choice.md, /patterns.md, /confidence.md | vendor docs | TypeSafe | V |
| https://typesafe.ai/blog/jev-1-14 and https://typesafe.ai/blog/jev-1-16 | vendor blog | TypeSafe | V |
| https://spice.ai/learn/typesafe-jev (price, $5 credit, latency, noul/choice/score guidance) | third-party explainer (a vendor in a neighbouring market) | no | V as read; its numbers are secondhand |
| https://opencode.ai/docs/zen and https://opencode.ai/docs/go | host docs | OpenCode | V |
| https://jaredpalmer.com/blog/introducing-kev and https://github.com/jaredpalmer/kev/blob/main/README.md | author blog and README | Kev's author | V |
| https://arxiv.org/html/2610.21244 (System1-Arena) | paper | indep | V (first 200k of 224k characters read) |
| https://arxiv.org/html/2610.11392 (TypedBench) | paper | indep | V (read in full) |
| https://arxiv.org/html/2610.18233 (Consider, Then Choose) | paper | indep | V |
| https://arxiv.org/html/2612.07479 (Jev-Medical) | paper | indep | V |
| https://artificialanalysis.ai/articles/decision-index-v2 | independent leaderboard article (2026-11-08) | indep | V |
| https://benchlm.ai/benchmarks/artificial-analysis-decision-index (AA v2.1 mirror, snapshot 2026-12-21) | aggregator | indep | V as a mirror, U against AA itself |
| https://systemonemodels.org/compare/best-ai-decision-models/ (calibration error 0.013, JevBench) | aggregator, undated prices | indep | V as read, U on the numbers |
| https://every.to/also-true-for-humans/mini-vibe-check-typesafe-s-jev-judged-everything-i-ve-written-in-0-7-seconds | practitioner article | indep | V |
| Microsoft-Decision-1 coverage (infoworld, fourweekmba, beri.net, etc.) | secondary | n/a | U (search snippets only) |
| OpenAI Decisions coverage (unite.ai, rezolve.ai, etc.) and Gemini Decision 2 coverage (testingcatalog, datastudios, etc.) | secondary | n/a | U (search snippets only; not used for any [V] figure) |

Medium, LinkedIn, Towards AI and similar platforms were not used as evidence.

Open conflicts to resolve before relying on them:
1. Clef-flash context: 24,576 tokens (model page) vs 64K (changelog).
2. Jev 1.16 launch date: 12-16 (header and docs) vs 12-18 (page metadata).
3. Gemini Decision 2 context: 256K (blog) vs 262,144 (guide).
4. GPT-6 Luna index scores differ by source because AA's Max-reasoning LLM entry and the Decisions endpoint are different things.
5. `jev-latest` currently points to `jev-1.14.0` and `jev-preview` to `jev-1.16.0` per the docs page; TypeSafe said 1.13 and 1.14 deprecation notices are expected within a month of 2026-12-18.
6. Jev free access: `jev-1.13-free` is Zen-only and time-limited, so a config built on it may stop working.
