import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { record, type ExtensionAPI, type Skill } from "./host.js";

export interface Candidate {
  name: string;
  description: string;
  filePath: string;
  ref: string;
}

const FRONTMATTER_DELIMITER = /^---[ \t]*$/;
const CACHE_TTL_MS = 30_000;

export function isOmpCompatible(markdown: string): boolean {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(markdown);
  if (!frontmatter || frontmatter.index !== 0) return true;
  const field = /^compatibility[ \t]*:[ \t]*([^\r\n]*)/m.exec(frontmatter[1] ?? "");
  if (!field) return true;

  const inline = field[1] ?? "";
  const quoted = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')[ \t]*(?:#.*)?$/.exec(inline);
  let value = quoted ? (quoted[1] ?? quoted[2] ?? "") : inline.replace(/(?:^|[ \t]+)#.*$/, "").trim();
  if (!quoted && /^[>|](?:[+-][1-9]?|[1-9][+-]?)?$/.test(value)) {
    value = /^(?:\r?\n(?:[ \t]+[^\r\n]*|(?=\r?\n)))*/.exec(frontmatter[1]?.slice(field.index + field[0].length) ?? "")?.[0] ?? "";
  }
  return !value.trim() || /\b(?:omp|oh-my-pi)\b/i.test(value);
}

async function readSkillHead(filePath: string): Promise<string> {
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const head: string[] = [];
  try {
    for await (const line of lines) {
      if (head.length === 0 && !FRONTMATTER_DELIMITER.test(line.replace(/^\uFEFF/, ""))) break;
      head.push(line);
      if (head.length > 1 && FRONTMATTER_DELIMITER.test(line)) break;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return head.join("\n");
}

async function addScannedCandidates(target: Map<string, Candidate>, skills: readonly Skill[]) {
  const eligible = skills.filter(skill => skill.hide !== true && skill.description.trim() && !target.has(skill.name));
  for (let offset = 0; offset < eligible.length; offset += 16) {
    const batch = eligible.slice(offset, offset + 16);
    const heads = await Promise.allSettled(batch.map(skill => readSkillHead(path.resolve(skill.filePath))));
    for (const [index, skill] of batch.entries()) {
      if (target.has(skill.name)) continue;
      const head = heads[index]!;
      if (head.status === "rejected") throw head.reason;
      if (isOmpCompatible(head.value)) {
        const filePath = path.resolve(skill.filePath);
        target.set(skill.name, { name: skill.name, description: skill.description, filePath, ref: `${filePath}:raw` });
      }
    }
  }
}

async function readIfPresent<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    const code = record(error)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

class ExternalScan {
  readonly candidates = new Map<string, Candidate>();
  failed = false;

  async attempt<T>(read: () => Promise<T>): Promise<T | undefined> {
    try {
      return await read();
    } catch {
      this.failed = true;
      return undefined;
    }
  }

  readDirectory(dir: string) {
    return this.attempt(() => readIfPresent(() => fs.promises.readdir(dir, { withFileTypes: true })));
  }

  loadSkills(pi: ExtensionAPI, dir: string, source: "agents:project" | "claude:user") {
    return this.attempt(async () => {
      const { skills } = await pi.pi.loadSkillsFromDir({ dir, source });
      await addScannedCandidates(this.candidates, skills);
    });
  }
}

async function scanAncestorSkills(pi: ExtensionAPI, cwd: string, scan: ExternalScan) {
  const home = path.resolve(os.homedir());
  for (let ancestor = cwd; ; ancestor = path.dirname(ancestor)) {
    if (path.relative(ancestor, home) === "") break;
    const dir = path.join(ancestor, ".agents", "skills");
    const entries = await scan.readDirectory(dir);
    if (entries?.some(entry => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))) {
      await scan.loadSkills(pi, dir, "agents:project");
    }
    if (path.dirname(ancestor) === ancestor) break;
  }
}

async function scanClaudeSkills(pi: ExtensionAPI, scan: ExternalScan) {
  async function visit(dir: string, depth: number) {
    if (fs.existsSync(path.join(dir, "SKILL.md"))) return;
    const entries = await scan.readDirectory(dir);
    if (!entries) return;
    let isRoot = false;
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const child = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const stats = await scan.attempt(() => readIfPresent(() => fs.promises.stat(child)));
        if (!stats?.isDirectory()) continue;
      }
      if (fs.existsSync(path.join(child, "SKILL.md"))) isRoot = true;
      else if (depth < 2) subdirs.push(child);
    }
    if (isRoot) await scan.loadSkills(pi, dir, "claude:user");
    for (const child of subdirs) await visit(child, depth + 1);
  }
  await visit(path.join(os.homedir(), ".claude", "skills"), 0);
}

interface ScanCache {
  until: number;
  promise: Promise<Map<string, Candidate>>;
}

function startScan(now: number, discover: (scan: ExternalScan) => Promise<void>): ScanCache {
  const scan = new ExternalScan();
  const cached: ScanCache = {
    until: now + CACHE_TTL_MS,
    promise: discover(scan).then(() => {
      if (scan.failed) cached.until = 0;
      return scan.candidates;
    }),
  };
  return cached;
}

export function createCandidateSource(
  pi: ExtensionAPI,
  externalEnabled: () => boolean = () => false,
): { list(cwd: string): Promise<Map<string, Candidate>> } {
  const ancestorCache = new Map<string, ScanCache>();
  let claudeCache: ScanCache | undefined;
  return {
    async list(cwd) {
      const external = externalEnabled();
      const now = Date.now();
      const root = path.resolve(cwd);
      let scanned: readonly Map<string, Candidate>[] = [];
      if (external) {
        let ancestors = ancestorCache.get(root);
        if (!ancestors || ancestors.until <= now) {
          for (const [key, cached] of ancestorCache) {
            if (cached.until <= now) ancestorCache.delete(key);
          }
          ancestors = startScan(now, scan => scanAncestorSkills(pi, root, scan));
          ancestorCache.set(root, ancestors);
        }
        if (!claudeCache || claudeCache.until <= now) {
          claudeCache = startScan(now, scan => scanClaudeSkills(pi, scan));
        }
        scanned = await Promise.all([ancestors.promise, claudeCache.promise]);
      }
      const active = pi.pi.getActiveSkills();
      const known = new Set<string>();
      const merged = new Map<string, Candidate>();
      for (const skill of active) {
        const { name, description, filePath } = skill;
        if (known.has(name)) continue;
        known.add(name);
        if (skill.hide !== true && description.trim()) merged.set(name, { name, description, filePath, ref: `skill://${name}` });
      }
      for (const candidates of scanned) {
        for (const [name, candidate] of candidates) {
          if (!known.has(name) && !merged.has(name)) merged.set(name, candidate);
        }
      }
      return merged;
    },
  };
}
