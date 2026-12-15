/**
 * Deterministic query classification for the search guard.
 *
 * A semantic query is a sentence: it carries function words ("a", "that",
 * "for", "with"). A keyword list carries none. The share of function words in
 * the query is therefore enough to tell the two apart without a judge model,
 * so the same query always gets the same answer.
 *
 * The cut-offs were checked against 1,017 real agent queries labelled by
 * independent models (see ../tuning/README.md). Three findings shaped the
 * rule: queries between the two ratios deserve a note rather than silence, a
 * keyword string of four or five words is as often an exact lookup as a lazy
 * query, and a quoted phrase on a web-search tool asks for exact words.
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
  /** Partly a keyword list; allowed, and the agent gets a note on how to write the next one. */
  | "borderline"
  /** Reads as a sentence. */
  | "semantic";

/** Why a `borderline` query gets a note. */
export type NoteReason =
  /** Some connecting words, but too few for a sentence. */
  | "few_connecting_words"
  /** A sentence with a run of unconnected terms tacked on the end. */
  | "keyword_tail"
  /** Four or five terms and no connecting words: a keyword list or an exact lookup. */
  | "short_keyword_string"
  /** Quoted terms joined by OR/AND with too little else to judge. */
  | "boolean_chain";

export interface Classification {
  class: QueryClass;
  /** Set when `class` is `borderline`. */
  note?: NoteReason;
  /** The trailing run of unconnected terms, when `note` is `keyword_tail`. */
  tail?: string;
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
  /** A keyword list with fewer scored words than this gets a note instead of being stopped. */
  blockMinWords?: number;
  /** A sentence that ends in at least this many unconnected terms gets a note. */
  tailWords?: number;
}

export const DEFAULT_RATIO_THRESHOLD = 0.1;
export const DEFAULT_SEMANTIC_RATIO = 0.2;
export const DEFAULT_MIN_WORDS = 4;
export const DEFAULT_BLOCK_MIN_WORDS = 6;
export const DEFAULT_TAIL_WORDS = 7;

const FUNCTION_WORDS = new Set(
  (
    "a an the that which who whom whose what when where why how " +
    "for from with without within into onto of to in on at by about as than then so such " +
    "is are was were be been being has have had do does did " +
    "can could should would will may might must not no cannot can't won't shan't ain't " +
    "and or but if while because " +
    "their its his her your my our i we you they them it this these those there here " +
    "whether each any some all more most other also only just very actually really"
  ).split(" "),
);

/** `site:host` and friends, optionally negated with a leading `-`. */
const OPERATOR_RE = /(?<![\w-])-?(?:site|inurl|intitle|filetype|ext|related):\S+/gi;
/** Boolean connectives count as operators only in upper case ("TCP OR UDP" is rare; "cats or dogs" is prose). */
const BOOLEAN_RE = /(?<![\w-])(?:OR|AND|NOT)(?![\w-])/g;

/** A "quoted phrase", straight or curly. */
const QUOTED_RE = /"[^"]*"|\u201c[^\u201d]*\u201d/g;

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
  const blockMinWords = Math.max(options.blockMinWords ?? DEFAULT_BLOCK_MIN_WORDS, minWords);
  const tailWords = options.tailWords ?? DEFAULT_TAIL_WORDS;

  const query = rawQuery.trim();
  if (!query) return { class: "empty", ratio: 0, words: 0, operators: [] };

  const operators = query.match(OPERATOR_RE) ?? [];
  // Exa ranks by the meaning of the whole query; an operator is dead weight
  // there, and domain limits belong in `includeDomains`.
  if (profile === "exa" && operators.length) {
    return { class: "operator", ratio: 0, words: 0, operators };
  }

  // Operators are valid on web-search tools, so they are set aside and the
  // rest of the text is judged on its own. A quoted phrase is an operator there
  // too: it asks for those exact words. Exa has no such operator, so on Exa a
  // quoted phrase keeps its words.
  const quotedTerms = profile === "web" ? (query.match(QUOTED_RE) ?? []).filter(term => /[\p{L}\p{N}]/u.test(term)).length : 0;
  const unquoted = profile === "web" ? query.replace(QUOTED_RE, " ") : query;
  const booleans = (unquoted.match(BOOLEAN_RE) ?? []).length;
  const text = unquoted.replace(OPERATOR_RE, " ").replace(BOOLEAN_RE, " ");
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
  if (words.length < minWords) {
    // Two or more quoted terms joined by OR/AND are a keyword chain, however few words are left to score.
    if (booleans > 0 && quotedTerms >= 2) {
      return { class: "borderline", note: "boolean_chain", ratio: 0, words: words.length, operators };
    }
    return { class: "short", ratio: 0, words: words.length, operators };
  }

  // "what's", "isn't" and "they're" are function words with a suffix attached.
  const isFunctionWord = words.map(word => FUNCTION_WORDS.has(word) || FUNCTION_WORDS.has(word.replace(CONTRACTION_RE, "")));
  const ratio = isFunctionWord.filter(Boolean).length / words.length;
  const scored = { ratio: Math.round(ratio * 100) / 100, words: words.length, operators };
  if (ratio < ratioThreshold) {
    // Four or five bare terms are as often an exact lookup (a name, an error
    // string, an identifier) as a lazy query, so they get a note, not a stop.
    if (words.length < blockMinWords) return { class: "borderline", note: "short_keyword_string", ...scored };
    return { class: "keyword_list", ...scored };
  }
  if (ratio < semanticRatio) return { class: "borderline", note: "few_connecting_words", ...scored };
  // A sentence followed by a pile of extra terms: "how to tune autovacuum
  // postgres 16 performance benchmarks pg_repack bloat".
  const tailStart = isFunctionWord.lastIndexOf(true) + 1;
  if (words.length - tailStart >= tailWords) {
    return { class: "borderline", note: "keyword_tail", tail: words.slice(tailStart).join(" "), ...scored };
  }
  return { class: "semantic", ...scored };
}

