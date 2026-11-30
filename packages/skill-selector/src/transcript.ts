import * as os from "node:os";
import * as path from "node:path";
import type { Candidate } from "./candidates.js";
import { record, type SessionEntry } from "./host.js";

type Touch = { kind: "hint" | "note" | "load"; name: string; index: number };
interface TranscriptScan {
  touches: Touch[];
  indices: Map<string, number>;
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
  let lastCompaction: { firstKeptEntryId: string; index: number } | undefined;
  for (const [index, entry] of entries.entries()) {
    indices.set(entry.id, index);
    if (entry.type === "compaction" && "firstKeptEntryId" in entry) {
      lastCompaction = { firstKeptEntryId: entry.firstKeptEntryId, index };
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
  const contextStart = lastCompaction ? indices.get(lastCompaction.firstKeptEntryId) ?? lastCompaction.index : 0;
  return { touches, indices, contextStart };
}

export function lostSkills(scan: TranscriptScan, boundaryEntryId: string, compactionEntryId: string): { gone: string[]; stillInContext: string[] } {
  const { touches, indices } = scan;
  const boundary = indices.get(boundaryEntryId) ?? indices.get(compactionEntryId) ?? indices.size;
  const gone = new Set<string>();
  const stillInContext = new Set<string>();
  for (const { kind, name, index } of touches) {
    if (index < boundary) {
      if (kind === "load") gone.add(name);
    } else if (kind !== "hint") {
      gone.delete(name);
      if (kind === "load") stillInContext.add(name);
    }
  }
  return { gone: [...gone], stillInContext: [...stillInContext] };
}
