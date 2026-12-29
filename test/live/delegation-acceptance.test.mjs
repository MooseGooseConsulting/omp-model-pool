import assert from "node:assert/strict";
import test from "node:test";
import { requireTextStream, verifyDelegatedRecovery } from "./delegation-acceptance.mjs";

const frame = choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
const complete = frame({ delta: { content: "OK" }, finish_reason: "stop" }) + "data: [DONE]\n\n";

test("a tool request, error or incomplete stream cannot become a successful child answer", () => {
  for (const delta of [{ tool_calls: [{ function: { name: "bash" } }] }, { function_call: { name: "read" } }]) {
    assert.throws(() => requireTextStream(frame({ delta }) + complete), /unexpected child action/);
  }
  assert.throws(() => requireTextStream('data: {"error":{}}\n\n' + complete), /invalid child stream/);
  assert.throws(() => requireTextStream(frame({ delta: { content: "OK" } })), /incomplete/);
  assert.throws(() => requireTextStream(frame({ finish_reason: "length" })), /unexpected child action/);
});

test("delegation rejects an unverified or mismatched price before starting OMP", async () => {
  const id = "acme/model:free";
  const route = { provider: "openrouter", catalogId: id, selector: `openrouter/${id}` };
  for (const entry of [undefined, { id, pricing: { prompt: "1", completion: "0" } },
    { id: "other/model:free", pricing: { prompt: "0", completion: "0" } }]) {
    await assert.rejects(verifyDelegatedRecovery({ ...route, entry }, "fake"), /invalid delegated free route/);
  }
});
