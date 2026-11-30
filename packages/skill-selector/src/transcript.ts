import * as os from "node:os";
import * as path from "node:path";
import type { Candidate } from "./candidates.js";
import { record, type SessionEntry } from "./host.js";

type Touch = { kind: "hint" | "note" | "load"; name: string; index: number };
interface TranscriptScan {
  touches: Touch[];
  indices: Map<string, number>;
  priorStarts: Map<string, number>;
  resetStart: number;
  contextStart: number;
}

function normalizedPath(value: string) {
  const expanded = /^~[\\/]/.test(value) ? path.join(os.homedir(), value.slice(2)) : value;
  const resolved = /^[a-z]:[\\/]/i.test(expanded) ? path.win32.normalize(expanded) : path.resolve(expanded);
  return resolved.replaceAll("\\", "/").toLowerCase();
}

export function skillBody(value: unknown, files: ReadonlyMap<string, string>): string | undefined {
  if (typeof value !== "string") return;
  const body = value.replace(/(?::(?:raw|-?\d+(?:[-+]\d*)?(?:,-?\d+(?:[-+]\d*)?)*))+$/, "");
  if (body.startsWith("skill://")) return /^skill:\/\/([^/\\:]+)(?:\/SKILL\.md)?$/.exec(body)?.[1];
  return files.get(normalizedPath(body));
}

export function skillFiles(catalog: ReadonlyMap<string, Candidate>): Map<string, string> {
  return new Map(Array.from(catalog.values(), skill => [normalizedPath(skill.filePath), skill.name] as const));
}

export function scanTranscript(entries: readonly SessionEntry[], catalog: ReadonlyMap<string, Candidate>): TranscriptScan {
  const files = skillFiles(catalog);
  const indices = new Map<string, number>();
  const pending = new Map<string, string>();
  const touches: Touch[] = [];
  const priorStarts = new Map<string, number>();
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
        const kind = entry.customType === "skill-hint" ? "hint" : "note";
        for (const skill of skills) {
          const name = record(skill)?.name;
          if (typeof name === "string") touches.push({ kind, name, index });
        }
      }
    } else if (entry.type === "message" && "message" in entry) {
      const { message } = entry;
      if (message.role === "assistant" && "content" in message) {
        for (const item of message.content) {
          const call = record(item);
          if (call?.type !== "toolCall" || call.name !== "read" || typeof call.id !== "string") continue;
          const name = skillBody(record(call.arguments)?.path, files);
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
  return { touches, indices, priorStarts, resetStart, contextStart };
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
      if (kind !== "hint") gone.delete(name);
      if (kind === "load") stillInContext.add(name);
    } else if (index >= previousStart) {
      if (kind === "hint") unreadHints.add(name);
      else gone.add(name);
    }
  }
  for (const name of gone) unreadHints.delete(name);
  return { gone: [...gone], stillInContext: [...stillInContext], unreadHints: [...unreadHints] };
}
