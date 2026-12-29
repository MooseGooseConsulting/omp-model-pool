// The live suite's cursor oracle, exercised offline.
//
// The reviewed failure mode: OMP accepts a startup pick (it records a
// `model_change` entry) and then dies before inference, so the transcript has
// no assistant turn at all. Judging "accepted" from transcripts that carry an
// assistant message would call that "nothing consumed" while the durable cursor
// had correctly advanced. These cases pin the real parser plus the decision, so
// the live run cannot regress back to that reading.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { acceptedEvidence, cursorExpectation } from "./free-routes.mjs";
import { readTranscript } from "./omp-runner.mjs";
import { makeChallenge, matchesChallenge } from "./challenge.mjs";

const EXPECTED = "smoke-openrouter/liquid/lfm-3-1.7b:free";

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-oracle-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Write a JSONL transcript from the given entries and return its path. */
function writeTranscript(name, entries) {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    "utf8",
  );
  return file;
}

const header = { type: "session", id: "s", timestamp: new Date().toISOString() };

it("counts completed assistant text separately from unsuccessful attempts", () => {
  const message = { role: "assistant", model: EXPECTED };
  const text = [{ type: "text", text: "OK" }];
  const file = writeTranscript("completion.jsonl", [
    header,
    { type: "message", message: { ...message, stopReason: "error", content: text } },
    { type: "message", message: { ...message, stopReason: "aborted", content: text } },
    { type: "message", message: { ...message, stopReason: "stop", content: [] } },
    { type: "message", message: { ...message, stopReason: "stop", content: text } },
  ]);
  const parsed = readTranscript(file);
  assert.deepEqual(parsed.assistantModels, Array(4).fill(EXPECTED));
  assert.deepEqual(parsed.completedAssistantModels, [EXPECTED]);
});

it("strict live smoke fails when missing credentials prevent inference", () => {
  const script = fileURLToPath(new URL("./run-live.mjs", import.meta.url));
  const env = {
    HOME: dir,
    USERPROFILE: dir,
    TMPDIR: dir,
    TEMP: dir,
    TMP: dir,
    SystemRoot: process.env.SystemRoot,
  };
  // Windows sandbox cleanup can take 45s waiting for native file locks.
  const timeout = process.platform === "win32" ? 55_000 : 10_000;
  const optional = spawnSync(process.execPath, [script], { env, encoding: "utf8", timeout });
  const required = spawnSync(process.execPath, [script], {
    env: { ...env, OMP_LIVE_REQUIRE_INFERENCE: "1" },
    encoding: "utf8",
    timeout,
  });
  assert.equal(optional.status, 0, optional.stderr);
  assert.match(optional.stdout, /\[SKIP\] free route discovery .* no credential/);
  assert.equal(required.status, 1, required.stderr);
  assert.match(required.stdout, /\[FAIL\] required live inference .* completed 0 of 3 required turns/);
});

describe("live cursor oracle", () => {
  it("treats a model change without any assistant turn as an accepted pick", () => {
    // Exactly the reviewed scenario: the change is recorded, then the run dies.
    const file = writeTranscript("crash.jsonl", [
      header,
      { type: "model_change", model: EXPECTED },
      { type: "message", message: { role: "user", content: "Reply with exactly: OK" } },
    ]);
    const parsed = readTranscript(file);
    assert.deepEqual(parsed.modelsApplied, [EXPECTED]);
    assert.deepEqual(parsed.assistantModels, [], "no assistant turn exists");
    assert.equal(
      acceptedEvidence([parsed], EXPECTED),
      true,
      "the decision must consider every fresh transcript, not only those with an assistant turn",
    );

    const decision = cursorExpectation({
      accepted: parsed.modelsApplied.includes(EXPECTED),
      hadEvidence: true,
      previous: 0,
      poolLength: 2,
    });
    assert.equal(decision.status, "check");
    assert.equal(decision.expected, 1, "the committed slot advanced the cursor");
  });

  it("keeps the cursor when a transcript exists but records no model change", () => {
    const file = writeTranscript("no-change.jsonl", [
      header,
      { type: "message", message: { role: "user", content: "Reply with exactly: OK" } },
    ]);
    const parsed = readTranscript(file);
    assert.deepEqual(parsed.modelsApplied, []);

    const decision = cursorExpectation({
      accepted: parsed.modelsApplied.includes(EXPECTED),
      hadEvidence: true,
      previous: 1,
      poolLength: 2,
    });
    assert.equal(decision.status, "check");
    assert.equal(decision.expected, 1, "nothing was consumed");
  });

  it("skips the judgement when the run wrote no transcript at all", () => {
    const decision = cursorExpectation({
      accepted: false,
      hadEvidence: false,
      previous: 1,
      poolLength: 2,
    });
    assert.equal(decision.status, "skip", "unknown evidence is never a pass or a failure");
    assert.equal(decision.expected, 1);
  });

  it("wraps the cursor at the pool length", () => {
    const decision = cursorExpectation({ accepted: true, hadEvidence: true, previous: 1, poolLength: 2 });
    assert.equal(decision.status, "check");
    assert.equal(decision.expected, 0);
  });

});

