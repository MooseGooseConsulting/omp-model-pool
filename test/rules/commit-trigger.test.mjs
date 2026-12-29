import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const rule = readFileSync(new URL("../../packages/rules/rules/commit-message-template.md", import.meta.url), "utf8");
const conditionBlock = rule.match(/^condition:\r?\n((?:  - .+\r?\n)+)/m)?.[1] ?? "";
const conditions = [...conditionBlock.matchAll(/^  - '(.*)'\r?$/gm)]
  .map(([, pattern]) => new RegExp(pattern.replaceAll("''", "'")));

test("the shipped commit rule matches common Git and eval commit forms", () => {
  assert.equal(conditions.length, 2);
  const commands = [
    'git commit -m "explain the why"',
    'git -C "my repo" --no-pager commit -amfix',
    "git --git-dir=.git --work-tree . commit -Fmsg.txt",
    'git -C "C:\\work\\repo" commit -mfix',
    'git -c user.name="Jane Doe" commit --message="fix"',
    "git commit --file msg.txt",
    "git commit \\\n  -m fix",
    "git commit \\\r\n  -m fix",
    'git add README.md\ngit commit -m "fix: update docs"',
    'git add README.md\r\ngit commit -m "fix: update docs"',
    'cd repo && git commit -m "message with ; and &&"',
    'repo.commit("a message")',
  ];
  for (const command of commands) {
    for (const input of [command, JSON.stringify({ command })]) {
      assert.ok(conditions.some(condition => condition.test(input)), input);
    }
  }
});

test("the shipped commit rule ignores arguments to other shell commands", () => {
  const commands = [
    "git commit --amend --no-edit && grep -m 1 x file",
    "git commit --no-edit; grep -F x file",
    "git commit --amend\nprintf '%s' -m",
    "git commit --no-edit -- -m",
    "git commit-tree HEAD -m fix",
    'echo "git commit -m fix"',
    "git log --format=oneline",
  ];
  for (const command of commands) {
    for (const input of [command, JSON.stringify({ command })]) {
      assert.ok(conditions.every(condition => !condition.test(input)), input);
    }
  }
});
