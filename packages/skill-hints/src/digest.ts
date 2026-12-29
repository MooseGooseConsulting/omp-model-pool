import { record, type SessionEntry } from "./host.js";

export const DEFAULT_MAX_DIGEST_CHARS = 12_000;
const MAX_TURNS = 8;
const USER_EXCERPT_CHARS = 1_500;
const ASSISTANT_EXCERPT_CHARS = 1_500;
const LATEST_TURN_TOOLS = 12;
const OLDER_TURN_TOOLS = 4;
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

function clipUser(text: string): string {
  const collapsed = collapse(text);
  if (collapsed.length <= USER_EXCERPT_CHARS) return collapsed;
  const head = Math.floor(USER_EXCERPT_CHARS * 0.65);
  const tail = USER_EXCERPT_CHARS - head - 5;
  return `${collapsed.slice(0, head).trimEnd()} [...] ${collapsed.slice(-tail).trimStart()}`;
}

function clipAssistant(text: string): string {
  const collapsed = collapse(text);
  if (collapsed.length <= ASSISTANT_EXCERPT_CHARS) return collapsed;
  return collapsed.slice(-ASSISTANT_EXCERPT_CHARS).trimStart();
}

interface TurnSegment {
  user?: string;
  tools: string[];
  reply?: string;
}

function renderTurn(turn: TurnSegment, maxLineLen: number): string[] {
  const lines: string[] = [];
  if (turn.user) lines.push(`User: ${turn.user}`.slice(0, maxLineLen).trimEnd());
  if (turn.tools.length) {
    lines.push(TOOL_HEADING);
    const toolCap = Math.max(1, maxLineLen - TOOL_HEADING.length - 1);
    for (const tool of turn.tools) lines.push(tool.slice(0, toolCap).trimEnd());
  }
  if (turn.reply) lines.push(`Assistant said: ${turn.reply}`.slice(0, maxLineLen).trimEnd());
  return lines;
}

export function buildDigest(
  entries: readonly SessionEntry[],
  contextStart: number,
  prompt: string,
  maxChars = DEFAULT_MAX_DIGEST_CHARS,
): string | undefined {
  if (maxChars <= 0) return undefined;

  // Walk backwards collecting up to MAX_TURNS complete or partial turns (newest first).
  const turnsNewestFirst: TurnSegment[] = [];
  let current: TurnSegment | undefined;
  let atEnd = true;
  let turnIndex = 0;

  const ensureTurn = () => {
    if (!current) {
      current = { tools: [] };
      turnsNewestFirst.push(current);
    }
    return current;
  };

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
      const excerpt = clipUser(text);
      const turn = ensureTurn();
      if (excerpt) turn.user = excerpt;
      current = undefined;
      turnIndex++;
      if (turnIndex >= MAX_TURNS) break;
    } else if (message.role === "assistant" && "content" in message) {
      atEnd = false;
      const turn = ensureTurn();
      if (!turn.reply) {
        const reply = clipAssistant(textContent(message.content));
        if (reply) turn.reply = reply;
      }
      const toolCap = turnIndex === 0 ? LATEST_TURN_TOOLS : OLDER_TURN_TOOLS;
      const calls = blocks(message.content);
      for (let i = calls.length - 1; i >= 0 && turn.tools.length < toolCap; i--) {
        const block = calls[i];
        if (block?.type !== "toolCall" || typeof block.name !== "string") continue;
        const name = collapse(block.name);
        const intent = typeof block.intent === "string" ? collapse(block.intent) : "";
        const line = intent ? `${name}: ${intent}` : name;
        turn.tools.push(line);
      }
    }
  }

  // Reverse each turn's tools into chronological order, and reverse turns oldest -> newest.
  const turns = turnsNewestFirst.reverse().map(turn => ({
    ...turn,
    tools: [...turn.tools].reverse(),
  }));

  const lines: string[] = [];
  for (const turn of turns) {
    lines.push(...renderTurn(turn, maxChars));
  }
  if (!lines.length) return undefined;

  // Trim oldest lines first until within maxChars, preserving a valid TOOL_HEADING if trimming lands inside a tool block.
  let total = lines.reduce((sum, line) => sum + line.length, 0) + Math.max(0, lines.length - 1);
  let start = 0;
  let droppedHeading = false;
  const isSectionStart = (line: string) =>
    line.startsWith("User:") || line.startsWith("Assistant said:") || line === TOOL_HEADING;
  while (total > maxChars && start < lines.length) {
    const removed = lines[start++]!;
    total -= removed.length + (start < lines.length ? 1 : 0);
    if (removed === TOOL_HEADING) droppedHeading = true;
    else if (isSectionStart(removed)) droppedHeading = false;
    while (start < lines.length && lines[start] === TOOL_HEADING) {
      const next = lines[start + 1];
      if (!next || isSectionStart(next)) {
        const orphan = lines[start++]!;
        total -= orphan.length + (start < lines.length ? 1 : 0);
        droppedHeading = false;
      } else {
        break;
      }
    }
  }
  let kept = lines.slice(start);
  if (droppedHeading && kept.length && !isSectionStart(kept[0]!)) {
    const withHeading = [TOOL_HEADING, ...kept];
    let len = withHeading.reduce((sum, line) => sum + line.length, 0) + withHeading.length - 1;
    while (len > maxChars && withHeading.length > 2 && !isSectionStart(withHeading[1]!)) {
      const dropped = withHeading.splice(1, 1)[0]!;
      len -= dropped.length + 1;
    }
    kept = len <= maxChars ? withHeading : kept;
  }
  if (!kept.length) return undefined;
  const joined = kept.join("\n");
  return joined.length > maxChars ? joined.slice(0, maxChars).trimEnd() : joined;
}