/**
 * The query as it is echoed back to the agent. The text was written by a model
 * and may carry words from a web page, and a note is delivered with more
 * authority than a tool result. So the echo cannot end its own quotation:
 * quote marks and backticks become apostrophes and control characters spaces.
 */
function quote(query: string): string {
  const flat = query
    .replace(/["\u201c\u201d\u201e\u00ab\u00bb`]/g, "'")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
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

/**
 * The text an agent sees next to the result of a call that ran but was partly
 * a keyword list. It is advice for the next query, not a reason to repeat this one.
 */
export function noteMessage(toolName: string, profile: ToolProfile, query: string, result: Classification): string {
  const why =
    result.note === "keyword_tail"
      ? `it ends in a run of unconnected terms: "${quote(result.tail ?? "")}"`
      : result.note === "short_keyword_string"
        ? `${result.words} terms with no connecting words`
        : result.note === "boolean_chain"
          ? "quoted terms joined by OR/AND"
          : `${result.words} words, few connecting words`;
  const lookup =
    result.note === "short_keyword_string" || result.note === "boolean_chain"
      ? " If it is an exact lookup of a name, an identifier or an error message, it is fine as it is."
      : "";
  const engine =
    profile === "exa"
      ? "Exa is a neural search engine: it matches the meaning of a sentence that describes the ideal page. Put domain limits in `includeDomains`, not in the query."
      : 'This tool ranks pages by how well they answer a request written as a sentence. Operators such as `site:host` and "quoted phrases" are fine next to the sentence.';
  return [
    `Search guard note on ${toolName}: the call ran, but \`query\` reads partly as a keyword list (${why}).${lookup}`,
    `Your query: "${quote(query)}"`,
    `${engine} From now on, write each query for this tool as one or two full sentences that say what kind of page you want and what it should contain, with the loose terms worked into the sentence instead of listed. A plain keyword list is stopped before it runs.`,
    'Instead of: "ROS 2 MCP server with built-in web UI visualization for AI agents controlling real robots 2026"',
    'Write: "An open-source MCP server for ROS 2 that comes with a web interface for watching an AI agent control a real robot"',
    "Do not repeat this search only to rephrase it.",
  ].join("\n");
}

/** The text an agent sees when a query that would be stopped was let through because it had already been stopped twice. */
export function afterLimitMessage(toolName: string, profile: ToolProfile, result: Classification): string {
  if (result.class === "operator") {
    return `Search guard note on ${toolName}: this call ran with the search operator \`${quote(result.operators[0] ?? "")}\` in \`query\` because it had already been stopped twice. Exa does not use search operators. Put domain limits in \`includeDomains\` or \`excludeDomains\` and write the next query as a full sentence describing the page you want.`;
  }
  const engine =
    profile === "exa"
      ? "Exa matches the meaning of a sentence that describes the ideal page, so a keyword list returns weaker results."
      : "This tool ranks pages by how well they answer a request written as a sentence, so a keyword list returns weaker results.";
  return `Search guard note on ${toolName}: this call ran with a keyword-list \`query\` because it had already been stopped twice. ${engine} Write your next query as one or two full sentences describing the page you want.`;
}
