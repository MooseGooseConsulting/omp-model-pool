// Offline edges for the direct OpenRouter tool round-trip check. Mocks return real `Response` objects;
// the key is a fake literal used only to prove it never leaks into a verdict.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { verifyToolRoundTrip } from "./tool-acceptance.mjs";
import { PROVIDERS } from "./free-routes.mjs";
const API_KEY = "offline-fake-key-for-leak-checks", RAW = "raw-provider-text-that-must-never-surface";
function freeRoute(entryOver = {}, routeOver = {}) {
  const entry = { id: "owner/model-1b:free", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools", "max_tokens"], ...entryOver };
  return { provider: "openrouter", catalogId: entry.id, entry, ...routeOver };
}
const extractLookupId = (body) => /lookup_[0-9a-f]+/.exec(body.messages.find((m) => m.role === "user").content)[0];
const firstOk = body => ({
  choices: [{
    finish_reason: "tool_calls",
    message: {
      role: "assistant", content: null,
      tool_calls: [{
        id: "call_test_1", type: "function",
        function: { name: body.tools[0].function.name, arguments: JSON.stringify({ lookup_id: extractLookupId(body) }) },
      }],
    },
  }],
});
const secondOk = (body) => ({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: body.messages.find((m) => m.role === "tool").content } }] });
function makeFetch(steps) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options, body: JSON.parse(options.body), rawBody: options.body });
    const step = steps[calls.length - 1]; assert.ok(step !== undefined, `unexpected request #${calls.length}: retries are forbidden`);
    if (step instanceof Error) throw step;
    const payload = typeof step === "function" ? step(calls.at(-1).body) : step;
    return payload instanceof Response ? payload : Response.json(payload);
  };
  return { calls, fetchImpl };
}
function safeReject(promise, pattern) {
  return assert.rejects(promise, err => {
    assert.match(err.message, /^OpenRouter tool round trip failed: /);
    assert.match(err.message, pattern);
    assert.ok(!err.message.includes(API_KEY) && !err.message.includes(RAW), "verdict leaked a key or raw text");
    return true;
  });
}
describe("happy path", () => {
  it("completes the exact two-request round trip on the fixed endpoint", async () => {
    const { calls, fetchImpl } = makeFetch([firstOk, secondOk]);
    assert.deepEqual(await verifyToolRoundTrip(freeRoute(), API_KEY, fetchImpl), { ok: true }); assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.url, "https://openrouter.ai/api/v1/chat/completions"); assert.equal(call.url, PROVIDERS.openrouter.chatUrl);
      assert.equal(call.options.method, "POST"); assert.equal(call.options.redirect, "error"); assert.ok(call.options.signal instanceof AbortSignal);
      assert.equal(call.options.headers.authorization, `Bearer ${API_KEY}`); assert.equal(call.body.model, "owner/model-1b:free"); assert.equal(call.body.stream, false);
      assert.ok(call.body.max_tokens > 0 && call.body.max_tokens <= 512); assert.equal(call.body.plugins, undefined);
    }
    const [first, second] = calls, lookupId = extractLookupId(first.body);
    assert.equal(first.body.tools.length, 1); assert.equal(first.body.tools[0].type, "function");
    assert.deepEqual(first.body.tools[0].function.parameters.required, ["lookup_id"]); assert.equal(first.body.tools[0].function.parameters.additionalProperties, false);
    assert.equal(first.body.tool_choice, undefined, "Flint does not advertise tool_choice; none is forced");
    const assistant = second.body.messages.find((m) => m.role === "assistant"), result = second.body.messages.find((m) => m.role === "tool");
    assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), { lookup_id: lookupId }); assert.equal(result.tool_call_id, assistant.tool_calls[0].id);
    assert.ok(result.content.length > 0 && !result.content.includes(lookupId) && !first.rawBody.includes(result.content), "fresh nonce, unavailable to call one");
    assert.equal(second.body.tools, undefined); assert.equal(second.body.tool_choice, undefined);
  });
});
describe("route and credential vetting (zero requests)", () => {
  const cases = [
    ["kilo route", freeRoute({}, { provider: "kilo" }), /verified free/],
    ["paid pricing", freeRoute({ pricing: { prompt: "0.001", completion: "0" } }), /verified free/],
    ["unknown pricing", freeRoute({ pricing: { prompt: null, completion: "0" } }), /verified free/],
    ["entry mismatch", freeRoute({}, { catalogId: "owner/other-2b:free" }), /verified free/],
    ["missing entry", { provider: "openrouter", catalogId: "owner/model-1b:free" }, /verified free/],
    ["no tools advertised", freeRoute({ supported_parameters: ["max_tokens"] }), /does not advertise tools/],
    ["missing capability data", freeRoute({ supported_parameters: undefined }), /does not advertise tools/],
    ["null route", null, /verified free/],
  ];
  for (const [name, route, pattern] of cases) it(`rejects ${name}`, async () => { const { calls, fetchImpl } = makeFetch([]); await safeReject(verifyToolRoundTrip(route, API_KEY, fetchImpl), pattern); assert.equal(calls.length, 0); });
  for (const badKey of ["", "   ", undefined]) it(`rejects credential ${String(badKey)}`, async () => { const { calls, fetchImpl } = makeFetch([]); await safeReject(verifyToolRoundTrip(freeRoute(), badKey, fetchImpl), /credential is required/); assert.equal(calls.length, 0); });
});
describe("first-response mismatches (one request, no retry)", () => {
  const mut = (fn) => (body) => { const p = structuredClone(firstOk(body)); fn(p, body); return p; };
  const cases = [
    ["provider error", { error: { message: RAW } }, /provider returned an error/],
    ["stop text", mut((p) => { p.choices[0].finish_reason = "stop"; p.choices[0].message.content = "hi"; }), /not tool_calls/],
    ["length finish", mut((p) => { p.choices[0].finish_reason = "length"; }), /not tool_calls/],
    ["empty choices", { choices: [] }, /malformed response/],
    ["text with call", mut((p) => { p.choices[0].message.content = "calling"; }), /unexpected text/],
    ["no tool calls", mut((p) => { p.choices[0].message.tool_calls = []; }), /exactly one tool call/],
    ["duplicate calls", mut((p) => p.choices[0].message.tool_calls.push({ ...p.choices[0].message.tool_calls[0], id: "call_2" })), /exactly one tool call/],
    ["missing call id", mut((p) => { delete p.choices[0].message.tool_calls[0].id; }), /tool call id missing/],
    ["wrong tool type", mut(p => { p.choices[0].message.tool_calls[0].type = "custom"; }), /wrong tool type/],
    ["echoed user message", mut(p => { p.choices[0].message.role = "user"; }), /malformed response/],
    ["wrong tool name", mut((p) => { p.choices[0].message.tool_calls[0].function.name = "other_tool"; }), /name mismatch/],
    ["wrong lookup value", mut((p) => { p.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({ lookup_id: "lookup_deadbeef" }); }), /arguments mismatch/],
    ["extra argument", mut((p, b) => { p.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({ lookup_id: extractLookupId(b), extra: 1 }); }), /arguments mismatch/],
    ["missing argument", mut((p) => { p.choices[0].message.tool_calls[0].function.arguments = "{}"; }), /arguments mismatch/],
    ["malformed arguments", mut((p) => { p.choices[0].message.tool_calls[0].function.arguments = "{nope"; }), /arguments mismatch/],
    ["object arguments", mut((p, b) => { p.choices[0].message.tool_calls[0].function.arguments = { lookup_id: extractLookupId(b) }; }), /arguments mismatch/],
  ];
  for (const [name, step, pattern] of cases) it(`rejects ${name}`, async () => { const { calls, fetchImpl } = makeFetch([step]); await safeReject(verifyToolRoundTrip(freeRoute(), API_KEY, fetchImpl), pattern); assert.equal(calls.length, 1); });
  it("rejects HTTP errors without surfacing the body", async () => { const { calls, fetchImpl } = makeFetch([new Response(RAW, { status: 429 })]); await safeReject(verifyToolRoundTrip(freeRoute(), API_KEY, fetchImpl), /HTTP 429/); assert.equal(calls.length, 1); });
  it("rejects network failures generically", async () => { const { calls, fetchImpl } = makeFetch([new Error(`dial ${API_KEY} ${RAW}`)]); await safeReject(verifyToolRoundTrip(freeRoute(), API_KEY, fetchImpl), /request failed/); assert.equal(calls.length, 1); });
  it("rejects invalid JSON", async () => { const { calls, fetchImpl } = makeFetch([new Response("not json", { status: 200 })]); await safeReject(verifyToolRoundTrip(freeRoute(), API_KEY, fetchImpl), /invalid response/); assert.equal(calls.length, 1); });
});
describe("follow-up mismatches (exactly two requests)", () => {
  const nonceOf = (b) => b.messages.find((m) => m.role === "tool").content;
  const wrong = (content, finish = "stop", extra = {}) => (b) => ({ choices: [{ finish_reason: finish, message: { role: "assistant", content: typeof content === "function" ? content(b) : content, ...extra } }] });
  const cases = [
    ["different text", wrong("nope"), /did not match/],
    ["trailing punctuation", wrong((b) => `${nonceOf(b)}.`), /did not match/],
    ["empty text", wrong(""), /did not match/],
    ["length finish", wrong(nonceOf, "length"), /not stop/],
    ["second tool call", wrong(null, "tool_calls", { tool_calls: [{ id: "c2", type: "function", function: { name: "synthetic_lookup", arguments: "{}" } }] }), /not stop/],
    ["stop with an extra call", wrong(nonceOf, "stop", { tool_calls: [{ id: "c2" }] }), /additional tool call/],
    ["provider error", () => ({ error: { message: RAW } }), /provider returned an error/],
  ];
  for (const [name, second, pattern] of cases) it(`rejects ${name}`, async () => { const { calls, fetchImpl } = makeFetch([firstOk, second]); await safeReject(verifyToolRoundTrip(freeRoute(), API_KEY, fetchImpl), pattern); assert.equal(calls.length, 2); });
  it("rejects a follow-up HTTP error without a third request", async () => { const { calls, fetchImpl } = makeFetch([firstOk, new Response(RAW, { status: 502 })]); await safeReject(verifyToolRoundTrip(freeRoute(), API_KEY, fetchImpl), /HTTP 502/); assert.equal(calls.length, 2); });
});
