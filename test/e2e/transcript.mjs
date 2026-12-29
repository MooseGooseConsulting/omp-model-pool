import { readFileSync } from "node:fs";

export { assistantTurns, taskResultTexts, taskResultEnvelopes, TASK_RESULT_DONE };
/** Flatten OMP's string-or-blocks message content to text. */
function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part !== null && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

function transcriptEntries(file) {
  const out = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const text = line.trim();
    if (text.length === 0) continue;
    let entry;
    try {
      entry = JSON.parse(text);
    } catch {
      // Malformed bodies fail the header checks below; skip the line.
      continue;
    }
    if (entry !== null && typeof entry === "object") out.push(entry);
  }
  return out;
}

function identityOf(message) {
  if (typeof message.model !== "string") return undefined;
  return typeof message.provider === "string" ? `${message.provider}/${message.model}` : message.model;
}

/** Assistant turns as `{ identity, content }`, in order. */
function assistantTurns(file) {
  return transcriptEntries(file)
    .filter((e) => e.type === "message" && e.message !== null && typeof e.message === "object" && e.message.role === "assistant")
    .map((e) => ({ identity: identityOf(e.message), content: messageText(e.message.content).trim() }));
}

/** Where a `task` spawn's outcome can land, in transcript order. Up to OMP
 * 19.4 the `<task-result>` envelope (or the failure reason) was the task tool
 * result itself. From 19.6 the tool result only says the agent was spawned,
 * and the outcome arrives later as a `custom_message` with customType
 * `async-result`. Both shapes are read so the suite runs on either host. The
 * transcript role is camelCase `toolResult` (the wire format uses `"tool"`);
 * accept both spellings. */
function taskResultTexts(file) {
  const texts = [];
  for (const e of transcriptEntries(file)) {
    if (e.type === "message" && e.message !== null && typeof e.message === "object") {
      if (e.message.role === "toolResult" || e.message.role === "tool") texts.push(messageText(e.message.content));
    } else if (e.type === "custom_message" && e.customType === "async-result") {
      texts.push(messageText(e.content));
    }
  }
  return texts;
}

/** Each `<task-result …>…</task-result>` envelope, one per spawn id. On 19.6 a
 * single async-result message carries every envelope for spawns that finished
 * together, so envelopes are counted, not messages. A text holding an opening
 * tag but no closing one counts as one envelope. */
function taskResultEnvelopes(file) {
  const seen = new Set();
  return taskResultTexts(file)
    .flatMap((t) => {
      const all = t.match(/<task-result [\s\S]*?<\/task-result>/g);
      return all ?? (t.includes("<task-result ") ? [t] : []);
    })
    .filter((envelope) => {
      // A host that delivers one spawn on both channels yields the same id
      // twice; count each spawn once.
      const id = /<task-result id="([^"]+)"/.exec(envelope)?.[1];
      if (id === undefined) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
}

/** Any completed task tool result, regardless of the subagent instance name. */
const TASK_RESULT_DONE = /<task-result id="[^"]+" agent="[^"]+" status="completed"/;
