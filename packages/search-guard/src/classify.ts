/**
 * Deterministic query classification for the search guard.
 *
 * A semantic query is a sentence: it carries function words ("a", "that",
 * "for", "with"). A keyword list carries none. The share of function words in
 * the query is therefore enough to tell the two apart without a judge model,
 * so the same query always gets the same answer.
 */

export type ToolProfile = "exa" | "web";

export type QueryClass =
  /** No usable query text. */
  | "empty"
  /** A search operator on a tool that does not support operators. */
  | "operator"
  /** A bag of keywords with (almost) no connecting words. */
  | "keyword_list"
  /** Too few words to judge. */
  | "short"
  /** Mostly non-English or non-Latin text, which the word list cannot score. */
  | "unscored"
  /** Some connecting words; allowed, logged for tuning. */
  | "borderline"
  /** Reads as a sentence. */
  | "semantic";

export interface Classification {
  class: QueryClass;
  /** Share of function words among the scored words (0-1). */
  ratio: number;
  /** Number of scored words, after operators are removed. */
  words: number;
  /** Search operators found in the query, as written. */
  operators: string[];
}

export interface ClassifyOptions {
  /** A query scoring below this share of function words is a keyword list. */
  ratioThreshold?: number;
  /** A query scoring at or above this share reads as a sentence. */
  semanticRatio?: number;
  /** Queries with fewer scored words than this are not judged. */
  minWords?: number;
}

export const DEFAULT_RATIO_THRESHOLD = 0.1;
export const DEFAULT_SEMANTIC_RATIO = 0.2;
export const DEFAULT_MIN_WORDS = 4;

const FUNCTION_WORDS = new Set(
  (
    "a an the that which who whom whose what when where why how " +
    "for from with without within into onto of to in on at by about as than then so such " +
    "is are was were be been being has have had do does did " +
    "can could should would will may might must not no " +
    "and or but if while because " +
    "their its his her your my our i we you they them it this these those there here " +
    "whether each any some all more most other also only just very actually really"
  ).split(" "),
);

/** `site:host` and friends, optionally negated with a leading `-`. */
const OPERATOR_RE = /(?<![\w-])-?(?:site|inurl|intitle|filetype|ext|related):\S+/gi;
/** Boolean connectives count as operators only in upper case ("TCP OR UDP" is rare; "cats or dogs" is prose). */
const BOOLEAN_RE = /(?<![\w-])(?:OR|AND|NOT)(?![\w-])/g;

/** Contraction endings, removed before a word is looked up. */
const CONTRACTION_RE = /(?:n't|'(?:s|re|ve|ll|d|m))$/;

/** Share of letters that must be ASCII for the English word list to apply. */
const MIN_ASCII_LETTER_SHARE = 0.8;

function asciiLetterShare(text: string): number {
  let letters = 0;
  let ascii = 0;
  for (const char of text) {
    if (!/\p{L}/u.test(char)) continue;
    letters++;
    if (char.charCodeAt(0) < 128) ascii++;
  }
  return letters === 0 ? 1 : ascii / letters;
}

export function classifyQuery(profile: ToolProfile, rawQuery: string, options: ClassifyOptions = {}): Classification {
  const ratioThreshold = options.ratioThreshold ?? DEFAULT_RATIO_THRESHOLD;
  const semanticRatio = Math.max(options.semanticRatio ?? DEFAULT_SEMANTIC_RATIO, ratioThreshold);
  const minWords = options.minWords ?? DEFAULT_MIN_WORDS;

  const query = rawQuery.trim();
  if (!query) return { class: "empty", ratio: 0, words: 0, operators: [] };

  const operators = query.match(OPERATOR_RE) ?? [];
  // Exa ranks by the meaning of the whole query; an operator is dead weight
  // there, and domain limits belong in `includeDomains`.
  if (profile === "exa" && operators.length) {
    return { class: "operator", ratio: 0, words: 0, operators };
  }

  // Operators are valid on web-search tools, so they are set aside and the
  // rest of the text is judged on its own. Quoted phrases keep their words.
  const text = query.replace(OPERATOR_RE, " ").replace(BOOLEAN_RE, " ");
  if (asciiLetterShare(text) < MIN_ASCII_LETTER_SHARE) {
    return { class: "unscored", ratio: 0, words: 0, operators };
  }
  const words = text
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[^a-z0-9'\- ]+/g, " ")
    .split(/\s+/)
    .map(word => word.replace(/^['-]+|['-]+$/g, ""))
    .filter(Boolean);
  if (words.length < minWords) return { class: "short", ratio: 0, words: words.length, operators };

  // "what's", "isn't" and "they're" are function words with a suffix attached.
  const functionWords = words.filter(word => FUNCTION_WORDS.has(word) || FUNCTION_WORDS.has(word.replace(CONTRACTION_RE, ""))).length;
  const ratio = functionWords / words.length;
  const rounded = Math.round(ratio * 100) / 100;
  if (ratio < ratioThreshold) return { class: "keyword_list", ratio: rounded, words: words.length, operators };
  if (ratio < semanticRatio) return { class: "borderline", ratio: rounded, words: words.length, operators };
  return { class: "semantic", ratio: rounded, words: words.length, operators };
}

function quote(query: string): string {
  const flat = query.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

/** The text an agent sees when its call is stopped. It says what to write instead, for that tool. */
export function teachingMessage(toolName: string, profile: ToolProfile, query: string, result: Classification): string {
  if (result.class === "empty") {
    return `Blocked ${toolName}: \`query\` is missing or empty. Write \`query\` as one or two full sentences describing the page you want to find.`;
  }
  if (result.class === "operator") {
    return [
      `Blocked ${toolName}: \`query\` contains the search operator \`${result.operators[0]}\`, which Exa does not use.`,
      `Your query: "${quote(query)}"`,
      "Exa is a neural search engine: it matches the meaning of a sentence that describes the ideal page. Remove the operator, put domain limits in `includeDomains` or `excludeDomains`, and write `query` as a full sentence.",
      'Instead of: "robot control dashboard for LLM agents site:github.com"',
      'Write: "A GitHub repository for a web-based robot cockpit built so an AI agent and a human can both watch and drive a physical robot", with `includeDomains: ["github.com"]`.',
    ].join("\n");
  }
  if (profile === "exa") {
    return [
      `Blocked ${toolName}: \`query\` is a keyword list (${result.words} words, almost no connecting words), not a semantic description.`,
      `Your query: "${quote(query)}"`,
      "Exa is a neural search engine: it matches the meaning of a sentence that describes the ideal page, and keyword lists return poor results. Rewrite `query` as one or two full sentences saying what the page is, who wrote it and what it contains. One information need per query.",
      'Instead of: "agentic robot cockpit ROS 2 MCP dashboard"',
      'Write: "A GitHub repository for a web-based robot cockpit built so an AI agent and a human can both watch and drive a physical robot"',
    ].join("\n");
  }
  return [
    `Blocked ${toolName}: \`query\` is a keyword list (${result.words} words, almost no connecting words), not a natural-language request.`,
    `Your query: "${quote(query)}"`,
    'This tool ranks pages by how well they answer a request written as a sentence. Rewrite `query` as a full sentence describing what you want to find. Operators such as `site:host`, "quoted phrases" and `-term` are fine next to the sentence. One information need per query.',
    'Instead of: "mobile robot web cockpit 3D lidar view camera teleop agent chat"',
    'Write: "A web dashboard that lets an AI agent and a human drive the same mobile robot, with live lidar and camera views"',
  ].join("\n");
}
