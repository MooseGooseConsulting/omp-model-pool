# OMP Search Guard

Stops an agent before it spends a paid search call on a keyword list, and tells it how to write the query as a sentence for that tool.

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
   - Below `0.10`, with at least 4 words: stopped as a keyword list.
   - `0.10` up to `0.20`: allowed and logged as `borderline`, so the threshold can be tuned from the log.
   - `0.20` and above: allowed as `semantic`.

Queries shorter than 4 words are allowed (`short`). The word list is English: a query that is mostly non-Latin script is allowed without scoring (`unscored`), and a keyword-free sentence in another Latin-script language can be mistaken for a keyword list. The block limit below keeps that from stopping an agent for long.

## Block limit

The same agent is stopped at most twice in a row. Its next call then runs and is logged as `allow_after_teach`. Blocks within 3 seconds of the first one count as one batch, so three parallel keyword queries are one strike, not three. A query that passes resets the count. Empty queries are always stopped and do not count.

## Decision log

Every checked call is appended to `<agentDir>/search-guard/decisions.jsonl` (normally `~/.omp/agent/search-guard/decisions.jsonl`), rotated to `decisions.jsonl.1` at 5 MiB. An entry holds the time, session id, agent, tool, profile, `decision` (`allow`, `block` or `allow_after_teach`), `class`, `ratio`, `words`, any operators and the query text (the first 2,000 characters, with the full length in `queryChars` when it is longer). No other tool argument is logged; for an empty query only the argument names are.

## Configure

Optional file `<agentDir>/search-guard.json`:

```json
{
  "enabled": true,
  "ratioThreshold": 0.1,
  "minWords": 4,
  "tools": {
    "mcp__exa_get_code_context_exa": "exa",
    "mcp__tavily_search": false
  }
}
```

- `ratioThreshold` (0 to 1): the share of function words below which a query is a keyword list.
- `minWords` (1 to 50): shorter queries are not checked.
- `tools`: adds a tool with profile `"exa"` or `"web"`, or removes a default one with `false`.

Invalid values fall back to the defaults. Set `SEARCH_GUARD_DISABLED=1` to turn the guard off for one process.

## Development

```bash
npm run build -w packages/search-guard
node --test packages/search-guard/test/*.test.mjs
```

`test/fixtures/logged-queries.json` holds queries agents really sent, with the class each must keep getting. Add a query there when the guard gets one wrong.
