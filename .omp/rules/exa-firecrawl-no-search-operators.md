---
description: Block Google-style search operators (site:, inurl:, intitle:, filetype:) in paid Exa and Firecrawl searches before execution
scope:
  - tool:mcp__exa_web_search_exa
  - tool:mcp__exa_web_search_advanced_exa
  - tool:mcp__firecrawl_search
  - tool:mcp__firecrawl_developer_search
  - tool:mcp__tavily_search
condition:
  - '\b(?:site|inurl|intitle|filetype|ext):\S+'
---

Do NOT use Google-style search operators (`site:`, `inurl:`, `intitle:`, `filetype:`, `ext:`) in paid Exa or Firecrawl search calls. A bare `OR` is left to the search guard's judge rather than blocked here, since it is often natural language ("TCP OR UDP", "infection control in OR settings").

- **Exa** is a **semantic** search engine: write a natural-language description of the content you want, and use the tool's explicit schema parameters (such as `includeDomains` / `excludeDomains`) instead of `site:`.
- For exact keyword, `site:`, or simple factual lookups, use the built-in `web_search` (SearXNG) tool instead of burning paid Exa/Firecrawl credits.
- Read the tool schema before calling Exa or Firecrawl.
