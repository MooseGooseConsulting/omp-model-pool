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
  if (p >= 0.7 || (noneP !== undefined && noneP <= 0.15)) return "success";
  return "warning";
}

function formatSkillToken(skill: HintSkillDetail, noneP: number | undefined, theme: ExtensionTheme): { plain: string; styled: string } {
  const pct = typeof skill.p === "number" ? formatPercent(skill.p) : undefined;
  const plain = pct !== undefined ? `${skill.name} ${pct}` : skill.name;
  const styledName = theme.fg("accent", theme.bold(skill.name));
  const styledPct = pct !== undefined && typeof skill.p === "number"
    ? ` ${theme.fg(scoreColor(skill.p, noneP), pct)}`
    : "";
  return { plain, styled: `${styledName}${styledPct}` };
}

/**
 * Single-row inline compact rendering for the transcript:
 *   skill-hint · clef-flash · code-review 88% (none 9%)
 * Gracefully drops optional suffixes on narrow terminals so it never overflows `width`.
 */
function renderInlineCompact(
  skills: readonly HintSkillDetail[],
  width: number,
  judgeModel: string | undefined,
  noneP: number | undefined,
  theme: ExtensionTheme,
): string {
  const sep = theme.fg("dim", " · ");
  const labelPlain = "skill-hint";
  const labelStyled = theme.fg("customMessageLabel", theme.bold(labelPlain));
  const modelPlain = judgeModel ? shortModelName(judgeModel) : undefined;
  const nonePlain = typeof noneP === "number" ? `(none ${formatPercent(noneP)})` : undefined;

  const parts: string[] = [labelStyled];
  let used = displayWidth(labelPlain);

  // Reserve space for at least one skill token; include judge model when there's comfortable room.
  if (modelPlain && used + 3 + displayWidth(modelPlain) + 14 <= width) {
    parts.push(theme.fg("muted", modelPlain));
    used += 3 + displayWidth(modelPlain);
  }

  const remainingForSkills = width - used - 3; // " · "
  if (remainingForSkills <= 2) return truncateWidth(labelPlain, width);

  const tokens = skills.map(skill => formatSkillToken(skill, noneP, theme));
  const noneCells = nonePlain ? 1 + displayWidth(nonePlain) : 0;

  // Try fitting all skills (plus optional "(none X%)"), falling back to fewer skills or truncating the first skill.
  let chosen: typeof tokens = [];
  let chosenCells = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const add = (i === 0 ? 0 : 2) + displayWidth(tok.plain);
    const moreCount = tokens.length - (i + 1);
    const moreReserve = moreCount > 0 ? displayWidth(` +${moreCount}`) : 0;
    if (chosenCells + add + moreReserve <= remainingForSkills) {
      chosen.push(tok);
      chosenCells += add;
    } else {
      break;
    }
  }

  let skillSectionStyled: string;
  let skillSectionCells: number;
  if (chosen.length === 0) {
    // Even the first skill didn't fit raw; truncate its name while keeping its % if possible.
    const first = skills[0]!;
    const pct = typeof first.p === "number" ? formatPercent(first.p) : undefined;
    const pctReserve = pct ? 1 + displayWidth(pct) : 0;
    const maxName = Math.max(1, remainingForSkills - pctReserve);
    const fittedName = truncateWidth(first.name, maxName);
    const styledName = theme.fg("accent", theme.bold(fittedName));
    const styledPct = pct && typeof first.p === "number" && displayWidth(fittedName) + pctReserve <= remainingForSkills
      ? ` ${theme.fg(scoreColor(first.p, noneP), pct)}`
      : "";
    skillSectionStyled = `${styledName}${styledPct}`;
    skillSectionCells = displayWidth(fittedName) + (styledPct ? pctReserve : 0);
  } else {
    skillSectionStyled = chosen.map(t => t.styled).join(theme.fg("dim", ", "));
    skillSectionCells = chosenCells;
    const dropped = tokens.length - chosen.length;
    if (dropped > 0) {
      const more = ` +${dropped}`;
      if (skillSectionCells + displayWidth(more) <= remainingForSkills) {
        skillSectionStyled += theme.fg("dim", more);
        skillSectionCells += displayWidth(more);
      }
    }
  }

  if (nonePlain && skillSectionCells + noneCells <= remainingForSkills) {
    skillSectionStyled += ` ${theme.fg("dim", nonePlain)}`;
  }

  parts.push(skillSectionStyled);
  return parts.join(sep);
}

function renderExpandedHeader(
  width: number,
  judgeModel: string | undefined,
  noneP: number | undefined,
  theme: ExtensionTheme,
): string {
  const labelPlain = "skill-hint";
  const label = theme.fg("customMessageLabel", theme.bold(labelPlain));
  let used = displayWidth(labelPlain);
  const parts = [label];

  const nonePlain = typeof noneP === "number" ? `none ${formatPercent(noneP)}` : undefined;
  const noneReserved = nonePlain ? 3 + displayWidth(nonePlain) : 0;

  if (judgeModel) {
    const available = width - used - 3 - noneReserved;
    if (available >= 6) {
      const fitted = displayWidth(judgeModel) <= available
        ? judgeModel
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
    // Collapsed renders a single inline row so OMP packs it tightly as a transient indicator;
    // expanded renders a multi-row card with full provider/model, skill:// refs, and descriptions.
    isTranscriptBlockCompact: () => !options.expanded,
    render(width: number): readonly string[] {
      // The layout needs 24 cells. In anything narrower, lay out at 24 and cut each row, unstyled, to fit.
      const effectiveWidth = Math.max(24, width);
      const fit = (rows: string[]) => width >= 24 ? rows : rows.map(row => truncateWidth(row.replace(/\x1b\[[0-9;]*m/g, ""), Math.max(1, width)));
      if (!options.expanded) {
        return fit([renderInlineCompact(skills, effectiveWidth, judgeModel, noneP, theme)]);
      }
      const rows = [renderExpandedHeader(effectiveWidth, judgeModel, noneP, theme)];
      for (const skill of skills) {
        rows.push(...renderSkillExpanded(skill, noneP, effectiveWidth, theme));
      }
      return fit(rows);
    },
  };
}
