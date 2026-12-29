import assert from "node:assert/strict";
import { test } from "node:test";
import { proveCommit } from "../../scripts/release/proof.mjs";

const COMMIT = "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3";
const OTHER = "1111111111111111111111111111111111111111";
const REPO = "octo/repo";
const NAMES = [
  "build-test (ubuntu-latest)", "build-test (windows-latest)",
  "Live provider acceptance", "Langfuse acceptance",
];
const run = (overrides = {}) => ({
  id: 1, path: ".github/workflows/ci.yml", event: "push", head_sha: COMMIT, head_branch: "main",
  status: "completed", conclusion: "success", run_attempt: 1, created_at: "2026-01-01T00:00:00Z",
  head_repository: { full_name: REPO }, repository: { full_name: REPO }, ...overrides,
});
const job = (name, overrides = {}) => ({
  name, status: "completed", conclusion: "success", head_sha: COMMIT, run_id: 1, run_attempt: 1, ...overrides,
});
const okJobs = (r = run()) => NAMES.map((name) => job(name, { run_id: r.id, run_attempt: r.run_attempt }));
function prove({ runs, runPages, jobs, jobPages, calls = [] } = {}) {
  return proveCommit({
    commit: COMMIT, repository: REPO,
    readPages: (path) => {
      calls.push(path);
      return path.includes("ci.yml/runs") ? (runPages ?? [{ workflow_runs: runs ?? [run()] }]) : (jobPages ?? [{ jobs: jobs ?? okJobs() }]);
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

test("the latest credible run wins; stale greens rescue neither failure nor in-progress", () => {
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

test("required jobs must appear exactly once, succeed, and belong to the selected run/attempt/SHA", () => {
  const transforms = [
    (jobs) => jobs.filter((j) => j.name !== "Langfuse acceptance"),
    (jobs) => jobs.map((j) => j.name.startsWith("Live") ? job("Live provider smoke") : j),
    (jobs) => [...jobs, job("build-test (windows-latest)")],
    (jobs) => jobs.map((j) => j.name.startsWith("Live") ? job(j.name, { conclusion: "skipped" }) : j),
    (jobs) => jobs.map((j) => j.name.includes("windows") ? job(j.name, { conclusion: "failure" }) : j),
    (jobs) => jobs.map((j) => j.name.includes("ubuntu") ? job(j.name, { status: "in_progress", conclusion: null }) : j),
  ];
  for (const transform of transforms) assert.throws(() => prove({ jobs: transform(okJobs()) }), /exactly once|not successful/);
  for (const over of [{ head_sha: OTHER }, { run_id: 99 }, { run_attempt: 2 }]) {
    assert.throws(() => prove({ jobs: okJobs().map((j) => job(j.name, over)) }), /does not belong/);
  }
});

test("multiple pages are flattened and only the latest attempt's jobs are read", () => {
  const calls = [];
  const promoted = run({ id: 9, run_attempt: 2, event: "workflow_dispatch", display_title: "CI (full acceptance)" });
  const result = prove({
    calls,
    runPages: [{ workflow_runs: [run({ head_sha: OTHER })] }, { workflow_runs: [promoted] }],
    jobPages: [{ jobs: [job("filler", { run_id: 9, run_attempt: 2 })] }, { jobs: okJobs(promoted) }],
  });
  assert.equal(result.runId, 9);
  assert.equal(result.runAttempt, 2);
  assert.ok(calls.some((c) => c.includes("/actions/runs/9/attempts/2/jobs")));
});

test("a partial rerun attempt proves nothing", () => {
  const promoted = run({ id: 5, run_attempt: 2 });
  const jobs = okJobs(promoted).filter((j) => !j.name.includes("windows"));
  assert.throws(() => prove({ runs: [promoted], jobs }), /exactly once/);
});

test("invalid commit or repository fails before any read", () => {
  let read = false;
  const readPages = () => { read = true; return []; };
  assert.throws(() => proveCommit({ commit: "abc", repository: REPO, readPages }), /full SHA/);
  assert.throws(() => proveCommit({ commit: COMMIT, repository: "noslash", readPages }), /owner\/repo/);
  assert.equal(read, false);
});