describe("challenge oracle", () => {
  const assistant = ({ model = EXPECTED, provider, stopReason = "stop", text }) => ({
    type: "message",
    message: {
      role: "assistant",
      ...(provider === undefined ? {} : { provider }),
      model,
      ...(stopReason === undefined ? {} : { stopReason }),
      content: [{ type: "text", text }],
    },
  });
  const user = (content) => ({ type: "message", message: { role: "user", content } });
  const parse = (name, entries) => readTranscript(writeTranscript(name, entries));

  it("makes fresh high-entropy challenges whose resume prompt hides the first token", () => {
    const first = makeChallenge();
    const second = makeChallenge();
    assert.notEqual(first.expected, second.expected, "a fresh token is minted per challenge");
    assert.notEqual(first.resumeExpected, second.resumeExpected);
    assert.ok(first.prompt.includes(first.expected), "the fresh prompt instructs the exact token");
    const suffix = first.resumeExpected.slice(first.expected.length + 1);
    assert.ok(!first.prompt.includes(suffix), "the suffix was not given before the resume");
    assert.ok(first.resumePrompt.includes(suffix), "the resume prompt carries only the new suffix");
    assert.ok(!first.resumePrompt.includes(first.expected), "the resume prompt must not leak the first token");
  });

  it("accepts a fresh turn only on the last assistant's exact trimmed text", () => {
    const challenge = makeChallenge();
    const parsed = parse("challenge-valid.jsonl", [
      header,
      user(challenge.prompt),
      assistant({ text: `  ${challenge.expected}\n` }),
    ]);
    assert.equal(matchesChallenge(parsed, EXPECTED, challenge.expected), true);
    assert.equal(matchesChallenge(parsed, EXPECTED, challenge.resumeExpected), false);
  });

  it("requires the resumed turn to combine the recalled token with the new suffix", () => {
    const challenge = makeChallenge();
    const dialogue = (lastText) => [
      header,
      user(challenge.prompt),
      assistant({ text: challenge.expected }),
      user(challenge.resumePrompt),
      assistant({ text: lastText }),
    ];
    const resumed = parse("challenge-resumed.jsonl", dialogue(challenge.resumeExpected));
    assert.equal(matchesChallenge(resumed, EXPECTED, challenge.resumeExpected), true);
    assert.equal(
      matchesChallenge(resumed, EXPECTED, challenge.expected),
      false,
      "echoing the first token alone is stale once the resume turn lands",
    );
    const echoedFirst = parse("challenge-stale.jsonl", dialogue(challenge.expected));
    assert.equal(matchesChallenge(echoedFirst, EXPECTED, challenge.resumeExpected), false);
  });

  it("rejects a refusal even though completed assistant text exists", () => {
    const challenge = makeChallenge();
    const parsed = parse("challenge-refusal.jsonl", [
      header,
      user(challenge.prompt),
      assistant({ text: "I cannot reply with that token." }),
    ]);
    // The old non-empty-text reading would pass this turn; the challenge must not.
    assert.deepEqual(parsed.completedAssistantModels, [EXPECTED]);
    assert.equal(matchesChallenge(parsed, EXPECTED, challenge.expected), false);
    assert.equal(matchesChallenge(parsed, EXPECTED, "OK"), false);
  });

  it("rejects the exact text when the last turn ran on the wrong model", () => {
    const challenge = makeChallenge();
    const wrongRoute = parse("challenge-wrong-model.jsonl", [
      header,
      assistant({ provider: "other", model: "some-model", text: challenge.expected }),
    ]);
    assert.equal(matchesChallenge(wrongRoute, EXPECTED, challenge.expected), false);
    assert.equal(matchesChallenge(wrongRoute, "other/some-model", challenge.expected), true);

    const composed = parse("challenge-provider-model.jsonl", [
      header,
      assistant({ provider: "openrouter", model: "liquid/lfm", text: challenge.expected }),
    ]);
    assert.equal(composed.lastAssistant.model, "openrouter/liquid/lfm");
    assert.equal(matchesChallenge(composed, "openrouter/liquid/lfm", challenge.expected), true);
    assert.equal(matchesChallenge(composed, "liquid/lfm", challenge.expected), false);
  });

  it("rejects truncated, errored, aborted, or stop-less last turns carrying the exact text", () => {
    const challenge = makeChallenge();
    const cases = [
      ["length", "truncated"],
      ["error", "error"],
      ["aborted", "aborted"],
      [undefined, "missing stop reason"],
    ];
    for (const [stopReason, label] of cases) {
      const parsed = parse(`challenge-${label.replaceAll(" ", "-")}.jsonl`, [
        header,
        assistant({ stopReason: stopReason ?? null, text: challenge.expected }),
      ]);
      assert.equal(matchesChallenge(parsed, EXPECTED, challenge.expected), false, label);
    }
  });

  it("judges a retry by its last attempt only", () => {
    const challenge = makeChallenge();
    const recovered = parse("challenge-retry-recovered.jsonl", [
      header,
      assistant({ stopReason: "length", text: challenge.expected.slice(0, 12) }),
      assistant({ text: challenge.expected }),
    ]);
    assert.equal(matchesChallenge(recovered, EXPECTED, challenge.expected), true);

    const spoiled = parse("challenge-retry-spoiled.jsonl", [
      header,
      assistant({ text: challenge.expected }),
      assistant({ stopReason: "error", text: challenge.expected }),
    ]);
    assert.equal(
      matchesChallenge(spoiled, EXPECTED, challenge.expected),
      false,
      "an earlier success does not rescue a failed final attempt",
    );
  });

  it("ignores malformed transcript lines but not a trailing malformed assistant entry", () => {
    const challenge = makeChallenge();
    const file = path.join(dir, "challenge-malformed-lines.jsonl");
    fs.writeFileSync(
      file,
      [
        JSON.stringify(header),
        "{not json",
        JSON.stringify(user(challenge.prompt)),
        JSON.stringify(assistant({ text: challenge.expected })),
        "",
      ].join("\n"),
    );
    assert.equal(matchesChallenge(readTranscript(file), EXPECTED, challenge.expected), true);

    const poisoned = parse("challenge-malformed-last.jsonl", [
      header,
      assistant({ text: challenge.expected }),
      { type: "message", message: { role: "assistant" } },
    ]);
    assert.equal(matchesChallenge(poisoned, EXPECTED, challenge.expected), false);
  });
});
