// Step 4: send each version's request to the judge. usage: node call-judge.mjs <version> [--limit N] [--tag run2]
// Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_WORKERS_AI_API_TOKEN in the environment; inject them from your secret store.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { ROOT, readJsonl } from "./lib.mjs";
const v = process.argv[2]; const limit = Number((process.argv.find(a => a.startsWith("--limit=")) || "").split("=")[1] || Infinity); const tag = (process.argv.find(a => a.startsWith("--tag=")) || "").split("=")[1] || "run1";
const cfg = fs.readFileSync(path.join(os.homedir(), ".omp/agent/config.yml"), "utf8"); const role = /^\s*judge:\s*(\S+)/m.exec(cfg)[1]; // e.g. cloudflare-workers-ai/@cf/cloudflare/clef-flash
const modelPath = role.replace(/^cloudflare-workers-ai\//, ""); const modelId = modelPath.split("/").at(-1);
const { CLOUDFLARE_ACCOUNT_ID: acct, CLOUDFLARE_WORKERS_AI_API_TOKEN: tok } = process.env; if (!acct || !tok) throw new Error("credentials missing");
fs.mkdirSync(`${ROOT}/data/judge`, { recursive: true });
const outFile = `${ROOT}/data/judge/${v}.${tag}.jsonl`; const done = new Set(fs.existsSync(outFile) ? readJsonl(outFile).filter(r => r.ok).map(r => r.id) : []);
const todo = readJsonl(`${ROOT}/data/requests/${v}.jsonl`).filter(r => r.request && !done.has(r.id)).slice(0, limit);
let calls = 0; const q = [...todo];
async function one(r) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const t0 = Date.now();
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/ai/run/${modelPath}`, { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: JSON.stringify({ state: r.request.state, model: modelId, questions: r.request.questions }) });
      calls++; const body = await res.json().catch(() => ({}));
      if (res.ok && body.result?.answers) { fs.appendFileSync(outFile, JSON.stringify({ id: r.id, ok: true, model: body.result.model, usage: body.result.usage, answers: body.result.answers, ms: Date.now() - t0 }) + "\n"); return; }
      if (attempt === 2) fs.appendFileSync(outFile, JSON.stringify({ id: r.id, ok: false, status: res.status, errors: JSON.stringify(body.errors ?? body).slice(0, 300) }) + "\n");
      else await new Promise(s => setTimeout(s, 1500 * (attempt + 1)));
    } catch (e) { calls++; if (attempt === 2) fs.appendFileSync(outFile, JSON.stringify({ id: r.id, ok: false, status: 0, errors: String(e).slice(0, 200) }) + "\n"); }
  }
}
await Promise.all(Array.from({ length: 6 }, async () => { while (q.length) await one(q.shift()); }));
console.log(JSON.stringify({ version: v, model: role, tag, requested: todo.length, httpCalls: calls }));
