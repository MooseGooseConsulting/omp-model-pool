# How the guard's cut-offs were chosen

The guard decides without a model, so its rule has to be right on its own. The rule was checked against real queries that independent models had labelled, and only changes that held up on queries set aside beforehand were kept.

## Method

1. **Collect.** `extract-queries.mjs` reads the OMP session files and the guard's decision log and writes every unique query sent to the guarded tools. The December 2026 run used 1,017 queries: 180 from OMP sessions, 437 from Claude Code sessions that called Exa, Firecrawl or Tavily, and a sample of 400 sent to OMP's built-in `web_search`.
2. **Label.** Two models labelled every query on their own, in different shuffled orders, from `rubric.txt`: `good` (natural language), `bad` (keyword list), `mixed` (partly each) or `lookup` (an exact name, identifier or error string). A third, stronger model labelled the 255 queries the first two had not settled, without seeing their labels. `consensus.mjs` takes the label two of them share; three different labels count as `mixed`.
3. **Split.** 30% of the queries, chosen by a hash of the query id, were held out. No cut-off was chosen on them.
4. **Search.** A hill climb over the rule's cut-offs and word list ran on the other 70%, scored by the cost table in `evaluate.mjs` (stopping a good query costs most).
5. **Check.** `evaluate.mjs --held-out` scores the built classifier on the held-out queries.

The two labellers agreed on 84.3% of queries (Cohen's kappa 0.68). A third candidate labeller was dropped: it marked plain keyword strings as good. One `bad` example in `rubric.txt` read "keyboards for programmers …" during that run; the "for" made it fit `mixed` as well, and it has been removed for later runs.

## What the search found

The hill climb did not find better thresholds. Rules with freely tuned cut-offs scored well on the queries they were tuned on and no better than the original `0.10` and `0.20` on the held-out ones. Three changes of structure did hold up, and they are what the guard now does:

- **A note for the middle band.** Queries between the two ratios used to pass in silence. They now run and the agent gets a note. This is most of the gain.
- **No stop under six words.** A keyword string of four or five words is as often an exact lookup as a lazy query, so it gets the note instead. Every cross-validation fold chose this.
- **Quoted phrases set aside on web-search tools, and a note for a keyword tail.** A quoted phrase asks for exact words, so its words are not counted. A sentence that ends in seven or more unconnected terms gets the note.

Held-out queries sent to Exa, Firecrawl or Tavily (180):

| Label | Before: pass / stop | After: pass / note / stop |
|---|---|---|
| good (40) | 40 / 0 | 34 / 6 / 0 |
| lookup (9) | 5 / 4 | 5 / 2 / 2 |
| mixed (19) | 14 / 5 | 2 / 13 / 4 |
| bad (112) | 12 / 100 | 3 / 11 / 98 |

## Running it again

The labelled queries are not in this repository: they are a record of what one person searched for. Keep them beside the decision log and pass the path.

```bash
npm run build -w packages/search-guard
node packages/search-guard/tuning/extract-queries.mjs --out queries.jsonl
# Label queries.jsonl twice with two different models, using rubric.txt as the system prompt and
# "id<TAB>query" lines as input, then:
node packages/search-guard/tuning/consensus.mjs queries.jsonl labels-a.tsv labels-b.tsv
# Label adjudicate.txt with a third model, then:
node packages/search-guard/tuning/consensus.mjs queries.jsonl labels-a.tsv labels-b.tsv labels-third.tsv
node packages/search-guard/tuning/evaluate.mjs labels.jsonl --held-out
```
