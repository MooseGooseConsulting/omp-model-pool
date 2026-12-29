// Direct OpenRouter tool-protocol check, separate from the OMP runtime: no OMP child, no shell/file tools,
// no server-side tools. One inert synthetic function, executed by this harness returning a fresh nonce;
// the model must call it with the exact opaque lookup ID given, then reproduce the result exactly.
// At most two requests, no retries; failures reject generically (never key, raw text, or challenge values).
import { randomBytes } from "node:crypto";
import { PROVIDERS, catalogEntryVerdict } from "./free-routes.mjs";
const CHAT_URL = PROVIDERS.openrouter.chatUrl;
const TOOL_NAME = "synthetic_lookup", ARGUMENT_KEY = "lookup_id", MAX_TOKENS = 256, TIMEOUT_MS = 60_000;
function fail(reason) { throw new Error(`OpenRouter tool round trip failed: ${reason}`); }
const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function singleChoice(payload) {
  if (!isRecord(payload)) fail("malformed response");
  if (payload.error) fail("provider returned an error");
  if (!Array.isArray(payload.choices) || payload.choices.length !== 1) fail("malformed response");
  return payload.choices[0];
}
/** Prove one verified free OpenRouter route; `route.entry` must be its catalog row. Resolves `{ ok: true }` only on an exact call + exact nonce answer. */
export async function verifyToolRoundTrip(route, apiKey, fetchImpl = fetch) {
  if (route?.provider !== "openrouter" || !isRecord(route.entry) || route.entry.id !== route.catalogId ||
      !catalogEntryVerdict(route.entry, "openrouter").free) fail("route is not a verified free OpenRouter route");
  const parameters = route.entry.supported_parameters;
  if (!Array.isArray(parameters) || !parameters.includes("tools")) fail("route does not advertise tools");
  if (typeof apiKey !== "string" || apiKey.trim().length === 0) fail("OpenRouter credential is required");
  if (typeof fetchImpl !== "function") fail("request failed");
  const post = async (body) => {
    const phase = body.tools ? "function call" : "tool result";
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let response;
    try {
      response = await fetchImpl(CHAT_URL, {
        method: "POST", redirect: "error", signal,
        headers: { accept: "application/json", authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      fail(signal.aborted ? `${phase} timed out` : "request failed");
    }
    if (!response?.ok) {
      try { await response?.body?.cancel(); } catch { /* error bodies are never read */ }
      fail(Number.isInteger(response?.status) ? `HTTP ${response.status}` : "HTTP error");
    }
    try {
      return await response.json();
    } catch {
      fail(signal.aborted ? `${phase} timed out reading response` : "invalid response");
    }
  };
  const lookupId = `lookup_${randomBytes(16).toString("hex")}`;
  const system = { role: "system", content: `Synthetic tool protocol check. Call ${TOOL_NAME} exactly once with ${ARGUMENT_KEY} set exactly to the opaque ID in the user message. When the tool result returns, reply with exactly its content and nothing else.` };
  const user = { role: "user", content: `Call ${TOOL_NAME} exactly once with ${ARGUMENT_KEY} "${lookupId}".` };
  const first = singleChoice(await post({
    model: route.catalogId, messages: [system, user],
    tools: [{
      type: "function",
      function: {
        name: TOOL_NAME,
        description: "Inert synthetic lookup for a tool protocol check. Returns a fresh nonce.",
        parameters: {
          type: "object", properties: { [ARGUMENT_KEY]: { type: "string" } },
          required: [ARGUMENT_KEY], additionalProperties: false,
        },
      },
    }],
    temperature: 0, max_tokens: MAX_TOKENS, stream: false,
  }));
  if (first?.finish_reason !== "tool_calls") fail("tool call finish reason was not tool_calls");
  const assistant = first.message;
  if (assistant?.role !== "assistant") fail("malformed response");
  if (assistant.content) fail("unexpected text with tool call");
  if (!Array.isArray(assistant.tool_calls) || assistant.tool_calls.length !== 1) fail("expected exactly one tool call");
  const call = assistant.tool_calls[0];
  if (typeof call?.id !== "string" || !call.id.trim()) fail("tool call id missing");
  if (call.type !== "function") fail("wrong tool type");
  if (call.function?.name !== TOOL_NAME) fail("tool call name mismatch");
  let args;
  try {
    if (typeof call.function.arguments !== "string") throw new Error("arguments must be a JSON string");
    args = JSON.parse(call.function.arguments);
  } catch { fail("tool call arguments mismatch"); }
  const keys = isRecord(args) ? Object.keys(args) : [];
  if (keys.length !== 1 || keys[0] !== ARGUMENT_KEY || args[ARGUMENT_KEY] !== lookupId) fail("tool call arguments mismatch");
  // Generated only now, from an independent draw: unavailable to the first call, and prefixed unlike the lookup ID.
  const nonce = `tool_result_${randomBytes(16).toString("hex")}`;
  const second = singleChoice(await post({
    model: route.catalogId, messages: [system, user, assistant, { role: "tool", tool_call_id: call.id, content: nonce }],
    temperature: 0, max_tokens: MAX_TOKENS, stream: false,
  }));
  if (second?.finish_reason !== "stop") fail("final finish reason was not stop");
  const final = second.message;
  if (final?.role !== "assistant") fail("malformed response");
  if (final.tool_calls?.length) fail("unexpected additional tool call after the result");
  if (final.content !== nonce) fail("final answer did not match the tool result exactly");
  return { ok: true };
}
