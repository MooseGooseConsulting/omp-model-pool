import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";

const THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max)$/i;

/**
 * The model set for the `judge` role: the `judge:` line under `modelRoles:` in OMP's config.yml. Only that line is
 * read, with no YAML parser, so a layout it does not recognise gives undefined and the caller treats the judge as unknown.
 */
export function parseJudgeRole(text: string): string | undefined {
  let inRoles = false;
  let childIndent: number | undefined;
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0) {
      inRoles = /^modelRoles\s*:\s*(?:#.*)?$/.test(raw);
      childIndent = undefined;
      continue;
    }
    if (!inRoles) continue;
    childIndent ??= indent;
    if (indent !== childIndent) continue;
    const match = /^\s*(["']?)judge\1\s*:\s*(.*)$/.exec(raw);
    if (!match) continue;
    let value = match[2]!.replace(/\s+#.*$/, "").trim();
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2]!;
    value = value.replace(THINKING_SUFFIX, "").trim();
    // A pool or an alias names no single model, so no served model could match it: treat the judge as unknown.
    if (!value.includes("/") || /^pool\//i.test(value)) return undefined;
    return value;
  }
  return undefined;
}

/** Reads the judge role from `<agentDir>/config.yml`; the file is read again only when it changes. */
export function createJudgeRoleReader(agentDir: string): () => string | undefined {
  const file = path.join(agentDir, "config.yml");
  let cached: { mtimeMs: number; size: number; role: string | undefined } | undefined;
  return () => {
    try {
      const { mtimeMs, size } = statSync(file);
      if (cached?.mtimeMs === mtimeMs && cached.size === size) return cached.role;
      cached = { mtimeMs, size, role: parseJudgeRole(readFileSync(file, "utf8")) };
      return cached.role;
    } catch {
      cached = undefined;
      return undefined;
    }
  };
}
