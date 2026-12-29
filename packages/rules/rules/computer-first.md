---
description: For questions about host desktop/app state, check the actual app window with computer before guessing from files or processes
agents:
  - main
---

When the answer depends on live desktop state — is an app open, what does a
dialog/window say, did a GUI action take effect, what is on screen — use the
`computer` eval prelude first (`computer.capabilities()`, `computer.windows()`,
window screenshot/AX) instead of inferring from config files, processes, or
memory. Read-only inspection first; confirm before any consequential input
(clicks, typing, sends). If there is no relevant window, say so and fall back
to files/CLI. Do not use the computer for questions files answer directly.
