import assert from "node:assert/strict";
import { test } from "node:test";
import { proveCommit } from "../../scripts/release/proof.mjs";

const COMMIT = "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3";
const OTHER = "1111111111111111111111111111111111111111";
const REPO = "octo/repo";
// Independent oracle for the required jobs/key steps in ci.yml.
const STEPS = {
  "build-test (ubuntu-latest)": ["Build and unit tests with coverage", "E2E against real OMP (loopback fixture)"],
  "build-test (windows-latest)": ["Build and unit tests", "E2E against real OMP (loopback fixture)"],
  "Live provider acceptance": ["Verify the free-only key and run live OpenRouter inference"],
  "Langfuse acceptance": ["Read back OMP spans and scores in a disposable Langfuse project"],
  "Native judge quality": ["Evaluate skill decisions"],
};
const NAMES = Object.keys(STEPS);
const run = (overrides = {}) => ({
  id: 1, path: ".github/workflows/ci.yml", event: "push", head_sha: COMMIT, head_branch: "main",
  status: "completed", conclusion: "success", run_attempt: 1, created_at: "2026-01-01T00:00:00Z",
  head_repository: { full_name: REPO }, repository: { full_name: REPO }, ...overrides,
});
const job = (name, overrides = {}) => ({
  name, status: "completed", conclusion: "success", head_sha: COMMIT, run_id: 1, run_attempt: 1,
  steps: (STEPS[name] ?? []).map((n) => ({ name: n, status: "completed", conclusion: "success" })), ...overrides,
});
const okJobs = (r = run()) => NAMES.map((name) => job(name, { run_id: r.id, run_attempt: r.run_attempt }));
function prove({ runs, runPages, jobs, jobsByAttempt, jobPagesByAttempt, calls = [] } = {}) {
  return proveCommit({
    commit: COMMIT, repository: REPO,
    readPages: (path) => {
      calls.push(path);
      if (path.includes("ci.yml/runs")) return runPages ?? [{ workflow_runs: runs ?? [run()] }];
      const attempt = Number(path.match(/attempts\/(\d+)\/jobs/)?.[1]);
      if (jobPagesByAttempt) return jobPagesByAttempt[attempt] ?? [{ jobs: [] }];
      if (jobsByAttempt) return [{ jobs: jobsByAttempt[attempt] ?? [] }];
      return [{ jobs: jobs ?? okJobs() }];
    },
  });
}

test("a successful main push run with every required job proves the exact commit", () => {
  const calls = [];
  assert.deepEqual(prove({ calls }), { commit: COMMIT, repository: REPO, runId: 1, runAttempt: 1, runEvent: "push", jobs: NAMES });
  assert.ok(calls[0].includes(`/actions/workflows/ci.yml/runs?head_sha=${COMMIT}`));
  assert.ok(calls[1].includes("/actions/runs/1/attempts/1/jobs"));
});

test("schedule and opted-in main workflow_dispatch runs are trusted", () => {
  for (const event of ["schedule", "workflow_dispatch"]) {
    assert.equal(prove({ runs: [run({ event, display_title: "CI (full acceptance)" })] }).runEvent, event);
  }
});

test("an offline diagnostic can neither supply nor shadow full proof", () => {
  const offline = run({ id: 2, event: "workflow_dispatch", display_title: "CI (offline)", created_at: "2026-01-02T00:00:00Z" });
  assert.throws(() => prove({ runs: [offline] }), /no trusted CI run/);
  assert.equal(prove({ runs: [offline, run()] }).runId, 1);
  assert.throws(() => prove({ runs: [run(), { ...offline, display_title: "CI (full acceptance)", conclusion: "failure" }] }),
    /concluded failure/);
});

