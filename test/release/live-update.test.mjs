import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("live:update respects fleet enrollment and otherwise attempts standalone installation", t => {
  const home = mkdtempSync(join(tmpdir(), "omp-update-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../../scripts/live-update.mjs", import.meta.url));
  // No real omp can be launched, even on a developer workstation.
  const run = () => spawnSync(process.execPath, [script], {
    cwd: home, encoding: "utf8",
    env: { HOME: home, USERPROFILE: home, PATH: home, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec },
  });
  const standalone = run();
  assert.equal(standalone.status, 1);
  assert.match(standalone.stderr, /could not refresh/);
  mkdirSync(join(home, ".agentic-configuration"));
  writeFileSync(join(home, ".agentic-configuration", "enrolled"), "");
  const enrolled = run();
  assert.equal(enrolled.status, 0);
  assert.match(enrolled.stdout, /managed by agentic-configuration\. Run agentcfg pull\b/);
});
