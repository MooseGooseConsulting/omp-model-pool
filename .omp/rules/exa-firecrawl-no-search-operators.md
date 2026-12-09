---
description: Block Google-style search operators (site:, inurl:, intitle:, filetype:, OR) in paid Exa and Firecrawl searches before execution
scope:
  - tool:mcp__exa_web_search_exa
  - tool:mcp__exa_web_search_advanced_exa
  - tool:mcp__firecrawl_search
  - tool:mcp__firecrawl_developer_search
  - tool:mcp__tavily_search
condition:
  - '\b(?:site|inurl|intitle|filetype|ext):\S+'
  - '\s+OR\s+'
---

Do NOT use Google-style search operators (`site:`, `inurl:`, `intitle:`, `filetype:`, `ext:`, boolean `OR`) in paid Exa or Firecrawl search calls.

- **Exa** is a **semantic** search engine: write a natural-language description of the content you want, and use the tool's explicit schema parameters (such as `includeDomains` / `excludeDomains`) instead of `site:`.
- For exact keyword, `site:`, or simple factual lookups, use the built-in `web_search` (SearXNG) tool instead of burning paid Exa/Firecrawl credits.
- Read the tool schema before calling Exa or Firecrawl.
