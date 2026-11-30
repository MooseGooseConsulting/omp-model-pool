import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { record, type ExtensionAPI, type Skill } from "./host.js";

export interface Candidate {
  name: string;
  description: string;
  filePath: string;
  ref: string;
}

function addCandidates(target: Map<string, Candidate>, skills: readonly Skill[], ref: (skill: Skill) => string) {
  for (const skill of skills) {
    const { name, description, filePath } = skill;
    if (skill.hide !== true && description.trim() && !target.has(name)) {
      target.set(name, { name, description, filePath, ref: ref(skill) });
    }
  }
}

async function scanClaudeSkills(pi: ExtensionAPI) {
  const found = new Map<string, Candidate>();
  async function visit(dir: string, depth: number) {
    if (fs.existsSync(path.join(dir, "SKILL.md"))) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (record(error)?.code === "ENOENT") return;
      throw error;
    }
    let isRoot = false;
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const child = path.join(dir, entry.name);
      if (fs.existsSync(path.join(child, "SKILL.md"))) isRoot = true;
      else if (depth < 2) subdirs.push(child);
    }
    if (isRoot) {
      const { skills } = await pi.pi.loadSkillsFromDir({ dir, source: "claude:user" });
      addCandidates(found, skills, skill => path.resolve(skill.filePath));
    }
    for (const child of subdirs) await visit(child, depth + 1);
  }
  await visit(path.join(os.homedir(), ".claude", "skills"), 0);
  return found;
}

export function createCandidateSource(pi: ExtensionAPI): { list(): Promise<Map<string, Candidate>> } {
  let claudeCache: { until: number; promise: Promise<Map<string, Candidate>> } | undefined;
  return {
    async list() {
      const merged = new Map<string, Candidate>();
      addCandidates(merged, pi.pi.getActiveSkills(), skill => `skill://${skill.name}`);
      const now = Date.now();
      if (!claudeCache || claudeCache.until <= now) claudeCache = { until: now + 30_000, promise: scanClaudeSkills(pi) };
      for (const [name, candidate] of await claudeCache.promise) {
        if (!merged.has(name)) merged.set(name, candidate);
      }
      return merged;
    },
  };
}
