import assert from "node:assert/strict";
import test from "node:test";
import { startLoopbackFixture } from "./loopback.mjs";

test("loopback capture never copies unrecognized Authorization text", async (t) => {
  const fixture = await startLoopbackFixture();
  t.after(() => fixture.close());

  const cases = [
    [undefined, undefined],
    ["bEaReR fixture-key", "Bearer:len18"],
    ["fixture-key", "<redacted>:len11"],
    ["fixture-key unexpected", "<redacted>:len22"],
    ["Bearer fixture key", "<redacted>:len18"],
  ];
  for (const [authorization, expected] of cases) {
    const headers = { "content-type": "application/json", "user-agent": "fixture-client/1" };
    if (authorization !== undefined) headers.authorization = authorization;
    const response = await fetch(`${fixture.url}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "a" }),
    });
    await response.text();
    assert.equal(response.status, 200);
    assert.equal(fixture.captures.at(-1).authorization, expected);
    assert.equal(fixture.captures.at(-1).userAgent, "fixture-client/1");
  }
});
