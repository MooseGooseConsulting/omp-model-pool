import * as os from "node:os";
import * as path from "node:path";
import type { Candidate } from "./candidates.js";
import { record, type SessionEntry } from "./host.js";
import { resolveSkillReference } from "./judge.js";

type Touch = { kind: "hint" | "read-note" | "suggested-note" | "load"; name: string; index: number };
interface TranscriptScan {
  touches: Touch[];
  indices: Map<string, number>;
  priorStarts: Map<string, number>;
  refs: Map<string, string>;
  resetStart: number;
  contextStart: number;
}

function normalizedPath(value: string, cwd: string, platform: NodeJS.Platform) {
  const expanded = /^~[\\/]/.test(value) ? path.join(os.homedir(), value.slice(2)) : value;
  const resolved = /^[a-z]:[\\/]/i.test(expanded)
    ? path.win32.normalize(expanded)
    : path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
  const normalized = resolved.replaceAll("\\", "/");
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

const SELECTOR = /(?::(?:raw|-?\d+(?:[-+]\d*)?(?:,-?\d+(?:[-+]\d*)?)*))+$/;

const SKILL_SCHEME = "skill://";

export function externalSkillPath(ref: string, catalog: ReadonlyMap<string, Candidate>): string | undefined {
  const selector = SELECTOR.exec(ref);
  const body = ref.slice(0, selector?.index);
  if (!body.startsWith(SKILL_SCHEME)) return;
  // `skill://docs/pdf` may name a loaded skill that OMP namespaced as `docs/pdf`; its ref is `skill://` and OMP resolves it.
  const found = resolveSkillReference(body.slice(SKILL_SCHEME.length), candidate => catalog.has(candidate) ? candidate : undefined);
  const skill = found && catalog.get(found.name);
  if (!found || !skill || skill.ref.startsWith(SKILL_SCHEME)) return;
  let rest = found.rest;
  if (!rest || rest === "SKILL.md") return skill.filePath + (selector?.[0] ?? ":raw");
  try {
    rest = decodeURIComponent(rest);
  } catch { /* Not percent-encoded; use it as written. */ }
  if (path.isAbsolute(rest)) return;
  const directory = path.dirname(skill.filePath);
  const resolved = path.resolve(directory, rest);
  const relative = path.relative(directory, resolved);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
  return resolved + (selector?.[0] ?? "");
}

/**
 * The skill a `read` path loads, or undefined. A `skill://` reference counts only for the skill itself (its name,
 * or `<name>/SKILL.md`), not for another file inside it, and the name is resolved against the catalog so a name
 * containing "/" (`docs/pdf`) is found. `extraNames` are skills known to exist that the catalog no longer lists.
 */
export function skillBody(
  value: unknown,
  files: ReadonlyMap<string, string>,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  extraNames: Iterable<string> = [],
): string | undefined {
  if (typeof value !== "string") return;
  const body = value.replace(SELECTOR, "");
  if (body.startsWith(SKILL_SCHEME)) {
    const names = new Set([...files.values(), ...extraNames]);
    const found = resolveSkillReference(body.slice(SKILL_SCHEME.length), candidate => names.has(candidate) ? candidate : undefined);
    if (found) return found.rest === "" || found.rest === "SKILL.md" ? found.name : undefined;
    // A skill outside the hint catalog (hidden, or with no description) is still a read worth tracking,
    // so its instructions can be flagged when they fall out of context.
    return /^([^/\\:]+)(?:\/SKILL\.md)?$/.exec(body.slice(SKILL_SCHEME.length))?.[1];
  }
  return files.get(normalizedPath(body, cwd, platform));
}

export function skillFiles(catalog: ReadonlyMap<string, Candidate>, cwd: string, platform: NodeJS.Platform = process.platform): Map<string, string> {
  return new Map(Array.from(catalog.values(), skill => [normalizedPath(skill.filePath, cwd, platform), skill.name] as const));
}

export function scanTranscript(entries: readonly SessionEntry[], catalog: ReadonlyMap<string, Candidate>, cwd: string, platform: NodeJS.Platform = process.platform): TranscriptScan {
  const files = skillFiles(catalog, cwd, platform);
  const indices = new Map<string, number>();
  const pending = new Map<string, string>();
  const touches: Touch[] = [];
  const priorStarts = new Map<string, number>();
  const refs = new Map<string, string>();
  const known = new Set<string>();
  let resetStart = 0;
  let contextStart = 0;
  for (const [index, entry] of entries.entries()) {
    indices.set(entry.id, index);
    if (entry.type === "reset_boundary") {
      resetStart = index + 1;
      contextStart = resetStart;
      pending.clear();
    } else if (entry.type === "compaction" && "firstKeptEntryId" in entry) {
      priorStarts.set(entry.id, contextStart);
      contextStart = Math.max(resetStart, indices.get(entry.firstKeptEntryId) ?? index);
    } else if (entry.type === "custom_message" && "customType" in entry) {
      const details = record(entry.details);
      if (entry.customType === "skill-prompt" && typeof details?.name === "string") {
        touches.push({ kind: "load", name: details.name, index });
      } else if (entry.customType === "skill-hint" || entry.customType === "skill-compaction-note") {
        const skills = details?.skills;
        if (!Array.isArray(skills)) continue;
        for (const skill of skills) {
          const item = record(skill);
          if (typeof item?.name !== "string") continue;
          const kind = entry.customType === "skill-hint" ? "hint" : item.state === "suggested" ? "suggested-note" : "read-note";
          touches.push({ kind, name: item.name, index });
          known.add(item.name);
          if (typeof item.ref !== "string") continue;
          refs.set(item.name, item.ref);
          // A skill missing from a later scan is still recognised by the path it was suggested with.
          if (!item.ref.startsWith("skill://")) {
            const file = normalizedPath(item.ref.replace(SELECTOR, ""), cwd, platform);
            if (!files.has(file)) files.set(file, item.name);
          }
        }
      }
    } else if (entry.type === "message" && "message" in entry) {
      const { message } = entry;
      if (message.role === "assistant" && "content" in message) {
        for (const item of message.content) {
          const call = record(item);
          if (call?.type !== "toolCall" || call.name !== "read" || typeof call.id !== "string") continue;
          const name = skillBody(record(call.arguments)?.path, files, cwd, platform, known);
          if (name) pending.set(call.id, name);
        }
      } else if (message.role === "toolResult" && "toolCallId" in message) {
        const name = pending.get(message.toolCallId);
        if (name) {
          pending.delete(message.toolCallId);
          if (message.toolName === "read" && message.isError !== true) touches.push({ kind: "load", name, index });
        }
      }
    }
  }
  return { touches, indices, priorStarts, refs, resetStart, contextStart };
}

export function lostSkills(scan: TranscriptScan, boundaryEntryId: string, compactionEntryId: string): {
  gone: string[];
  stillInContext: string[];
  unreadHints: string[];
} {
  const { touches, indices, priorStarts, resetStart, contextStart } = scan;
  const previousStart = Math.max(resetStart, priorStarts.get(compactionEntryId) ?? contextStart);
  const boundary = Math.max(resetStart, indices.get(boundaryEntryId) ?? indices.get(compactionEntryId) ?? indices.size);
  const gone = new Set<string>();
  const stillInContext = new Set<string>();
  const unreadHints = new Set<string>();
  for (const { kind, name, index } of touches) {
    if (index < resetStart) continue;
    if (kind === "load" || index >= boundary) unreadHints.delete(name);
    if (index >= boundary) {
      if (kind === "load" || kind === "read-note") gone.delete(name);
      if (kind === "load") stillInContext.add(name);
    } else if (index >= previousStart) {
      if (kind === "hint" || kind === "suggested-note") unreadHints.add(name);
      else gone.add(name);
    }
  }
  for (const name of gone) unreadHints.delete(name);
  return { gone: [...gone], stillInContext: [...stillInContext], unreadHints: [...unreadHints] };
}
