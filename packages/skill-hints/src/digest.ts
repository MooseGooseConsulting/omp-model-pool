import { record, type SessionEntry } from "./host.js";

const MAX_DIGEST_CHARS = 2500;
const TOOL_HEADING = "Assistant did:";

// Session content is host data; other message kinds share these roles, so every block is checked.
function blocks(content: unknown): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  if (Array.isArray(content)) {
    for (const item of content) {
      const block = record(item);
      if (block) found.push(block);
    }
  }
  return found;
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  let text = "";
  for (const block of blocks(content)) {
    if (block.type === "text" && typeof block.text === "string" && block.text) {
      text += text ? `\n${block.text}` : block.text;
    }
  }
  return text;
}

function collapse(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function buildDigest(entries: readonly SessionEntry[], contextStart: number, prompt: string): string | undefined {
  const users: string[] = [];
  const tools: string[] = [];
  let reply = "";
  let atEnd = true;
  let inLatestTurn = true;
  let userCount = 0;

  for (let index = entries.length - 1; index >= contextStart; index--) {
    const entry = entries[index];
    const message = entry && entry.type === "message" && "message" in entry ? entry.message : undefined;
    if (!message) continue;
    if (message.role === "user" && "content" in message) {
      const text = textContent(message.content);
      if (atEnd && text.trim() === prompt.trim()) {
        atEnd = false;
        continue;
      }
      atEnd = false;
      inLatestTurn = false;
      const excerpt = collapse(text).slice(0, 300).trimEnd();
      if (excerpt) users.push(`User: ${excerpt}`);
      if (++userCount === 2) break;
    } else if (message.role === "assistant" && "content" in message) {
      atEnd = false;
      if (!inLatestTurn) continue;
      if (!reply) reply = collapse(textContent(message.content)).slice(-400).trimStart();
      const calls = blocks(message.content);
      for (let i = calls.length - 1; i >= 0 && tools.length < 12; i--) {
        const block = calls[i];
        if (block?.type !== "toolCall" || typeof block.name !== "string") continue;
        const name = collapse(block.name);
        const intent = typeof block.intent === "string" ? collapse(block.intent) : "";
        const line = intent ? `${name}: ${intent}` : name;
        tools.push(line.slice(0, MAX_DIGEST_CHARS - TOOL_HEADING.length - 1).trimEnd());
      }
    }
  }

  const replyLine = reply ? `Assistant said: ${reply}` : "";
  const lineLength = (total: number, line: string) => total + line.length + 1;
  let length = users.reduce(lineLength, 0) + tools.reduce(lineLength, 0)
    + (replyLine ? replyLine.length + 1 : 0) + (tools.length ? TOOL_HEADING.length + 1 : 0);
  // Count one extra newline so each dropped line has the same cost regardless of position.
  while (length > MAX_DIGEST_CHARS + 1 && users.length) length -= users.pop()!.length + 1;
  while (length > MAX_DIGEST_CHARS + 1 && tools.length) {
    length -= tools.pop()!.length + 1;
    if (!tools.length) length -= TOOL_HEADING.length + 1;
  }

  const lines = users.reverse();
  if (tools.length) lines.push(TOOL_HEADING, ...tools.reverse());
  if (replyLine) lines.push(replyLine);
  return lines.length ? lines.join("\n") : undefined;
}
