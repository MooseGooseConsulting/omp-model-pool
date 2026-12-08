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
  await send("/model");
  await send("\r");
  await waitFor(() => /All models/i.test(screen), "native model hub did not open");
  await send("cheap-coders");
  await waitFor(() => screen.includes("cheap-coders"), "pool absent from model hub");
  await send("\r");
  await send("\x1b[C");
  await send("\x1b[C");
  await send("\r");
  await waitFor(() => Bun.YAML.parse(readFileSync(config, "utf8")).modelRoles?.slow?.split(":")[0] === "pool/cheap-coders", "slow assignment was not persisted");
  console.log("Native OMP model hub persisted slow → pool/cheap-coders");
} finally {
  child.kill();
  child.terminal.close();
  await child.exited;
}
