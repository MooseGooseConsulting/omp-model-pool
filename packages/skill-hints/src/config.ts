import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { record } from "./host.js";

type Matcher = (name: string) => boolean;

// Measured on logged hints: most suggestions that went unread scored below this.
export const DEFAULT_THRESHOLD = 0.8;

export interface ExclusionConfig {
  readonly exclude: readonly string[];
  readonly matchers: readonly Matcher[];
  /** Lowest match score (0-1) that produces a hint. */
  readonly threshold: number;
  /** Lowest match score (0-1) that produces a hint for a subagent prompt. */
  readonly subagentThreshold: number;
  /** Optional lead-model override for the judge; trimmed, non-empty when set. */
  readonly judgeLeadModel?: string;
  /** Whether an answer from any model other than `judgeLeadModel` is discarded. */
  readonly strictLeadModel: boolean;
  /** Whether hint lines carry their match scores. */
  readonly showScores: boolean;
  /** Max candidates sent to the judge (0 disables the prefilter cap). */
  readonly prefilterLimit: number;
  /** Whether to also scan external skill directories OMP has not loaded itself. */
  readonly externalSkills: boolean;
  /** Whether prompts handed to subagents are judged and hinted. */
  readonly subagents: boolean;
  readonly context: boolean;
  readonly error?: string;
}

export interface ConfigNotice {
  text: string;
  level: "info" | "warning";
}

const emptyConfig: ExclusionConfig = { exclude: [], matchers: [], threshold: DEFAULT_THRESHOLD, subagentThreshold: 0.9, strictLeadModel: false, showScores: false, prefilterLimit: 12, externalSkills: false, subagents: true, context: true };

function compile(pattern: string): Matcher {
  const [prefix = "", ...parts] = pattern.toLowerCase().split("*");
  if (!parts.length) return name => name === prefix;
  const suffix = parts.pop() ?? "";
  const middle = parts.filter(Boolean);
  return name => {
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
    const end = name.length - suffix.length;
    let offset = prefix.length;
    for (const part of middle) {
      const index = name.indexOf(part, offset);
      if (index === -1) return false;
      offset = index + part.length;
    }
    return offset <= end;
  };
}

function invalid(error: unknown): ExclusionConfig {
  return { ...emptyConfig, error: error instanceof Error ? error.message : String(error) };
}

function parse(text: string): ExclusionConfig {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  const object = record(value);
  if (!object || Array.isArray(value)) throw new Error("expected an object");
  const { exclude = [], threshold = DEFAULT_THRESHOLD, subagentThreshold = 0.9, judgeLeadModel, strictLeadModel = false, showScores = false, prefilterLimit = 12, externalSkills = false, subagents = true, context = true } = object;
  if (typeof threshold !== "number" || !(threshold > 0 && threshold <= 1)) throw new Error("threshold must be a number above 0 and at most 1");
  if (typeof subagentThreshold !== "number" || !(subagentThreshold > 0 && subagentThreshold <= 1)) throw new Error("subagentThreshold must be a number above 0 and at most 1");
  if (judgeLeadModel !== undefined && (typeof judgeLeadModel !== "string" || !judgeLeadModel.trim())) throw new Error("judgeLeadModel must be a non-empty string");
  if (typeof strictLeadModel !== "boolean") throw new Error("strictLeadModel must be true or false");
  if (typeof showScores !== "boolean") throw new Error("showScores must be true or false");
  if (typeof prefilterLimit !== "number" || !Number.isInteger(prefilterLimit) || prefilterLimit < 0 || prefilterLimit > 100) throw new Error("prefilterLimit must be an integer from 0 to 100");
  if (typeof subagents !== "boolean") throw new Error("subagents must be true or false");
  if (typeof externalSkills !== "boolean") throw new Error("externalSkills must be true or false");
  if (typeof context !== "boolean") throw new Error("context must be true or false");
  if (!Array.isArray(exclude) || !exclude.every((entry: unknown): entry is string => typeof entry === "string" && entry.length > 0)) {
    throw new Error("exclude must be an array of non-empty strings");
  }
  const trimmedJudgeLeadModel = typeof judgeLeadModel === "string" ? judgeLeadModel.trim() : undefined;
  return { exclude, matchers: exclude.map(compile), threshold, subagentThreshold, ...(trimmedJudgeLeadModel === undefined ? {} : { judgeLeadModel: trimmedJudgeLeadModel }), strictLeadModel, showScores, prefilterLimit, externalSkills, subagents, context };
}

export function createConfigReader(agentDir: string): { path: string; read(): ExclusionConfig } {
  const file = path.join(agentDir, "skill-hints", "config.json");
  let cached: { mtimeMs: number; size: number; config: ExclusionConfig } | undefined;
  return {
    path: file,
    read() {
      try {
        const { mtimeMs, size } = statSync(file);
        if (cached?.mtimeMs === mtimeMs && cached.size === size) return cached.config;
        let config: ExclusionConfig;
        try {
          config = parse(readFileSync(file, "utf8"));
        } catch (error) {
          if (record(error)?.code === "ENOENT") {
            cached = undefined;
            return emptyConfig;
          }
          config = invalid(error);
        }
        cached = { mtimeMs, size, config };
        return config;
      } catch (error) {
        cached = undefined;
        return record(error)?.code === "ENOENT" ? emptyConfig : invalid(error);
      }
    },
  };
}

export function isExcluded(config: ExclusionConfig, name: string): boolean {
  const lower = name.toLowerCase();
  return config.matchers.some(matches => matches(lower));
}

export function splitCandidates<T extends { name: string }>(
  catalog: ReadonlyMap<string, T>,
  config: ExclusionConfig,
): { kept: ReadonlyMap<string, T>; excluded: string[]; unmatched: string[] } {
  if (!config.matchers.length) return { kept: catalog, excluded: [], unmatched: [] };
  let kept: Map<string, T> | undefined;
  const excluded: string[] = [];
  const matched = new Set<number>();
  for (const [key, skill] of catalog) {
    const name = skill.name.toLowerCase();
    let excludedSkill = false;
    config.matchers.forEach((matches, index) => {
      if (matches(name)) {
        matched.add(index);
        excludedSkill = true;
      }
    });
    if (excludedSkill) {
      (kept ??= new Map(catalog)).delete(key);
      excluded.push(skill.name);
    }
  }
  return { kept: kept ?? catalog, excluded, unmatched: config.exclude.filter((_, index) => !matched.has(index)) };
}

export function buildConfigNotice(
  file: string,
  config: ExclusionConfig,
  excluded: readonly string[],
  unmatched: readonly string[],
): ConfigNotice | undefined {
  if (config.error !== undefined) {
    return { text: `Skill hints: ${file} is not valid (${config.error}), so no skills are excluded.`, level: "warning" };
  }
  if (!config.exclude.length) return undefined;
  const quoted = unmatched.map(pattern => JSON.stringify(pattern)).join(", ");
  if (!excluded.length) {
    return { text: `Skill hints: no skill matches the exclude list in ${file}: ${quoted}.`, level: "warning" };
  }
  const names = [...excluded].sort().join(", ");
  const count = `${excluded.length} ${excluded.length === 1 ? "skill" : "skills"}`;
  const warning = unmatched.length ? ` No skill matches: ${quoted}.` : "";
  return {
    text: `Skill hints: ${count} excluded from suggestions (${names}). Edit ${file} to change.${warning}`,
    level: unmatched.length ? "warning" : "info",
  };
}
