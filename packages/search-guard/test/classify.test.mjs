import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { classifyQuery, teachingMessage } from "../dist/classify.js";

const profiles = {
  mcp__exa_web_search_exa: "exa",
  mcp__exa_web_search_advanced_exa: "exa",
  mcp__firecrawl_search: "web",
  mcp__firecrawl_developer_search: "web",
  mcp__tavily_search: "web",
};

// Queries agents really sent, with the class each must keep getting.
const logged = JSON.parse(readFileSync(new URL("./fixtures/logged-queries.json", import.meta.url), "utf8"));

test("every logged query keeps its recorded class", () => {
  for (const { tool, query, class: expected } of logged) {
    assert.equal(classifyQuery(profiles[tool], query).class, expected, query);
  }
});

test("the logged set splits into keyword lists that stop and sentences that pass", () => {
  const counts = Object.create(null);
  for (const { class: name } of logged) counts[name] = (counts[name] ?? 0) + 1;
  assert.deepEqual({ ...counts }, { keyword_list: 14, borderline: 9, semantic: 48 });
});

test("a keyword list has no connecting words; a sentence does", () => {
  assert.equal(classifyQuery("exa", "agentic robot cockpit ROS 2 MCP dashboard").class, "keyword_list");
  const sentence = classifyQuery("exa", "A GitHub repository for a web-based robot cockpit built so an AI agent and a human can both watch and drive a physical robot");
  assert.equal(sentence.class, "semantic");
  assert.ok(sentence.ratio >= 0.2);
});

test("operators are valid on web-search tools and are set aside before scoring", () => {
  const allowed = classifyQuery("web", "AI agent controlling a mobile robot from a web dashboard site:reddit.com");
  assert.equal(allowed.class, "semantic");
  assert.deepEqual(allowed.operators, ["site:reddit.com"]);
  assert.equal(classifyQuery("web", "robot cockpit lidar teleop dashboard site:github.com -site:reddit.com").class, "keyword_list");
  // A boolean chain is still a keyword list once its connectives are removed.
  assert.equal(classifyQuery("web", '("System One" OR "typed decisions") (benchmark OR leaderboard OR dataset)').class, "keyword_list");
});

test("Exa takes no search operators, in any letter case", () => {
  for (const query of ["robot dashboards for AI agents site:github.com", "a guide to hooks SITE:docs.example.com", "what is new in the release Filetype:pdf"]) {
    assert.equal(classifyQuery("exa", query).class, "operator", query);
  }
  // A word that merely ends in an operator name is not an operator.
  assert.equal(classifyQuery("exa", "the website: what does it say about pricing for teams").class, "semantic");
});

test("empty, short and non-English queries are not judged as keyword lists", () => {
  assert.equal(classifyQuery("exa", "   ").class, "empty");
  assert.equal(classifyQuery("web", "OpenAI pricing").class, "short");
  assert.equal(classifyQuery("exa", "人工智能 机器人 控制 仪表板 开源 项目").class, "unscored");
  assert.equal(classifyQuery("web", "TCP OR UDP").class, "short");
});

test("thresholds are configurable", () => {
  const query = "robot control dashboard for LLM agents";
  assert.equal(classifyQuery("web", query).class, "borderline");
  assert.equal(classifyQuery("web", query, { ratioThreshold: 0.2 }).class, "keyword_list");
  assert.equal(classifyQuery("web", "robot cockpit dashboard", { minWords: 3 }).class, "keyword_list");
});

test("the message names the tool, quotes the query and shows a rewrite for that tool", () => {
  const query = "Foxglove MCP server official AI agent integration Foxglove extension LLM";
  const exa = teachingMessage("mcp__exa_web_search_exa", "exa", query, classifyQuery("exa", query));
  assert.match(exa, /^Blocked mcp__exa_web_search_exa: `query` is a keyword list/);
  assert.ok(exa.includes(`Your query: "${query}"`));
  assert.match(exa, /Instead of: .*\nWrite: /);
  assert.doesNotMatch(exa, /web_search \(SearXNG\)/);

  const web = teachingMessage("mcp__firecrawl_search", "web", query, classifyQuery("web", query));
  assert.match(web, /`site:host`.*are fine/);

  const operatorQuery = "robot dashboards for AI agents site:github.com";
  const operator = teachingMessage("mcp__exa_web_search_exa", "exa", operatorQuery, classifyQuery("exa", operatorQuery));
  assert.match(operator, /search operator `site:github\.com`/);
  assert.match(operator, /includeDomains/);

  const long = `${"keyword ".repeat(80)}end`;
  assert.ok(teachingMessage("mcp__tavily_search", "web", long, classifyQuery("web", long)).includes("…"));
});

test("contractions count as the function words they contain", () => {
  for (const query of ["What's Kubernetes' biggest architectural tradeoff?", "What’s Kubernetes’ biggest architectural tradeoff?", "Why isn't Postgres logical replication keeping up?"]) {
    assert.notEqual(classifyQuery("exa", query).class, "keyword_list", query);
  }
  // A possessive on a keyword does not turn a keyword list into a sentence.
  assert.equal(classifyQuery("exa", "Kubernetes' scheduler architecture tradeoffs benchmark").class, "keyword_list");
});
