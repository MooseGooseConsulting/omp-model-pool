# OMP Search Guard

Stops an agent before it spends a paid search call on a keyword list, and tells it how to write the query as a sentence for that tool. A query that is only partly a keyword list runs, and the agent gets a note on how to write the next one.

Exa is a neural search engine: it matches the meaning of a sentence that describes the page you want. Firecrawl and Tavily search also rank by how well a page answers a natural-language request. Agents tend to send all three a bag of keywords instead. The guard checks each query before the tool runs and, when it is a keyword list, returns a short message with the query, the reason and a rewrite example. In the logged calls this guard was built from, every agent that got such a message sent a proper sentence on its next call.

The check is deterministic: no judge model, no network call, no timeout. The same query always gets the same answer.

## Install

See the [repository README](../../README.md#install). To try a checkout without installing it: `omp --no-extensions -e ./packages/search-guard`.

## What is checked

| Tool | Profile |
|---|---|
| `mcp__exa_web_search_exa`, `mcp__exa_web_search_advanced_exa` | `exa` |
| `mcp__firecrawl_search`, `mcp__firecrawl_developer_search`, `mcp__tavily_search` | `web` |

For each call the guard looks only at `query`:

1. **Empty query.** Stopped on every tool.
2. **Search operators** (`site:`, `inurl:`, `intitle:`, `filetype:`, `ext:`, `related:`).
   - `exa`: stopped. Exa does not use operators; the message points to `includeDomains` and `excludeDomains`.
   - `web`: allowed, as these tools document them. The operators are set aside and the rest of the query is checked on its own. Upper-case `OR`, `AND` and `NOT` are set aside the same way, so a boolean chain of keywords is still a keyword list.
3. **Keyword list.** The guard counts the share of function words ("a", "that", "for", "with", …) among the query's words. A sentence has many; a keyword list has none.
   - Below `0.10`, with at least 6 words: stopped as a keyword list.
   - Below `0.10`, with 4 or 5 words: allowed with a note. A string that short is as often an exact lookup of a name or an error message as a lazy query.
   - `0.10` up to `0.20`: allowed with a note.
   - `0.20` and above, ending in 7 or more unconnected terms (a sentence with a keyword tail): allowed with a note.
   - `0.20` and above otherwise: allowed as `semantic`.
4. **Quoted phrases.** On `web` tools a `"quoted phrase"` asks for exact words, so its words are set aside like an operator. Exa has no such operator, so there they count as ordinary words.

Queries shorter than 4 words are allowed (`short`). The word list is English: a query that is mostly non-Latin script is allowed without scoring (`unscored`), and a keyword-free sentence in another Latin-script language can be mistaken for a keyword list. The block limit below keeps that from stopping an agent for long.

## Notes

A query that runs but is partly a keyword list is logged as `borderline`. The agent gets a note with the search result: what was wrong with the query, how to write the next one for that tool, and an example. The note is an instruction from the extension, delivered after the tool result; the search itself is not delayed or changed.

An agent gets a note at most once every 10 minutes, so a burst of searches does not repeat the same advice. A stop starts the same cooldown, because its message teaches the same thing. Set `noteCooldownMs` to change the gap, or `notes` to `false` to send none.

## Block limit

The same agent is stopped at most twice in a row. Its next call then runs with a note saying why, and is logged as `allow_after_teach`. That note is not held back by the cooldown: it tells the agent the query ran although it was still wrong, which the two stop messages did not. Blocks within 3 seconds of the first one count as one batch, so three parallel keyword queries are one strike, not three. A query that passes resets the count. Empty queries are always stopped and do not count.

## Decision log

Every checked call is appended to `<agentDir>/search-guard/decisions.jsonl` (normally `~/.omp/agent/search-guard/decisions.jsonl`), rotated to `decisions.jsonl.1` at 5 MiB. An entry holds the time, session id, agent, tool, profile, `decision` (`allow`, `allow_with_note`, `block` or `allow_after_teach`), `class`, `ratio`, `words`, for a borderline query the `note` reason (and `noteSkipped: "cooldown"` when the note was held back), any operators and the query text (the first 2,000 characters, with the full length in `queryChars` when it is longer). No other tool argument is logged; for an empty query only the argument names are.

## Configure

Optional file `<agentDir>/search-guard.json`:

```json
{
  "enabled": true,
  "ratioThreshold": 0.1,
  "minWords": 4,
  "blockMinWords": 6,
  "notes": true,
  "noteCooldownMs": 600000,
  "tools": {
    "mcp__exa_get_code_context_exa": "exa",
    "mcp__tavily_search": false
  }
}
```

- `ratioThreshold` (0 to 1): the share of function words below which a query is a keyword list.
- `minWords` (1 to 50): shorter queries are not checked.
- `blockMinWords` (1 to 50): a keyword list with fewer words than this gets a note instead of being stopped.
- `notes`: `false` sends no notes; borderline queries then pass in silence.
- `noteCooldownMs` (0 or more): the shortest time between two notes to the same agent. `0` sends one with every borderline query.
- `tools`: adds a tool with profile `"exa"` or `"web"`, or removes a default one with `false`.

Invalid values fall back to the defaults. Set `SEARCH_GUARD_DISABLED=1` to turn the guard off for one process.

## Development

```bash
npm run build -w packages/search-guard
node --test packages/search-guard/test/*.test.mjs
```

`test/fixtures/logged-queries.json` holds queries agents really sent, with the class each must keep getting. Add a query there when the guard gets one wrong.

The cut-offs were chosen against 1,017 labelled queries; [tuning/README.md](tuning/README.md) describes the method, the result and how to run it again.
