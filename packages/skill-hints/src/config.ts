import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { record } from "./host.js";

type Matcher = (name: string) => boolean;

// `threshold` is the lowest share all skills together (`1 - none`) must reach before the top skill is hinted.
// Set from an independent evaluation on 269 real prompts (2026-12-21, docs/skill-hints/evaluation.md):
// below about 0.9 this question hints on close to half of ordinary prompts. The data pins the main value
// only to 0.90-0.95 and the subagent value to 0.85-0.90. These do not carry over to another judge model
// or another wording of the question.
export const DEFAULT_THRESHOLD = 0.92;
export const DEFAULT_SUBAGENT_THRESHOLD = 0.9;
/** A `threshold` below this is almost certainly a value from before 0.4.0, when it was a per-skill score. */
export const OLD_THRESHOLD_BELOW = 0.85;
export const DEFAULT_PREFILTER_LIMIT = 18;
export const DEFAULT_CONTEXT_MAX_CHARS = 12_000;

export type TelemetryPayloadMode = "auto" | "full" | "none";

export interface ExclusionConfig {
  readonly exclude: readonly string[];
  readonly matchers: readonly Matcher[];
  /** Lowest match score (0-1) that produces a hint. */
  readonly threshold: number;
  /** Lowest match score (0-1) that produces a hint for a subagent prompt. */
  readonly subagentThreshold: number;
  /** Optional lead-model override for the judge; trimmed, non-empty when set. */
  readonly judgeLeadModel?: string;
  /** Whether an answer from any model other than the lead model (`judgeLeadModel`, else the `judge` role) is discarded. */
  readonly strictLeadModel: boolean;
  /** Whether agent-facing hint content carries numeric scores (TUI renderer always shows % to the user). */
  readonly showScores: boolean;
  /** Max candidates sent to the judge (0 disables the prefilter cap). */
  readonly prefilterLimit: number;
  /** Max characters of multi-turn conversation context sent to the judge (0 disables context). */
  readonly contextMaxChars: number;
  /** Whether to also scan external skill directories OMP has not loaded itself. */
  readonly externalSkills: boolean;
  /** Whether prompts handed to subagents are judged and hinted. */
  readonly subagents: boolean;
  readonly context: boolean;
  /** Whether to post hint_followed / missed_hint scores to Langfuse when configured. */
  readonly langfuseScores: boolean;
  /** Whether to attach input/output JSON to OTel/Langfuse spans ("auto" follows OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT). */
  readonly telemetryPayload: TelemetryPayloadMode;
  readonly error?: string;
}

export interface ConfigNotice {
  text: string;
  level: "info" | "warning";
}

