#!/usr/bin/env node
// Refresh this repository's OMP marketplace from main and reinstall each of
// its plugins. Each plugin is upgraded on its own, so one that is not
// installed on this machine does not stop the others.
import { spawnSync } from "node:child_process";

const MARKETPLACE = "omp-model-pool";
const PLUGINS = ["model-pool", "skill-hints", "search-guard", "rules"];

function omp(args) {
  const result = spawnSync("omp", args, { stdio: "inherit", shell: process.platform === "win32" });
  return result.status === 0;
}

if (!omp(["plugin", "marketplace", "update", MARKETPLACE])) {
  console.error(`live:update: could not refresh the ${MARKETPLACE} marketplace; is it added? See README.md.`);
  process.exit(1);
}
const failed = PLUGINS.filter(plugin => !omp(["plugin", "upgrade", `${plugin}@${MARKETPLACE}`]));
if (failed.length === PLUGINS.length) {
  console.error("live:update: no plugin was upgraded.");
  process.exit(1);
}
if (failed.length) console.error(`live:update: skipped ${failed.join(", ")} (not installed, or the upgrade failed).`);
console.log("live:update: done. Restart OMP to load the new code.");
