import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createIsolatedEnv } from "../live/isolated-env.mjs";
import { resolveOmpBin } from "../live/omp-runner.mjs";
import { FIXTURE_PROVIDER, startLoopbackFixture, writeModelsYaml } from "./loopback.mjs";

const TURN_PROMPT = "Reply with exactly: OK";

const fixture = await startLoopbackFixture();
const root = createIsolatedEnv({
  repoRoot: fileURLToPath(new URL("../../packages/model-pool", import.meta.url)),
  label: "direct-pool", poolConfig: { pools: { duo: [`${FIXTURE_PROVIDER}/b:high`, `${FIXTURE_PROVIDER}/a`] } },
  providerEnv: { HTTP_PROXY: fixture.url, HTTPS_PROXY: fixture.url, NO_PROXY: "127.0.0.1" },
});
try {
  writeModelsYaml(root.agentDir, fixture.port);
  const child = spawn(resolveOmpBin(), ["--mode", "rpc", ...root.ompArgs, "--model", `${FIXTURE_PROVIDER}/pin`], {
    cwd: root.workDir, env: root.env, windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(child, "close");
  const timeout = setTimeout(() => child.kill(), 60000);
  const send = frame => child.stdin.write(JSON.stringify(frame) + "\n");
  let editDone = false;
  let finished = false;
  const finishEdit = () => {
    if (editDone) return;
    editDone = true;
    send({ id: "turn5", type: "prompt", message: TURN_PROMPT });
  };
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.type === "ready") {
        send({ id: "pick", type: "set_model", provider: "pool", modelId: "duo", thinkingLevel: "low" });
        continue;
      }
      if (frame.type === "response" && frame.id === "pick") {
        assert.equal(frame.success, true, frame.error);
        send({ id: "turn1", type: "prompt", message: TURN_PROMPT });
        continue;
      }
      // `/model-pool` is an extension command: OMP reports completion either as
      // an admitted local prompt (agentInvoked:false) or as one prompt_result.
      if (frame.type === "response" && frame.id === "edit1") {
        assert.equal(frame.success, true, frame.error);
        if (frame.data?.agentInvoked === false) finishEdit();
        continue;
      }
      if (frame.type === "prompt_result" && frame.id === "edit1") {
        assert.equal(frame.status, "completed", `pool edit failed: ${JSON.stringify(frame.error)}`);
        finishEdit();
        continue;
      }
      if (frame.type !== "prompt_result" || !frame.id?.startsWith("turn")) continue;
      const turn = Number(frame.id.slice(4));
      if (turn === 3) {
        // The pinned member is down: while the adapter's own retry budget is
        // exhausted on it, this turn may fail or (if OMP retries above the
        // provider) succeed on another member. Either way the pin must be gone.
        fixture.resetFailures();
        send({ id: "turn4", type: "prompt", message: TURN_PROMPT });
        continue;
      }
      assert.equal(frame.status, "completed", JSON.stringify(frame.error));
      if (turn === 2) {
        // The next request has not started yet, so arming only affects turn 3.
        fixture.failModel("b");
        send({ id: "turn3", type: "prompt", message: TURN_PROMPT });
        continue;
      }
      if (turn === 4) {
        // An edit that keeps the pinned member (a different slot is added) must
        // not move a live session off that member.
        send({ id: "edit1", type: "prompt", message: "/model-pool add duo pool-fixture/pin" });
        continue;
      }
      if (turn === 5) {
        finished = true;
        break;
      }
      if (turn === 1) send({ id: "turn2", type: "prompt", message: TURN_PROMPT });
    }
    assert.equal(finished, true, "the edit-and-continue scenario did not finish");
    const chat = fixture.captures.filter(c => c.tools?.length > 0);
    const firstError = chat.findIndex(c => c.outcome === "error");
    const lastError = chat.map(c => c.outcome).lastIndexOf("error");
    assert.ok(firstError >= 2, `expected the forced failures to start after two good turns, got ${JSON.stringify(chat.map(c => [c.model, c.outcome]))}`);
    assert.deepEqual(chat.slice(0, 2).map(c => [c.model, c.outcome, c.reasoningEffort]), [
      ["b", "ok", "high"],
      ["b", "ok", "high"],
    ]);
    assert.ok(
      chat.slice(0, firstError).every(c => c.model === "b" && c.outcome === "ok"),
      "only the pinned member was used before the forced failure",
    );
    assert.ok(
      chat.slice(firstError, lastError + 1).every(c => c.model === "b" && c.outcome === "error"),
      "the pinned member exhausted its own retries before the pin moved",
    );
    const after = chat.slice(lastError + 1);
    assert.ok(after.length >= 2, `expected the session to keep running after the failure, got ${JSON.stringify(after.map(c => [c.model, c.outcome]))}`);
    assert.ok(
      after.every(c => c.model === "a" && c.outcome === "ok"),
      `a failed pin must rotate to the other member and an unrelated edit must keep the new pin; got ${JSON.stringify(after.map(c => [c.model, c.outcome]))}`,
    );
    console.log("Direct pool requests, failure rotation, and edit-stable pins:", JSON.stringify(chat.map(c => [c.model, c.outcome])));
  } finally {
    clearTimeout(timeout);
    child.kill();
    await exit;
  }
} finally {
  await root.cleanup();
  await fixture.close();
}
