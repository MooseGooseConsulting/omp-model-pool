#!/usr/bin/env node
// Exact-commit CI proof for a release candidate: the latest credible
// ci.yml run on the exact SHA on main (push, schedule or
// workflow_dispatch in this repo) must be completed successfully, and
// its latest attempt must include every required job and critical step.
// GitHub carries successful jobs into a failed-job rerun. Never fill
// missing evidence from an earlier attempt ourselves. Read-only.
// Usage: node scripts/release/proof.mjs --commit <sha> --repo <owner/repo>
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Key step(s) that must run successfully in the newest execution, so
// skipped work inside an otherwise green job proves nothing. The build
// step name differs per OS in ci.yml (coverage variant on ubuntu).
const REQUIRED_STEPS = {
  "build-test (ubuntu-latest)": ["Build and unit tests with coverage", "E2E against real OMP (loopback fixture)"],
  "build-test (windows-latest)": ["Build and unit tests", "E2E against real OMP (loopback fixture)"],
  "Live provider acceptance": ["Verify the free-only key and run live OpenRouter inference"],
  "Langfuse acceptance": ["Read back OMP spans and scores in a disposable Langfuse project"],
  "Native judge quality": ["Evaluate skill decisions"],
};
const REQUIRED_JOBS = Object.keys(REQUIRED_STEPS);
const isTrustedRun = (run, sha, repo) =>
  run?.path === ".github/workflows/ci.yml" &&
  ["push", "schedule", "workflow_dispatch"].includes(run.event) &&
  (run.event !== "workflow_dispatch" || run.display_title === "CI (full acceptance)") &&
  run.head_sha?.toLowerCase() === sha && run.head_branch === "main" &&
  run.head_repository?.full_name?.toLowerCase() === repo &&
  (run.repository == null || run.repository?.full_name?.toLowerCase() === repo) &&
  Number.isFinite(Date.parse(run.created_at));
function ghReadPages(path) {
  const pages = JSON.parse(execFileSync("gh", ["api", path, "--paginate", "--slurp"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  if (!Array.isArray(pages)) throw new Error(`gh api ${path}: expected an array of pages`);
  return pages;
}

export function proveCommit({ commit, repository, readPages = ghReadPages } = {}) {
  if (!/^[0-9a-f]{40}$/i.test(commit ?? "")) throw new Error("commit must be a full SHA");
  if (!/^[^/\s]+\/[^/\s]+$/.test(repository ?? "")) throw new Error("repository must be owner/repo");
  const sha = commit.toLowerCase(), repo = repository.toLowerCase();
  const collect = (path, key) => {
    const pages = readPages(path);
    if (!Array.isArray(pages)) throw new Error(`${path}: expected an array of pages`);
    return pages.flatMap((page) => {
      if (!Array.isArray(page?.[key])) throw new Error(`${path}: page has no '${key}' array`);
      return page[key];
    });
  };
  const candidates = collect(`repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${sha}`, "workflow_runs")
    .filter((run) => isTrustedRun(run, sha, repo));
  if (candidates.length === 0) throw new Error(`no trusted CI run on main at ${sha} in ${repository}`);
  candidates.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || (b.run_attempt || 0) - (a.run_attempt || 0) || (b.id || 0) - (a.id || 0));
  const run = candidates[0];
  if (!Number.isInteger(run.id) || run.id <= 0 || !Number.isInteger(run.run_attempt) || run.run_attempt < 1) throw new Error("latest CI run is malformed (id/run_attempt)");
  if (run.status !== "completed") throw new Error(`latest CI run ${run.id} is ${run.status ?? "unknown"}, not completed`);
  if (run.conclusion !== "success") throw new Error(`latest CI run ${run.id} concluded ${run.conclusion ?? "unknown"}, not success`);
  const jobs = collect(`repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs");
  for (const name of REQUIRED_JOBS) {
    const matches = jobs.filter(job => job?.name === name);
    if (matches.length !== 1) throw new Error(`job '${name}' must appear exactly once in run ${run.id} attempt ${run.run_attempt}`);
    const [job] = matches;
    if (job.head_sha?.toLowerCase() !== sha || job.run_id !== run.id || job.run_attempt !== run.run_attempt)
      throw new Error(`job '${name}' does not belong to run ${run.id} attempt ${run.run_attempt} at ${sha}`);
    if (job.status !== "completed" || job.conclusion !== "success")
      throw new Error(`job '${name}' is ${job.status ?? "unknown"}/${job.conclusion ?? "unknown"}, not successful`);
    if (!Array.isArray(job.steps)) throw new Error(`job '${name}' in run ${run.id} attempt ${job.run_attempt} has no step evidence`);
    for (const stepName of REQUIRED_STEPS[name]) {
      const matches = job.steps.filter((s) => s?.name === stepName);
      if (matches.length !== 1) throw new Error(`step '${stepName}' of job '${name}' must appear exactly once in run ${run.id} attempt ${job.run_attempt}`);
      const [s] = matches;
      if (s.status !== "completed" || s.conclusion !== "success")
        throw new Error(`step '${stepName}' of job '${name}' is ${s.status ?? "unknown"}/${s.conclusion ?? "unknown"}, not successful`);
    }
  }
  return { commit: sha, repository, runId: run.id, runAttempt: run.run_attempt, runEvent: run.event, jobs: [...REQUIRED_JOBS] };
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const argv = process.argv.slice(2), value = (flag) => argv[argv.indexOf(flag) + 1];
    console.log(JSON.stringify(proveCommit({ commit: value("--commit"), repository: value("--repo") })));
  } catch (err) { console.error(err.message); process.exitCode = 1; }
}
