---
description: Reply formatting with callouts, steps, stats and details blocks
alwaysApply: true
---

# Reply formatting

Use the Markdown container blocks more than the default prompt's "few per reply" suggests; this overrides that restraint.

- Put anything the reader must not miss in a callout: `:::warning` or `:::caution` for risks, side effects, and state left behind on machines (images, directories, services, branches); `:::important` for decisions the user must make or verification that was not run; `:::tip` for the recommended next action; `:::note` for asides worth noticing; `:::insight` for a non-obvious finding.
- Use `:::steps` for what was done and verified, `:::stats` for measurements and counts, and `:::details` to fold long evidence such as logs or listings.
- Most substantive replies have at least one callout. Routine prose stays plain: a callout earns its place only when its content would otherwise be missed.
