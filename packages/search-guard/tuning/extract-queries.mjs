#!/usr/bin/env node
// Collects every query agents sent to the guarded search tools, from OMP session files and the
// guard's decision log. Read-only. Writes one JSON object per unique query.
//
//   node packages/search-guard/tuning/extract-queries.mjs [--agent-dir <dir>] [--out queries.jsonl]
//
// A call is recorded in a session file either as a direct tool call or as a shell command that
// runs the tool's shim (`mcp__exa_web_search_exa 'query' --numResults 8`, or `-j '{"query": ...}'`).
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const agentDir = option("--agent-dir", path.join(os.homedir(), ".omp", "agent"));
const outFile = option("--out", "queries.jsonl");

const TOOLS = "mcp__(?:exa_web_search(?:_advanced)?_exa|firecrawl_search|firecrawl_developer_search|tavily_search)";
const TOOL_RE = new RegExp(`^${TOOLS}$`);
const SHIM_RE = new RegExp(`(?<![\\w-])(${TOOLS})(?![\\w-])`, "g");
const profileOf = tool => (tool.includes("exa") ? "exa" : "web");

/** Splits the shell words that follow a command name, up to the end of that command. */
function shellWords(text, start) {
  const words = [];
  let current = null;
  let i = start;
  const push = () => {
    if (current !== null) words.push(current);
    current = null;
  };
  while (i < text.length) {
    const char = text[i];
    if (char === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      current = (current ?? "") + text.slice(i + 1, end);
      i = end + 1;
    } else if (char === '"') {
      let j = i + 1;
      let quoted = "";
      while (j < text.length && text[j] !== '"') {
        if (text[j] === "\\" && j + 1 < text.length) {
          quoted += text[j + 1];
          j += 2;
        } else quoted += text[j++];
      }
      if (j >= text.length) return null;
      current = (current ?? "") + quoted;
      i = j + 1;
    } else if (char === "\\" && i + 1 < text.length) {
      if (text[i + 1] !== "\n") current = (current ?? "") + text[i + 1];
      i += 2;
    } else if (char === " " || char === "\t") {
      push();
      i++;
    } else if ("\n;&|)<>".includes(char)) {
      break;
    } else {
      current = (current ?? "") + char;
      i++;
    }
  }
  push();
  return words;
}

function queriesInCommand(command) {
  const found = [];
  for (const match of command.matchAll(SHIM_RE)) {
    const words = shellWords(command, match.index + match[0].length);
    if (!words || words.includes("--help") || words.includes("-h")) continue;
    let query;
    const json = words.findIndex(word => word === "-j" || word === "--json");
    if (json >= 0 && words[json + 1]) {
      try {
        const parsed = JSON.parse(words[json + 1]);
        if (typeof parsed.query === "string") query = parsed.query;
      } catch {
        // Not JSON: fall through to the other forms.
      }
    }
    const flag = words.findIndex(word => word === "--query" || word === "-q");
    if (query === undefined && flag >= 0 && words[flag + 1]) query = words[flag + 1];
    if (query === undefined && words[0] && !words[0].startsWith("-")) query = words[0];
    if (query !== undefined) found.push({ tool: match[1], query });
  }
  return found;
}

function sessionFiles(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    // A missing or unreadable directory is skipped; the rest are still read.
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sessionFiles(full, out);
    else if (entry.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

// Queries are merged as they are found, so memory grows with the number of unique queries only.
const unique = new Map();
let calls = 0;
function add(tool, query) {
  calls++;
  const text = query.replace(/\s+/g, " ").trim();
  // Shell variables and fragments with no words are extraction noise, not queries.
  if (!/[a-z]{2}/i.test(text) || text.startsWith("$")) return;
  const profile = profileOf(tool);
  // Case is kept: the classifier reads upper-case OR/AND as operators and lower-case ones as words.
  const key = `${profile}\u0000${text}`;
  const row = unique.get(key) ?? { profile, query: text, count: 0 };
  row.count++;
  unique.set(key, row);
}

for (const file of sessionFiles(path.join(agentDir, "sessions"))) {
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('"toolCall"') || !/mcp__(?:exa|firecrawl|tavily)/.test(line)) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const content = entry?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const item of content) {
        if (item?.type !== "toolCall" || typeof item.name !== "string") continue;
        const input = item.arguments ?? {};
        if (TOOL_RE.test(item.name) && typeof input.query === "string") add(item.name, input.query);
        else if (item.name === "bash" && typeof input.command === "string") {
          for (const found of queriesInCommand(input.command)) add(found.tool, found.query);
        }
      }
    }
  } catch {
    // An unreadable session file is skipped.
  }
}

// The decision log holds what the hook itself saw. It is rotated at 5 MiB, so it is read whole.
const decisionLog = path.join(agentDir, "search-guard", "decisions.jsonl");
if (existsSync(decisionLog)) {
  for (const line of readFileSync(decisionLog, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      // An entry with queryChars holds only the first part of a long query; a prefix is not the query.
      const whole = typeof entry.queryChars !== "number" || entry.queryChars <= String(entry.query).length;
      if (whole && typeof entry.query === "string" && typeof entry.toolName === "string" && TOOL_RE.test(entry.toolName)) {
        add(entry.toolName, entry.query);
      }
    } catch {
      // A torn line is skipped.
    }
  }
}

// The id is a hash of the query, not a running number: evaluate.mjs holds queries out by id, so the
// same query must land on the same side of the split however the session files are read.
const rows = [...unique.values()]
  .map(row => ({ id: `q${createHash("sha1").update(`${row.profile}\u0000${row.query}`).digest("hex").slice(0, 12)}`, source: "omp", ...row }))
  .sort((a, b) => a.id.localeCompare(b.id));
writeFileSync(outFile, rows.map(row => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""));
console.log(`${calls} calls, ${rows.length} unique queries written to ${outFile}`);
