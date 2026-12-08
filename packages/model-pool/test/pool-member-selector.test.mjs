import assert from "node:assert/strict";
import { test } from "node:test";
import init from "../dist/index.js";
import { createFakeHost } from "./helpers/fake-host.mjs";

test("a role alias resolving back to a pool never enters the child's attempt chain", () => {
  const host = createFakeHost();
  init(host.pi, { pools: { team: ["@self", "p/a"] } });
  const ctx = host.mainCtx(host.models(["pool/team", "p/a"], undefined, { self: ["pool/team"] }));
  const pick = host.handlers.before_subagent_spawn({ patterns: ["pool/team"], agent: "reviewer" }, ctx);
  assert.equal(pick.model, "p/a");
});

test("inherited pool effort preserves the selected member through ambiguous literals and routed efforts", () => {
  const host = createFakeHost();
  init(host.pi, { pools: { team: ["p/a", "p/a:high", "p/b:hi@upstream"] }, maxFallbacks: 2 });
  const ctx = host.mainCtx(host.models(["p/a", "p/a:high", "p/b"]));
  const spawn = () => host.handlers.before_subagent_spawn({ patterns: ["pool/team:high"], agent: "reviewer" }, ctx);
  const first = spawn().model;
  assert.equal(first[0], "p/a");
  assert.equal(ctx.models.resolve(first[1]).id, "a:high");
  assert.equal(first[2], "p/b:hi@upstream");
});
