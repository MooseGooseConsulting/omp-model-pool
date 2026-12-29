import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createIsolatedEnv } from "../live/isolated-env.mjs";
import { resolveOmpBin } from "../live/omp-runner.mjs";
import { FIXTURE_PROVIDER, startLoopbackFixture, writeModelsYaml } from "./loopback.mjs";

const TURN_PROMPT = "Reply with exactly: OK";
const INITIAL_POOL = [`${FIXTURE_PROVIDER}/b:high`, `${FIXTURE_PROVIDER}/a`];
const ADDED_MEMBER = `${FIXTURE_PROVIDER}/pin`;
const EXPECTED_POOL_AFTER_ADD = [...INITIAL_POOL, ADDED_MEMBER];

const fixture = await startLoopbackFixture();
const root = createIsolatedEnv({
  repoRoot: fileURLToPath(new URL("../../packages/model-pool", import.meta.url)),
  label: "direct-pool",
  // File-backed, like a person's profile: inline-env pools are runtime-only
  // and not writable, so the `/model-pool add` below must persist to
  // model-pool.json for its effect to be proved from disk.
  poolConfig: undefined,
  providerEnv: { HTTP_PROXY: fixture.url, HTTPS_PROXY: fixture.url, NO_PROXY: "127.0.0.1" },
});
try {
  writeModelsYaml(root.agentDir, fixture.port);
  writeFileSync(
    path.join(root.agentDir, "model-pool.json"),
    `${JSON.stringify({ pools: { duo: INITIAL_POOL } }, null, 2)}\n`,
    "utf8",
  );
  const child = spawn(resolveOmpBin(), ["--mode", "rpc", ...root.ompArgs, "--model", `${FIXTURE_PROVIDER}/pin`], {
    cwd: root.workDir, env: root.env, windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(child, "close");
  const timeout = setTimeout(() => child.kill(), 60000);
  const send = frame => child.stdin.write(JSON.stringify(frame) + "\n");
  let editDone = false;
  let finished = false;
  const turnCaptures = new Map();
  let turnStart = fixture.captures.length;
  const recordTurn = (turn) => {
    turnCaptures.set(turn, fixture.captures.slice(turnStart).filter(c => c.tools?.length > 0));
    turnStart = fixture.captures.length;
  };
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
      // Neither frame proves the member was saved; the persisted-file check
      // after turn 5 is the authority for that, before the stable-pin claim.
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
      recordTurn(turn);
      if (turn === 3) {
        // b is armed to fail for this turn. It may end in error, or the pool
        // may recover onto a within the same turn; turn 3's captures record
        // whichever actually happened, without pinning how many b attempts
        // preceded any move. Failures are then cleared so turn 4 isolates
        // the post-failure pin: b would succeed there if it were still pinned.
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
        send({ id: "edit1", type: "prompt", message: `/model-pool add duo ${ADDED_MEMBER}` });
        continue;
      }
      if (turn === 5) {
        finished = true;
        break;
      }
      if (turn === 1) send({ id: "turn2", type: "prompt", message: TURN_PROMPT });
    }
    assert.equal(finished, true, "the edit-and-continue scenario did not finish");
    // The edit is proved from the file a person would reopen, before any
    // claim that turn 5 kept its pin: an acknowledged no-op edit fails here
    // even if turn 5 still lands on a.
    const savedPool = JSON.parse(readFileSync(path.join(root.agentDir, "model-pool.json"), "utf8"));
    assert.deepEqual(
      savedPool.pools?.duo,
      EXPECTED_POOL_AFTER_ADD,
      `the /model-pool add edit must persist ${ADDED_MEMBER} to model-pool.json; got ${JSON.stringify(savedPool.pools?.duo)}`,
    );
    const shape = (turn, withEffort = false) =>
      (turnCaptures.get(turn) ?? []).map(c => (withEffort ? [c.model, c.outcome, c.reasoningEffort] : [c.model, c.outcome]));
    const shown = () => JSON.stringify([1, 2, 3, 4, 5].map(t => shape(t, true)));
    assert.deepEqual(shape(1, true), [["b", "ok", "high"]], `turn 1 must be exactly one b:high success; got ${shown()}`);
    assert.deepEqual(shape(2, true), [["b", "ok", "high"]], `turn 2 must be exactly one b:high success; got ${shown()}`);
    const turn3 = turnCaptures.get(3) ?? [];
    const firstOk3 = turn3.findIndex(c => c.outcome === "ok");
    const failed3 = firstOk3 === -1 ? turn3 : turn3.slice(0, firstOk3);
    const recovered3 = firstOk3 === -1 ? [] : turn3.slice(firstOk3);
    assert.ok(
      failed3.length >= 1 && failed3.every(c => c.model === "b" && c.outcome === "error"),
      `turn 3 must start with b failures and no other member interleaved; got ${shown()}`,
    );
    assert.ok(
      recovered3.length <= 1 && recovered3.every(c => c.model === "a" && c.outcome === "ok"),
      `turn 3 could only recover on a, at most once; got ${shown()}`,
    );
    assert.deepEqual(shape(4), [["a", "ok"]], `turn 4 must be exactly one a success after the b failure; got ${shown()}`);
    assert.deepEqual(shape(5), [["a", "ok"]], `turn 5 must be exactly one a success after the persisted add; got ${shown()}`);
    console.log("Direct pool per-turn requests, failure rotation, persisted add, and edit-stable pin:", shown(), "saved duo:", JSON.stringify(savedPool.pools?.duo));
  } finally {
    clearTimeout(timeout);
    child.kill();
    await exit;
  }
} finally {
  await root.cleanup();
  await fixture.close();
}
