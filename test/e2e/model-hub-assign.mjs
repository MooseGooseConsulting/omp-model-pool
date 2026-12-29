// Run by Bun so the installed OMP gets a real terminal, including on Windows.
import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

const [config, bin, ...args] = process.argv.slice(2);
let screen = "";
const child = Bun.spawn([bin, ...args], {
  env: { ...process.env, OMP_SKIP_SETUP: "1", TERM: "xterm-256color" },
  terminal: { cols: 150, rows: 48, data(_terminal, bytes) {
    screen = (screen + stripVTControlCharacters(Buffer.from(bytes).toString("utf8"))).slice(-64000);
  } },
});
const send = async (keys) => {
  child.terminal.write(keys);
  await Bun.sleep(160);
};
async function waitFor(predicate, detail) {
  const deadline = Date.now() + 20000;
  while (!predicate()) {
    if (Date.now() > deadline || child.exitCode !== null) throw Error(detail + "\n" + screen.slice(-4000));
    await Bun.sleep(100);
  }
}
try {
  await waitFor(() => /v\d+\.\d+\.\d+/.test(screen), "OMP startup missing");
  await Bun.sleep(1800);
  // Snapshot the persisted roles before any keystrokes: if slow already
  // pointed at the pool, the final poll could pass without the hub doing
  // anything. The other roles are captured too, so the final check can
  // prove this assignment did not clobber them.
  const readRoles = () => {
    try {
      return Bun.YAML.parse(readFileSync(config, "utf8"))?.modelRoles ?? {};
    } catch {
      return null;
    }
  };
  const beforeRoles = readRoles();
  if (beforeRoles === null) throw Error(`agent config unreadable before hub navigation: ${config}`);
  if (typeof beforeRoles.slow === "string" && beforeRoles.slow.split(":")[0] === "pool/cheap-coders") {
    throw Error("slow already assigned to pool/cheap-coders before hub navigation; the assignment would prove nothing");
  }
  // Clear the scrollback so "All models" must be produced after /model,
  // not satisfied by text that was already on screen.
  screen = "";
  await send("/model");
  await send("\r");
  await waitFor(() => /All models/i.test(screen), "native model hub did not open");
  await send("cheap-coders");
  // No screen assertion for the selection: the typed filter text echoes
  // itself, so it cannot prove a pool row was listed or reached. The
  // persisted-config poll after the keystrokes is the selection proof.
  await send("\r");
  await send("\x1b[C");
  await send("\x1b[C");
  await send("\r");
  await waitFor(() => {
    const roles = readRoles();
    return roles !== null &&
      typeof roles.slow === "string" && roles.slow.split(":")[0] === "pool/cheap-coders" &&
      roles.default === beforeRoles.default && roles.smol === beforeRoles.smol;
  }, "slow assignment was not persisted");
  console.log("Native OMP model hub persisted slow → pool/cheap-coders");
} finally {
  child.kill();
  child.terminal.close();
  await child.exited;
}
