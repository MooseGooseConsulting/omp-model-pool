import type { CustomMessage, ExtensionRows, ExtensionTheme, HintSkillDetail } from "./host.js";
import { formatPercent } from "./judge.js";

export function shortModelName(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

/** Terminal display cell width for a single Unicode code point (handles CJK & wide symbols). */
function charWidth(cp: number): number {
  if (cp === 0 || (cp >= 0x0300 && cp <= 0x036f)) return 0;
  if (
    cp >= 0x1100 && (
      cp <= 0x115f ||
      cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    )
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += charWidth(ch.codePointAt(0) ?? 0);
  return width;
}

function truncateWidth(text: string, maxCells: number): string {
  const clean = text.trim().replace(/\s+/g, " ");
  if (maxCells <= 0) return "";
  if (displayWidth(clean) <= maxCells) return clean;
  if (maxCells === 1) return "…";
  let out = "";
  let cells = 0;
  for (const ch of clean) {
    const w = charWidth(ch.codePointAt(0) ?? 0);
    if (cells + w > maxCells - 1) break;
    out += ch;
    cells += w;
  }
  return `${out.trimEnd()}…`;
}

function wrapPlain(text: string, maxCells: number): string[] {
  const clean = text.trim().replace(/\s+/g, " ");
  if (!clean) return [];
  const limit = Math.max(8, maxCells);
  if (displayWidth(clean) <= limit) return [clean];
  const lines: string[] = [];
  let line = "";
  let lineCells = 0;
  for (const word of clean.split(" ")) {
    const wordCells = displayWidth(word);
    if (!line) {
      if (wordCells <= limit) {
        line = word;
        lineCells = wordCells;
      } else {
        // Hard-split an unspaced or CJK run by display cells.
        for (const ch of word) {
          const w = charWidth(ch.codePointAt(0) ?? 0);
          if (lineCells + w > limit && line) {
            lines.push(line);
            line = "";
            lineCells = 0;
          }
          line += ch;
          lineCells += w;
        }
      }
      continue;
    }
    if (lineCells + 1 + wordCells <= limit) {
      line += ` ${word}`;
      lineCells += 1 + wordCells;
    } else {
      lines.push(line);
      line = "";
      lineCells = 0;
      if (wordCells <= limit) {
        line = word;
        lineCells = wordCells;
      } else {
        for (const ch of word) {
          const w = charWidth(ch.codePointAt(0) ?? 0);
          if (lineCells + w > limit && line) {
            lines.push(line);
            line = "";
            lineCells = 0;
          }
          line += ch;
          lineCells += w;
        }
      }
    }
  }
  if (line) lines.push(line);
  return lines;
}

function scoreColor(p: number, noneP: number | undefined): string {
  // Under choice routing, low "none" means the judge is confident a skill applies even when split across 2 skills.
  if (p >= 0.85 || (noneP !== undefined && noneP <= 0.1)) return "success";
  return "warning";
}

function renderHeader(
  width: number,
  expanded: boolean,
  judgeModel: string | undefined,
  noneP: number | undefined,
  theme: ExtensionTheme,
): string {
  const labelPlain = "skill-hint";
  const label = theme.fg("customMessageLabel", theme.bold(labelPlain));
  let used = displayWidth(labelPlain);
  const parts = [label];

  const nonePlain = expanded && typeof noneP === "number" ? `none ${formatPercent(noneP)}` : undefined;
  const noneReserved = nonePlain ? 3 + displayWidth(nonePlain) : 0;

  if (judgeModel) {
    const fullModel = expanded ? judgeModel : shortModelName(judgeModel);
    const available = width - used - 3 - noneReserved;
    if (available >= 6) {
      const fitted = displayWidth(fullModel) <= available
        ? fullModel
        : displayWidth(shortModelName(judgeModel)) <= available
          ? shortModelName(judgeModel)
          : truncateWidth(shortModelName(judgeModel), available);
      parts.push(theme.fg("muted", fitted));
      used += 3 + displayWidth(fitted);
    }
  }

  if (nonePlain && used + 3 + displayWidth(nonePlain) <= width) {
    parts.push(theme.fg("dim", nonePlain));
  }
  return parts.join(theme.fg("dim", " · "));
}

function renderSkillCompact(skill: HintSkillDetail, noneP: number | undefined, width: number, theme: ExtensionTheme): string {
  const pct = typeof skill.p === "number" ? formatPercent(skill.p) : undefined;
  const pctReserve = pct !== undefined ? 1 + displayWidth(pct) : 0;
  const maxName = Math.max(4, width - 2 - pctReserve);
  const fittedName = truncateWidth(skill.name, maxName);
  const coloredName = theme.fg("accent", theme.bold(fittedName));
  const coloredPct = pct !== undefined && typeof skill.p === "number"
    ? ` ${theme.fg(scoreColor(skill.p, noneP), pct)}`
    : "";
  const prefixCells = 2 + displayWidth(fittedName) + pctReserve;
  const desc = skill.description?.trim();
  if (!desc) return `  ${coloredName}${coloredPct}`;
  const remaining = width - prefixCells - 3; // " — "
  if (remaining < 8) return `  ${coloredName}${coloredPct}`;
  return `  ${coloredName}${coloredPct} ${theme.fg("dim", "—")} ${theme.fg("muted", truncateWidth(desc, remaining))}`;
}

function renderSkillExpanded(skill: HintSkillDetail, noneP: number | undefined, width: number, theme: ExtensionTheme): string[] {
  const pct = typeof skill.p === "number" ? formatPercent(skill.p) : undefined;
  const pctReserve = pct !== undefined ? 1 + displayWidth(pct) : 0;
  const maxName = Math.max(4, width - 2 - pctReserve);
  const fittedName = truncateWidth(skill.name, maxName);
  const coloredName = theme.fg("accent", theme.bold(fittedName));
  const coloredPct = pct !== undefined && typeof skill.p === "number"
    ? ` ${theme.fg(scoreColor(skill.p, noneP), pct)}`
    : "";
  const used = 2 + displayWidth(fittedName) + pctReserve;
  const refPlain = `skill://${skill.name}`;
  let titleRow = `  ${coloredName}${coloredPct}`;
  if (used + 3 + displayWidth(refPlain) <= width) {
    titleRow += ` ${theme.fg("dim", "·")} ${theme.fg("dim", refPlain)}`;
  }
  const rows = [titleRow];
  const desc = skill.description?.trim();
  if (desc) {
    for (const line of wrapPlain(desc, Math.max(12, width - 4))) {
      rows.push(`    ${theme.fg("muted", line)}`);
    }
  }
  return rows;
}

export function renderSkillHint(
  message: { customType: string; content: string; details?: CustomMessage["details"] },
  options: { expanded: boolean },
  theme: ExtensionTheme,
): ExtensionRows | undefined {
  const skills = message.details?.skills;
  if (!Array.isArray(skills) || skills.length === 0) return undefined;
  const judgeModel = message.details?.judgeModel;
  const noneP = message.details?.noneP;

  return {
    // Always return false: renderSkillHint emits multiple unbordered rows (header + 1-3 skills),
    // whereas OMP's compact flag packs single-row outputs flush with zero blank separator.
    isTranscriptBlockCompact: () => false,
    render(width: number): readonly string[] {
      const effectiveWidth = Math.max(24, width);
      const rows = [renderHeader(effectiveWidth, options.expanded, judgeModel, noneP, theme)];
      for (const skill of skills) {
        if (options.expanded) rows.push(...renderSkillExpanded(skill, noneP, effectiveWidth, theme));
        else rows.push(renderSkillCompact(skill, noneP, effectiveWidth, theme));
      }
      return rows;
    },
  };
}