const emptyConfig: ExclusionConfig = {
  exclude: [],
  matchers: [],
  threshold: DEFAULT_THRESHOLD,
  subagentThreshold: DEFAULT_SUBAGENT_THRESHOLD,
  strictLeadModel: true,
  showScores: false,
  prefilterLimit: DEFAULT_PREFILTER_LIMIT,
  contextMaxChars: DEFAULT_CONTEXT_MAX_CHARS,
  externalSkills: false,
  subagents: true,
  context: true,
  langfuseScores: true,
  telemetryPayload: "auto",
};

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
  const {
    exclude = [],
    threshold = DEFAULT_THRESHOLD,
    subagentThreshold = DEFAULT_SUBAGENT_THRESHOLD,
    judgeLeadModel,
    strictLeadModel = true,
    showScores = false,
    prefilterLimit = DEFAULT_PREFILTER_LIMIT,
    contextMaxChars = DEFAULT_CONTEXT_MAX_CHARS,
    externalSkills = false,
    subagents = true,
    context = true,
    langfuseScores = true,
    telemetryPayload = "auto",
  } = object;
  if (typeof threshold !== "number" || !(threshold > 0 && threshold <= 1)) throw new Error("threshold must be a number above 0 and at most 1");
  if (typeof subagentThreshold !== "number" || !(subagentThreshold > 0 && subagentThreshold <= 1)) throw new Error("subagentThreshold must be a number above 0 and at most 1");
  if (judgeLeadModel !== undefined && (typeof judgeLeadModel !== "string" || !judgeLeadModel.trim())) throw new Error("judgeLeadModel must be a non-empty string");
  if (typeof strictLeadModel !== "boolean") throw new Error("strictLeadModel must be true or false");
  if (typeof showScores !== "boolean") throw new Error("showScores must be true or false");
  if (typeof prefilterLimit !== "number" || !Number.isInteger(prefilterLimit) || prefilterLimit < 0 || prefilterLimit > 100) throw new Error("prefilterLimit must be an integer from 0 to 100");
  if (typeof contextMaxChars !== "number" || !Number.isInteger(contextMaxChars) || contextMaxChars < 0 || contextMaxChars > 40_000) throw new Error("contextMaxChars must be an integer from 0 to 40000");
  if (typeof subagents !== "boolean") throw new Error("subagents must be true or false");
  if (typeof externalSkills !== "boolean") throw new Error("externalSkills must be true or false");
  if (typeof context !== "boolean") throw new Error("context must be true or false");
  if (typeof langfuseScores !== "boolean") throw new Error("langfuseScores must be true or false");
  if (telemetryPayload !== "auto" && telemetryPayload !== "full" && telemetryPayload !== "none") throw new Error('telemetryPayload must be "auto", "full", or "none"');
  if (!Array.isArray(exclude) || !exclude.every((entry: unknown): entry is string => typeof entry === "string" && entry.length > 0)) {
    throw new Error("exclude must be an array of non-empty strings");
  }
  const trimmedJudgeLeadModel = typeof judgeLeadModel === "string" ? judgeLeadModel.trim() : undefined;
  return {
    exclude,
    matchers: exclude.map(compile),
    threshold,
    subagentThreshold,
    ...(trimmedJudgeLeadModel === undefined ? {} : { judgeLeadModel: trimmedJudgeLeadModel }),
    strictLeadModel,
    showScores,
    prefilterLimit,
    contextMaxChars,
    externalSkills,
    subagents,
    context,
    langfuseScores,
    telemetryPayload,
  };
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

/** A one-time warning for a `threshold` written when it was a per-skill score; the configured value is left alone. */
export function buildThresholdNotice(file: string, config: ExclusionConfig): ConfigNotice | undefined {
  if (config.error !== undefined) return undefined;
  // Both defaults are above the cut, so a value below it was written by hand.
  const low = ([["threshold", config.threshold], ["subagentThreshold", config.subagentThreshold]] as const).filter(([, value]) => value < OLD_THRESHOLD_BELOW);
  if (!low.length) return undefined;
  const values = low.map(([key, value]) => `${key} ${value}`).join(" and ");
  return {
    text: `Skill hints: ${values} in ${file} ${low.length > 1 ? "are" : "is"} low. Since 0.4.0 the threshold is the share all skills together must reach (1 minus the chance of "none"), not a per-skill score, and a low value hints far more often and mostly wrongly (at 0.6, on about half of ordinary prompts). The defaults are ${DEFAULT_THRESHOLD} (your prompts) and ${DEFAULT_SUBAGENT_THRESHOLD} (subagents); remove the setting or raise it.`,
    level: "warning",
  };
}

/** A one-time warning that no lead model is known, so an answer from a fallback judge cannot be told apart. */
export function buildLeadModelNotice(file: string, agentDir: string, config: ExclusionConfig, lead: string | undefined): ConfigNotice | undefined {
  if (config.error !== undefined || lead !== undefined || !config.strictLeadModel) return undefined;
  return {
    text: `Skill hints: could not find which model is the judge (no judgeLeadModel in ${file} and no judge role under modelRoles in ${path.join(agentDir, "config.yml")}), so the check that discards answers from a fallback judge is off. Set judgeLeadModel to the judge model to turn it on.`,
    level: "warning",
  };
}