test("the latest credible run wins; stale greens from previous run ids rescue neither failure nor in-progress", () => {
  const newer = run({ id: 2, created_at: "2026-01-02T00:00:00Z" });
  assert.equal(prove({ runs: [run({ conclusion: "failure" }), newer], jobs: okJobs(newer) }).runId, 2);
  assert.throws(() => prove({ runs: [run(), run({ id: 3, conclusion: "failure", created_at: "2026-01-02T00:00:00Z" })] }), /concluded failure/);
  assert.throws(() => prove({ runs: [run(), run({ id: 4, status: "in_progress", conclusion: null, created_at: "2026-01-02T00:00:00Z" })] }), /not completed/);
  assert.throws(() => prove({ runs: [run(), run({ id: 5, run_attempt: undefined, created_at: "2026-01-02T00:00:00Z" })] }), /malformed/);
});

test("untrusted runs prove nothing: wrong SHA/branch/event/path, fork, missing head repo", () => {
  const cases = [
    { head_sha: OTHER }, { head_branch: "feature" }, { event: "workflow_dispatch", head_branch: "feature" },
    { event: "pull_request" }, { path: ".github/workflows/other.yml" }, { head_repository: null },
    { head_repository: { full_name: "someone/fork" } }, { repository: { full_name: "someone/fork" } },
  ];
  for (const over of cases) assert.throws(() => prove({ runs: [run(over)] }), /no trusted CI run/);
  assert.throws(() => prove({ runs: [] }), /no trusted CI run/);
});

test("required jobs must succeed and belong to the selected run/attempt/SHA; duplicate evidence fails closed", () => {
  const transforms = [
    (jobs) => jobs.filter((j) => j.name !== "Langfuse acceptance"),
    (jobs) => jobs.map((j) => j.name.startsWith("Live") ? job("Live provider smoke") : j),
    (jobs) => [...jobs, job("build-test (windows-latest)")],
    (jobs) => jobs.map((j) => j.name.startsWith("Live") ? job(j.name, { conclusion: "skipped" }) : j),
    (jobs) => jobs.map((j) => j.name.includes("windows") ? job(j.name, { conclusion: "failure" }) : j),
    (jobs) => jobs.map((j) => j.name.includes("ubuntu") ? job(j.name, { status: "in_progress", conclusion: null }) : j),
  ];
  for (const transform of transforms) assert.throws(() => prove({ jobs: transform(okJobs()) }), /duplicate|no evidence|not successful/);
  for (const over of [{ head_sha: OTHER }, { run_id: 99 }, { run_attempt: 2 }]) {
    assert.throws(() => prove({ jobs: okJobs().map((j) => job(j.name, over)) }), /does not belong/);
  }
  // In a rerun attempt, evidence claiming any other attempt/run/SHA fails closed.
  const rerun = run({ id: 5, run_attempt: 2 }), first = okJobs(run({ id: 5, run_attempt: 1 }));
  for (const over of [{ run_attempt: 1 }, { run_attempt: 3 }, { run_id: 1 }, { head_sha: OTHER }]) {
    assert.throws(() => prove({ runs: [rerun], jobsByAttempt: { 1: first, 2: [job("Live provider acceptance", { run_id: 5, run_attempt: 2, ...over })] } }), /does not belong/);
  }
});

test("key steps must appear exactly once and succeed; skipped work inside a green job proves nothing", () => {
  for (const name of NAMES) for (const stepName of STEPS[name]) {
    assert.throws(() => prove({ jobs: okJobs().map((j) => j.name === name ? job(name, { steps: j.steps.filter((s) => s.name !== stepName) }) : j) }), /exactly once/);
    assert.throws(() => prove({ jobs: okJobs().map((j) => j.name === name ? job(name, { steps: j.steps.map((s) => s.name === stepName ? { ...s, conclusion: "skipped" } : s) }) : j) }), /not successful/);
  }
  const ubuntu = "build-test (ubuntu-latest)";
  assert.throws(() => prove({ jobs: okJobs().map((j) => j.name === ubuntu ? job(j.name, { steps: [...j.steps, j.steps[0]] }) : j) }), /exactly once/);
  assert.throws(() => prove({ jobs: okJobs().map((j) => j.name === ubuntu ? job(j.name, { steps: undefined }) : j) }), /no step evidence/);
  assert.throws(() => prove({ jobs: okJobs().map((j) => j.name === ubuntu ? job(j.name, { steps: j.steps.map((s) => s.name === "Build and unit tests with coverage" ? { ...s, name: "Build and unit tests" } : s) }) : j) }), /exactly once/);
});

