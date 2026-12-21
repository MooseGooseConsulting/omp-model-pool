import assert from "node:assert/strict";
import test from "node:test";
import { displayWidth, renderSkillHint } from "../dist/render.js";

// Use realistic ANSI SGR wrappers so width checks prove ANSI sequences don't affect visible cells.
const ansiTheme = {
  fg(color, text) {
    return `\x1b[38;5;${color.length}m${text}\x1b[0m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[22m`;
  },
};

const stripAnsi = text => text.replace(/\x1b\[[0-9;]*m/g, "");

test("renderSkillHint returns undefined when skills are missing or empty", () => {
  assert.equal(renderSkillHint({ customType: "skill-hint", content: "x" }, { expanded: false }, ansiTheme), undefined);
  assert.equal(renderSkillHint({ customType: "skill-hint", content: "x", details: { skills: [] } }, { expanded: false }, ansiTheme), undefined);
});

test("every collapsed and expanded row fits width strictly, including headers and CJK wide characters", () => {
  const message = {
    customType: "skill-hint",
    content: "Optional skill pointers...",
    details: {
      judgeModel: "cloudflare-workers-ai/@cf/cloudflare/clef-flash",
      noneP: 0.06,
      skills: [
        { name: "firecrawl-research", ref: "skill://firecrawl-research", p: 0.48, description: "Use Firecrawl to search and scrape primary docs thoroughly." },
        { name: "要約-summary", ref: "skill://要約-summary", p: 0.44, description: "日本語の長文ドキュメントを簡潔に要約するスキルです。" },
      ],
    },
  };

  for (const expanded of [false, true]) {
    const view = renderSkillHint(message, { expanded }, ansiTheme);
    assert.ok(view);
    // Collapsed is one inline row that OMP packs tightly; expanded is a multi-row card.
    assert.equal(view.isTranscriptBlockCompact(), !expanded);
    for (const width of [32, 48, 80, 120]) {
      const rows = view.render(width);
      if (expanded) assert.ok(rows.length >= 3);
      else assert.equal(rows.length, 1);
      for (const row of rows) {
        const plain = stripAnsi(row);
        assert.ok(displayWidth(plain) <= width, `expanded=${expanded} width=${width} overflowed (${displayWidth(plain)}): "${plain}"`);
      }
    }
  }

  // Narrower than the layout's minimum: every row is still cut to the width given.
  for (const expanded of [false, true]) {
    for (const width of [8, 20, 23]) {
      for (const row of renderSkillHint(message, { expanded }, ansiTheme).render(width)) {
        assert.ok(displayWidth(row) <= width, `expanded=${expanded} width=${width} overflowed: "${row}"`);
      }
    }
  }

  // Verify expected content at normal width (80 cols)
  const collapsed = renderSkillHint(message, { expanded: false }, ansiTheme).render(80).map(stripAnsi);
  assert.deepEqual(collapsed, ["skill-hint · clef-flash · firecrawl-research 48%, 要約-summary 44% (none 6%)"]);

  const expanded = renderSkillHint(message, { expanded: true }, ansiTheme).render(80).map(stripAnsi);
  assert.equal(expanded[0], "skill-hint · cloudflare-workers-ai/@cf/cloudflare/clef-flash · none 6%");
  assert.equal(expanded[1], "  firecrawl-research 48% · skill://firecrawl-research");
});
