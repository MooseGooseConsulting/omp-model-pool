import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createJudgeRoleReader, parseJudgeRole } from "../dist/judge-role.js";

test("parseJudgeRole reads only the judge line under modelRoles", () => {
  const yaml = [
    "# agent config",
    "defaultThinkingLevel: high",
    "modelRoles:",
    "  default: anthropic/claude-opus-5-5:high",
    "  # the decision model",
    "  judge: cloudflare-workers-ai/@cf/cloudflare/clef-flash   # cheap and fast",
    "  slow: anthropic/claude-opus-5-5",
    "judge:",
    "  other: not-this",
  ].join("\n");
  assert.equal(parseJudgeRole(yaml), "cloudflare-workers-ai/@cf/cloudflare/clef-flash");
  assert.equal(parseJudgeRole(yaml.replaceAll("\n", "\r\n")), "cloudflare-workers-ai/@cf/cloudflare/clef-flash");
  assert.equal(parseJudgeRole('modelRoles:\n\t"judge": "openai/gpt-6-luna-decisions:low"\n'), "openai/gpt-6-luna-decisions");
  assert.equal(parseJudgeRole("modelRoles: # roles\n    judge: 'openai/gpt-6-luna'"), "openai/gpt-6-luna");
});

test("parseJudgeRole returns undefined when the role is not plainly there", () => {
  assert.equal(parseJudgeRole(""), undefined);
  assert.equal(parseJudgeRole("modelRoles:\n  default: a/b\n"), undefined);
  assert.equal(parseJudgeRole("judge: a/b\n"), undefined, "a top-level judge key is not the role");
  assert.equal(parseJudgeRole("other:\n  judge: a/b\n"), undefined);
  assert.equal(parseJudgeRole("modelRoles:\n  default: a/b\n    judge: nested/model\n"), undefined);
  assert.equal(parseJudgeRole("modelRoles: { judge: a/b }\n"), undefined, "flow style is not read");
  assert.equal(parseJudgeRole("modelRoles:\n  judge:\n"), undefined);
});

test("the judge role reader follows the file and tolerates a missing one", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-hints-role-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const read = createJudgeRoleReader(dir);
  assert.equal(read(), undefined);
  const file = path.join(dir, "config.yml");
  fs.writeFileSync(file, "modelRoles:\n  judge: a/one\n");
  assert.equal(read(), "a/one");
  fs.writeFileSync(file, "modelRoles:\n  judge: b/two-longer\n");
  assert.equal(read(), "b/two-longer");
  fs.rmSync(file);
  assert.equal(read(), undefined);
});

test("a max thinking suffix is stripped, and a pool or alias role counts as unknown", async () => {
  const { parseJudgeRole } = await import("../dist/judge-role.js");
  assert.equal(parseJudgeRole("modelRoles:\n  judge: openai/gpt-6-luna:max\n"), "openai/gpt-6-luna");
  assert.equal(parseJudgeRole("modelRoles:\n  judge: pool/cheap-judges\n"), undefined);
  assert.equal(parseJudgeRole("modelRoles:\n  judge: my-alias\n"), undefined);
});