test("multiple pages are flattened", () => {
  const promoted = run({ id: 9 });
  const all = okJobs(promoted);
  const result = prove({
    runPages: [{ workflow_runs: [run({ head_sha: OTHER })] }, { workflow_runs: [promoted] }],
    jobPagesByAttempt: { 1: [{ jobs: all.slice(0, 2) }, { jobs: all.slice(2) }] },
  });
  assert.equal(result.runId, 9);
});

test("rerun-failed-jobs: earlier same-run successes carry over and the newest rerun wins", () => {
  const rerun = run({ id: 5, run_attempt: 2 });
  const first = okJobs(run({ id: 5, run_attempt: 1 }))
    .map((j) => j.name.startsWith("Live") ? job(j.name, { run_id: 5, run_attempt: 1, conclusion: "failure" }) : j);
  const calls = [];
  const result = prove({ calls, runs: [rerun], jobsByAttempt: { 1: first, 2: [job("Live provider acceptance", { run_id: 5, run_attempt: 2 })] } });
  assert.equal(result.runId, 5);
  assert.equal(result.runAttempt, 2);
  assert.ok(calls.some((c) => c.includes("/actions/runs/5/attempts/1/jobs")));
  assert.ok(calls.some((c) => c.includes("/actions/runs/5/attempts/2/jobs")));
});

test("newest execution wins: stale success rescues no failed/skipped rerun, missing key step, or evidence-free latest attempt", () => {
  const rerun = run({ id: 5, run_attempt: 2 }), first = okJobs(run({ id: 5, run_attempt: 1 }));
  const live2 = (over = {}) => job("Live provider acceptance", { run_id: 5, run_attempt: 2, ...over });
  assert.throws(() => prove({ runs: [rerun], jobsByAttempt: { 1: first, 2: [live2({ conclusion: "failure" })] } }), /not successful/);
  assert.throws(() => prove({ runs: [rerun], jobsByAttempt: { 1: first, 2: [live2({ conclusion: "skipped" })] } }), /not successful/);
  assert.throws(() => prove({ runs: [rerun], jobsByAttempt: { 1: first, 2: [live2({ steps: [] })] } }), /exactly once/);
  assert.throws(() => prove({ runs: [rerun], jobsByAttempt: { 1: first, 2: [live2({ steps: [{ name: "Verify the free-only key and run live OpenRouter inference", status: "completed", conclusion: "skipped" }] })] } }), /not successful/);
  assert.throws(() => prove({ runs: [rerun], jobsByAttempt: { 1: first, 2: [job("filler", { run_id: 5, run_attempt: 2 })] } }), /no required job evidence/);
});

test("a partial rerun proves nothing when a required job never succeeds in any attempt of the run", () => {
  const rerun = run({ id: 5, run_attempt: 2 });
  const first = okJobs(run({ id: 5, run_attempt: 1 })).filter((j) => !j.name.includes("windows"));
  assert.throws(() => prove({ runs: [rerun], jobsByAttempt: { 1: first, 2: [job("Live provider acceptance", { run_id: 5, run_attempt: 2 })] } }), /no evidence/);
});

test("invalid commit or repository fails before any read", () => {
  let read = false;
  const readPages = () => { read = true; return []; };
  assert.throws(() => proveCommit({ commit: "abc", repository: REPO, readPages }), /full SHA/);
  assert.throws(() => proveCommit({ commit: COMMIT, repository: "noslash", readPages }), /owner\/repo/);
  assert.equal(read, false);
});
