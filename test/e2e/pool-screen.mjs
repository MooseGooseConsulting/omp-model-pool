// Run by Bun: the full-screen pool editor in the installed OMP on a real
// terminal. Screens come from OMP's own OMP_TUI_DEBUG server, so each check
// reads what is drawn now rather than the terminal's scrollback.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";

import { createIsolatedEnv } from "../live/isolated-env.mjs";
import { resolveOmpBin } from "../live/omp-runner.mjs";

const A = "anthropic/claude-a";
const B = "openai-codex/gpt-b";
const C = "anthropic/claude-c";
const D = "openai-codex/gpt-d";
const E = "openai-codex/gpt-e";
const MISSING = "nowhere/missing";
// Too long for an 80-column row; all z, so no search typed below matches it.
const LONG = `anthropic/${"z".repeat(90)}`;
const UP = "\x1b[A", DOWN = "\x1b[B", RIGHT = "\x1b[C", ENTER = "\r", ESC = "\x1b", SPACE = " ", TAB = "\t", SHIFT_TAB = "\x1b[Z";

const isolated = createIsolatedEnv({
  repoRoot: fileURLToPath(new URL("../../packages/model-pool", import.meta.url)),
  label: "pool-screen",
  // Nothing here sends a prompt; a dead proxy keeps startup off the network too.
  providerEnv: { HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1" },
});
const poolFile = path.join(isolated.agentDir, "model-pool.json");
const configFile = path.join(isolated.agentDir, "config.yml");

const providers = [A, B, C, D, E, LONG].reduce((all, id) => {
  const [provider, model] = id.split("/");
  (all[provider] ??= []).push(model);
  return all;
}, {});
writeFileSync(path.join(isolated.agentDir, "models.yml"), Bun.YAML.stringify({
  providers: Object.fromEntries(Object.entries(providers).map(([provider, models]) => [provider, {
    baseUrl: "http://127.0.0.1:9/v1",
    api: "openai-completions",
    apiKey: "pool-screen-fixture",
    models: models.map((id) => ({
      id, name: id, input: ["text"], contextWindow: 64000, maxTokens: 1024, reasoning: true,
      thinking: { mode: "effort", efforts: ["low", "medium", "high"], defaultLevel: "medium" },
    })),
  }])),
}, null, 2));
writeFileSync(configFile, Bun.YAML.stringify({
  modelRoles: { default: D, slow: `${C}:medium` },
  startup: { showSplash: false, setupWizard: false },
  enabledModels: ["pool/*", A, B, C, D, E, LONG],
}, null, 2));
writeFileSync(poolFile, JSON.stringify({
  pools: { team: [`${A}:medium`, `${B}:medium`, `${C}:medium`, `${D}:medium`], spare: [`${B}:low`, MISSING] },
}, null, 2));
mkdirSync(path.join(isolated.agentDir, "agents"));
writeFileSync(path.join(isolated.agentDir, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: reviews\nmodel: pool/team\n---\nReview.\n");

const debug = process.platform === "win32" ? `\\\\.\\pipe\\omp-pool-screen-${process.pid}` : path.join(isolated.root, "tui.sock");
let output = "";
const child = Bun.spawn([resolveOmpBin(), ...isolated.ompArgs], {
  cwd: isolated.workDir,
  env: { ...isolated.env, OMP_SKIP_SETUP: "1", TERM: "xterm-256color", OMP_TUI_DEBUG: debug },
  terminal: { cols: 150, rows: 48, data(_terminal, bytes) {
    output = (output + stripVTControlCharacters(Buffer.from(bytes).toString("utf8"))).slice(-4000);
  } },
});

/** The lines OMP has on screen now; none while its debug server is not up. */
const screen = () => new Promise((resolve) => {
  let reply = "";
  const socket = net.connect(debug);
  const finish = (lines) => {
    socket.destroy();
    resolve(lines.map((line) => stripVTControlCharacters(line).trimEnd()));
  };
  socket.setTimeout(2000, () => finish([]));
  socket.on("error", () => finish([]));
  socket.on("connect", () => socket.write('{"op":"text"}\n'));
  socket.on("data", (data) => {
    reply += data;
    if (reply.includes("\n")) finish(JSON.parse(reply.slice(0, reply.indexOf("\n"))).lines ?? []);
  });
});

async function waitFor(what, ready, timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const lines = await screen();
    if (ready(lines)) return lines;
    if (Date.now() > deadline || child.exitCode !== null) {
      throw Error(`${what}\nmodel-pool.json: ${readFileSync(poolFile, "utf8")}\n${lines.join("\n") || output}`);
    }
    await Bun.sleep(50);
  }
}
const press = (keys, what, ready) => {
  child.terminal.write(keys);
  return waitFor(what, ready);
};

const shows = (lines, pattern) => lines.some((line) => pattern.test(line));
/** The highlighted row. */
const on = (pattern) => (lines) => pattern.test(lines.find((line) => line.startsWith("❯")) ?? "");
/** A pool's models as listed, top to bottom. */
const listed = (lines, pool) => {
  const rows = lines.slice(lines.findIndex((line) => new RegExp(`^..${pool}\\s`).test(line)) + 1);
  return rows.slice(0, rows.indexOf("")).map((row) => /[a-z-]+\/[a-z-]+/.exec(row)?.[0]);
};
const pools = () => JSON.parse(readFileSync(poolFile, "utf8")).pools;
const saved = (name, slots) => isDeepStrictEqual(pools()[name], slots);
const roles = () => Bun.YAML.parse(readFileSync(configFile, "utf8")).modelRoles;

async function command(text) {
  await press(text, `the composer did not take ${text}`, (lines) => lines.some((line) => line.includes(text)));
  return press(ENTER, `${text} did not open the pool screen`, (lines) => shows(lines, /^Model pools/));
}

try {
  await waitFor("OMP did not start", (lines) => shows(lines, /gpt-d/));
  let lines = await command("/model-pool");
  lines = await waitFor("first model of the first pool is not highlighted", on(/ 1 anthropic\/claude-a\s+medium/));
  if (!shows(lines, /team\s+used by reviewer agent/) || !shows(lines, /spare\s+not used by any role or agent/)) {
    throw Error(`where the pools are used is not shown\n${lines.join("\n")}`);
  }
  if (!shows(lines, /nowhere\/missing.*no such model/)) throw Error(`the unavailable model does not say why\n${lines.join("\n")}`);
  await press(TAB, "tab did not reach the next pool", on(/ 1 openai-codex\/gpt-b\s+low/));
  await press(SHIFT_TAB, "shift+tab did not go back", on(/ 1 anthropic\/claude-a/));

  // Move two places: nothing is saved until the drop.
  const before = pools().team;
  await press(SPACE, "space did not pick the model up", on(/↕ anthropic\/claude-a/));
  await press(DOWN, "the model did not move one place", (l) => isDeepStrictEqual(listed(l, "team"), [B, A, C, D]));
  await press(DOWN, "the model did not move two places", (l) => isDeepStrictEqual(listed(l, "team"), [B, C, A, D]));
  if (!saved("team", before)) throw Error("the move was saved before the drop");
  await press(SPACE, "the drop was not saved", (l) =>
    saved("team", [`${B}:medium`, `${C}:medium`, `${A}:medium`, `${D}:medium`]) && on(/ 3 anthropic\/claude-a/)(l));

  const team = (a) => [`${B}:medium`, `${C}:medium`, a, `${D}:medium`];
  await press(RIGHT, "the thinking change was not saved", (l) => saved("team", team(`${A}:high`)) && on(/claude-a\s+high/)(l));
  await press("f", "f did not save :fast", (l) => saved("team", team(`${A}:high:fast`)) && on(/claude-a\s+high\s+fast/)(l));
  await press("u", "undo did not take :fast back", (l) => saved("team", team(`${A}:high`)) && shows(l, /^undone/));

  // Add from the search list, below the highlighted model.
  await press("a", "a did not open the search list", (l) => shows(l, /^Add a model to team/));
  await press("gpt-e", "typing did not filter", (l) => shows(l, /^Search: gpt-e/) && on(/openai-codex\/gpt-e/)(l));
  await press(RIGHT, "right did not set thinking off", on(/gpt-e\s+off/));
  await press(RIGHT, "right did not set thinking low", on(/gpt-e\s+low/));
  const added = [`${B}:medium`, `${C}:medium`, `${A}:high`, `${E}:low`, `${D}:medium`];
  await press(ENTER, "the added model was not saved", (l) => saved("team", added) && on(/ 4 openai-codex\/gpt-e\s+low/)(l));

  await press("d", "d did not remove the model", (l) => saved("team", team(`${A}:high`)) && shows(l, /^removed/));
  await press("u", "undo did not restore the model", (l) => saved("team", added) && on(/ 4 openai-codex\/gpt-e/)(l));

  await press(ENTER, "enter did not open the swap list", (l) => shows(l, /^Swap openai-codex\/gpt-e in team/));
  await press("claude-c", "typing did not filter", on(/anthropic\/claude-c\s+low/));
  await press(ENTER, "the swap did not keep the slot and level", (l) =>
    saved("team", added.with(3, `${C}:low`)) && on(/ 4 anthropic\/claude-c\s+low/)(l));
  await press("u", "undo did not take the swap back", (l) => saved("team", added) && on(/gpt-e/)(l));

  // Deleting a pool that is in use names its users and waits for y.
  await press(TAB, "tab", on(/ 1 openai-codex\/gpt-b\s+low/));
  await press(TAB, "tab did not wrap", on(/ 1 openai-codex\/gpt-b\s+medium/));
  await press(UP, "up did not reach the pool name", on(/^❯ team\s/));
  await press("d", "deleting a pool did not ask and name its user", (l) => shows(l, /^Delete team\?.*reviewer agent/));
  await press(ESC, "esc did not keep the pool", (l) => !shows(l, /^Delete team\?/) && saved("team", added));

  // Assign the other pool to a role.
  await press(TAB, "tab", on(/ 1 openai-codex\/gpt-b\s+low/));
  await press(UP, "up did not reach the pool name", on(/^❯ spare\s/));
  lines = await press("r", "r did not list roles", (l) => shows(l, /^Use spare for which role\?/));
  for (let i = 0; i < 30 && !on(/^❯ slow\s/)(lines); i += 1) {
    const row = lines.find((line) => line.startsWith("❯"));
    lines = await press(DOWN, "the role list did not move", (l) => l.find((line) => line.startsWith("❯")) !== row);
  }
  if (!on(/^❯ slow\s/)(lines)) throw Error(`no slow role to choose\n${lines.join("\n")}`);
  await press(ENTER, "the role was not saved to config.yml", (l) =>
    roles().slow === "pool/spare" && roles().default === D && shows(l, /spare\s+used by slow role/));
  await press("u", "undo did not restore the role", (l) =>
    roles().slow === `${C}:medium` && shows(l, /spare\s+not used by any role or agent/));

  await press("d", "deleting a pool did not ask", (l) => shows(l, /^Delete spare\?/));
  await press("y", "y did not delete the pool", (l) => pools().spare === undefined && shows(l, /^deleted spare/));
  await press("u", "undo did not restore the pool", (l) => saved("spare", [`${B}:low`, MISSING]) && shows(l, /^undone/));

  // A save from an outdated list is refused and the newer pools are kept.
  await press(TAB, "tab", on(/ 1 openai-codex\/gpt-b\s+medium/));
  await press(TAB, "tab did not reach spare", on(/ 1 openai-codex\/gpt-b\s+low/));
  const newer = { pools: { ...pools(), spare: [`${B}:low`, MISSING, D] } };
  writeFileSync(poolFile, JSON.stringify(newer, null, 2));
  await press(RIGHT, "the outdated save was not refused", (l) => shows(l, /changed on disk/) && listed(l, "spare").length === 3);
  if (!isDeepStrictEqual(pools(), newer.pools)) throw Error(`an outdated save overwrote newer pools: ${JSON.stringify(pools())}`);

  await press(ESC, "esc did not close the screen", (l) => !shows(l, /^Model pools/));
  await command("/model-pool edit spare");
  await waitFor("the named pool's first model is not highlighted", on(/ 1 openai-codex\/gpt-b\s+low/));
  await press(ESC, "esc did not close the screen", (l) => !shows(l, /^Model pools/));

  // On a narrow terminal a long model id is cut short, not the rest of its row.
  writeFileSync(poolFile, JSON.stringify({ pools: { ...pools(), long: [`${LONG}:fast`, `nowhere/${"z".repeat(90)}:fast`] } }, null, 2));
  child.terminal.resize(80, 48);
  await command("/model-pool edit long");
  await waitFor("a long model id pushed its row's markers off the screen", (l) =>
    shows(l, / 1 anthropic\/z+….*\bfast\b.*\bnext\b/) && shows(l, / 2 nowhere\/z+….*\bfast\b.*no such model/));
  await press(ESC, "esc did not close the screen", (l) => !shows(l, /^Model pools/));
  console.log("Pool screen: move, thinking, speed, add, remove, swap, delete, role, undo, stale save and narrow terminal PASS");
} finally {
  child.kill();
  child.terminal.close();
  await child.exited;
  await isolated.cleanup();
}
