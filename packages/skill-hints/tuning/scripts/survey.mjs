// Survey of session files: counts only, no user text printed.
import fs from "node:fs"; import path from "node:path";
import os from "node:os"; const ROOT = path.join(os.homedir(), ".omp/agent/sessions");
const out = { projects: {}, totals: { files: 0, mainFiles: 0, subFiles: 0, userPrompts: 0, userPromptsAgentAttr: 0, skillReads: 0, hints: 0, skillPrompts: 0 } };
function* walk(dir, depth = 0) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) yield* walk(p, depth + 1); else if (e.name.endsWith(".jsonl")) yield p; } }
for (const proj of fs.readdirSync(ROOT)) {
  if (proj.includes("-tmp")) continue;
  const pdir = path.join(ROOT, proj);
  const st = { files: 0, sub: 0, prompts: 0, reads: 0, hints: 0 };
  for (const f of walk(pdir)) {
    const isSub = path.dirname(f) !== pdir; st.files++; if (isSub) st.sub++;
    for (const line of fs.readFileSync(f, "utf8").split("\n")) {
      if (!line.trim()) continue; let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === "message" && e.message?.role === "user") { if (e.message.attribution === "user") { st.prompts++; } else out.totals.userPromptsAgentAttr++; }
      if (e.type === "custom_message" && e.customType === "skill-hint") st.hints++;
      if (e.type === "custom_message" && e.customType === "skill-prompt") out.totals.skillPrompts++;
      if (e.type === "message" && e.message?.role === "assistant") for (const c of e.message.content || []) if (c.type === "toolCall" && c.name === "read" && /skill:\/\/|SKILL\.md/.test(JSON.stringify(c.arguments))) st.reads++;
    }
  }
  out.projects[proj] = st; out.totals.files += st.files; out.totals.subFiles += st.sub; out.totals.userPrompts += st.prompts; out.totals.skillReads += st.reads; out.totals.hints += st.hints;
}
console.log(JSON.stringify(out.totals)); for (const [k, v] of Object.entries(out.projects)) console.log(k.slice(0, 50), JSON.stringify(v));
