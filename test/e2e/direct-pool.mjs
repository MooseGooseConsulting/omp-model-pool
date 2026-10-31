import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createIsolatedEnv } from "../live/isolated-env.mjs";
import { resolveOmpBin } from "../live/omp-runner.mjs";
import { FIXTURE_PROVIDER, startLoopbackFixture, writeModelsYaml } from "./loopback.mjs";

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
  const timeout = setTimeout(() => child.kill(), 45000);
  const send = frame => child.stdin.write(JSON.stringify(frame) + "\n");
  let completed = 0;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.type === "ready") {
        send({ id: "pick", type: "set_model", provider: "pool", modelId: "duo", thinkingLevel: "low" });
      } else if (frame.type === "response" && frame.id === "pick") {
        assert.equal(frame.success, true, frame.error);
        send({ id: "turn1", type: "prompt", message: "Reply with exactly: OK" });
      } else if (frame.type === "prompt_result" && frame.id === `turn${completed + 1}`) {
        assert.equal(frame.status, "completed", JSON.stringify(frame.error));
        if (++completed === 2) break;
        send({ id: "turn2", type: "prompt", message: "Again reply with exactly: OK" });
      }
    }
    assert.equal(completed, 2, "two replies through the selected virtual provider");
    const turns = fixture.captures.filter(c => c.tools?.length > 0).map(c => [c.model, c.reasoningEffort]);
    assert.deepEqual(turns, [["b", "high"], ["b", "high"]]);
    console.log("Direct pool requests in one session:", JSON.stringify(turns));
  } finally {
    clearTimeout(timeout);
    child.kill();
    await exit;
  }
} finally {
  await root.cleanup();
  await fixture.close();
}
