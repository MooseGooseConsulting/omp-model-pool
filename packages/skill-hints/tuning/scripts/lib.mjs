import os from "node:os"; import { fileURLToPath } from "node:url";
import fs from "node:fs"; import path from "node:path"; import { createHash } from "node:crypto"; import { pathToFileURL } from "node:url";
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replaceAll("\\", "/");
export const SESSIONS = path.join(os.homedir(), ".omp/agent/sessions").replaceAll("\\", "/");
export const VERSIONS = ["main", "d333", "b64c", "6c32", "34e4"];
export const sha = (s, n = 10) => createHash("sha1").update(s).digest("hex").slice(0, n);
export const heldOut = id => parseInt(createHash("sha1").update(`split:${id}`).digest("hex").slice(0, 8), 16) % 10 < 3; // same rule as search-guard/tuning/evaluate.mjs
export const readJsonl = f => fs.readFileSync(f, "utf8").split("\n").filter(l => l.trim()).map(l => { try { return JSON.parse(l); } catch { return undefined; } }).filter(Boolean);
export const writeJsonl = (f, rows) => fs.writeFileSync(f, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
export async function loadBuild(v, mod) { return import(pathToFileURL(`${ROOT}/builds/${v}/packages/skill-hints/dist/${mod}.js`).href); }
export function catalogMap() {
  const c = JSON.parse(fs.readFileSync(`${ROOT}/data/catalog.json`, "utf8"));
  return new Map(c.map(s => [s.name, { name: s.name, description: s.description, filePath: s.filePath, ref: `skill://${s.name}` }]));
}
export function allCatalogNames() { return new Set(JSON.parse(fs.readFileSync(`${ROOT}/data/catalog.raw.json`, "utf8")).map(s => s.name)); }
export function* walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) yield* walk(p); else if (e.name.endsWith(".jsonl")) yield p; } }
export function textOf(content) { if (typeof content === "string") return content; if (!Array.isArray(content)) return ""; return content.filter(b => b?.type === "text" && typeof b.text === "string").map(b => b.text).join("\n"); }
export function trimEntry(e) {
  const o = { type: e.type, id: e.id };
  if (e.type === "message" && e.message) {
    const m = e.message; const r = { role: m.role };
    if (m.role === "user") { r.content = [{ type: "text", text: textOf(m.content) }]; r.attribution = m.attribution; }
    else if (m.role === "assistant") r.content = (Array.isArray(m.content) ? m.content : []).flatMap(b => b.type === "text" ? [{ type: "text", text: b.text }] : b.type === "toolCall" ? [{ type: "toolCall", id: b.id, name: b.name, intent: b.intent, arguments: b.name === "read" ? { path: b.arguments?.path } : {} }] : []);
    else if (m.role === "toolResult") { r.toolCallId = m.toolCallId; r.toolName = m.toolName; r.isError = m.isError; }
    o.message = r;
  } else if (e.type === "custom_message") { o.customType = e.customType; if (e.customType === "skill-hint" || e.customType === "skill-compaction-note") o.details = { skills: (e.details?.skills || []).map(s => ({ name: s.name, ref: s.ref, state: s.state })) }; else if (e.customType === "skill-prompt") o.details = { name: e.details?.name }; }
  else if (e.type === "compaction") o.firstKeptEntryId = e.firstKeptEntryId;
  return o;
}
// Skill names read (confirmed by a non-error read result) in a list of entries, with entry index.
export function skillReads(entries) {
  const pend = new Map(); const out = [];
  entries.forEach((e, i) => {
    const m = e.message; if (e.type !== "message" || !m) return;
    if (m.role === "assistant") for (const b of m.content || []) { if (b.type !== "toolCall" || b.name !== "read") continue; const names = []; for (const part of String(b.arguments?.path ?? "").split(";")) { const p = part.trim().replace(/(?::(?:raw|-?\d+(?:[-+]\d*)?(?:,-?\d+(?:[-+]\d*)?)*))+$/, ""); let mm = /^skill:\/\/([^/\\:]+)/.exec(p) || /([^/\\]+)[/\\]SKILL\.md$/i.exec(p); if (mm) names.push(mm[1]); } if (names.length) pend.set(b.id, names); }
    else if (m.role === "toolResult" && pend.has(m.toolCallId)) { if (m.toolName === "read" && m.isError !== true) for (const n of pend.get(m.toolCallId)) out.push({ name: n, index: i }); pend.delete(m.toolCallId); }
  });
  return out;
}
export function hintsIn(entries) { const out = []; entries.forEach((e, i) => { if (e.type === "custom_message" && e.customType === "skill-hint") for (const s of e.details?.skills || []) out.push({ name: s.name, index: i }); }); return out; }
