import type { Candidate } from "./candidates.js";

// Classic BM25 shortlist: name tokens count NAME_WEIGHT times so a skill whose
// name matches the prompt outranks one that only mentions the term in passing.
// An exact (normalized) skill-name mention in the query is boosted decisively
// so the named skill always survives the shortlist. When nothing overlaps the
// query at all, every candidate is kept and the judge decides semantically.
const K1 = 1.2;
const B = 0.75;
const NAME_WEIGHT = 3;
const EXACT_MENTION_BOOST = 1000;

const ALPHANUMERIC = /[\p{L}\p{N}]/u;
const UPPERCASE = /\p{Lu}/u;
const LOWERCASE = /\p{Ll}/u;
const DIGIT = /\p{N}/u;
// Scripts written without spaces between words. A run of them is indexed as
// overlapping character pairs, so a name inside a longer phrase still matches.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function singular(token: string): string {
  // Strip a trailing plural "s" only where it cannot mangle common endings:
  // "business" (ss), "status" (us) and "this" (is) keep their final s, and
  // "news" is a mass noun, not the plural of "new" — reducing it would give a
  // news skill the exact-name boost for prompts about something new.
  if (
    token.length > 3 &&
    token.endsWith("s") &&
    !token.endsWith("ss") &&
    !token.endsWith("us") &&
    !token.endsWith("is") &&
    token !== "news"
  ) {
    return token.slice(0, -1);
  }
  return token;
}

function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const chars = Array.from(text);
  let current: string[] = [];
  let pluralAcronym = false;
  const flush = (): void => {
    if (current.length) {
      const raw = current.join("").toLowerCase();
      tokens.push(pluralAcronym && raw.endsWith("s") ? raw.slice(0, -1) : singular(raw));
    }
    current = [];
    pluralAcronym = false;
  };
  let unspaced: string[] = [];
  const flushUnspaced = (): void => {
    if (unspaced.length === 1) tokens.push(unspaced[0] as string);
    for (let j = 0; j + 1 < unspaced.length; j++) tokens.push(`${unspaced[j]}${unspaced[j + 1]}`);
    unspaced = [];
  };
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] as string;
    if (UNSPACED.test(ch)) {
      flush();
      unspaced.push(ch);
      continue;
    }
    flushUnspaced();
    if (!ALPHANUMERIC.test(ch)) {
      flush();
      continue;
    }
    if (current.length && UPPERCASE.test(ch)) {
      const prev = current[current.length - 1] as string;
      const next = chars[i + 1];
      const acronymBoundary = UPPERCASE.test(prev) && next !== undefined && LOWERCASE.test(next);
      // A trailing lowercase "s" pluralizes the acronym ("PDFs", "URLs"): keep
      // it attached so flush can strip it, instead of splitting "PDFs" into
      // "pd" + "fs", which can never match "pdf".
      const afterNext = chars[i + 2];
      const pluralSuffix =
        acronymBoundary && next === "s" && (afterNext === undefined || !ALPHANUMERIC.test(afterNext));
      if (pluralSuffix) {
        pluralAcronym = true;
      } else if (LOWERCASE.test(prev) || DIGIT.test(prev) || acronymBoundary) flush();
    }
    current.push(ch);
  }
  flush();
  flushUnspaced();
  return tokens;
}

/**
 * Whether the query names the skill. Token boundaries can differ between the
 * two spellings ("OpenAI" splits into "open" + "ai", the skill name "openai"
 * does not), so consecutive query tokens are compared run together.
 */
function mentionsName(queryTokens: readonly string[], nameTokens: readonly string[]): boolean {
  const name = nameTokens.join("");
  if (!name) return false;
  for (let start = 0; start < queryTokens.length; start++) {
    let joined = "";
    for (let end = start; end < queryTokens.length && joined.length < name.length; end++) {
      joined += queryTokens[end];
      if (!name.startsWith(joined)) break;
      if (joined === name) return true;
    }
  }
  return false;
}

export function prefilterCandidates(
  query: string,
  candidates: readonly Candidate[],
  limit: number,
): { kept: Candidate[]; scores: { skill: Candidate; score: number }[] } {
  const queryTokens = tokenize(query);
  const queryTerms = [...new Set(queryTokens)];

  const documents = candidates.map(candidate => {
    const nameTokens = tokenize(candidate.name);
    const counts = new Map<string, number>();
    for (const token of nameTokens) counts.set(token, (counts.get(token) ?? 0) + NAME_WEIGHT);
    let length = nameTokens.length * NAME_WEIGHT;
    for (const token of tokenize(candidate.description)) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
      length++;
    }
    return { counts, length, nameTokens };
  });

  const documentFrequency = new Map<string, number>();
  for (const { counts } of documents) {
    for (const term of counts.keys()) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
  }
  const totalLength = documents.reduce((sum, { length }) => sum + length, 0);
  const averageLength = candidates.length ? totalLength / candidates.length : 0;

  const inverseDocumentFrequency = new Map<string, number>();
  let inverseDocumentFrequencySum = 0;
  for (const term of queryTerms) {
    const frequency = documentFrequency.get(term);
    if (frequency !== undefined) {
      const idf = Math.log(1 + (candidates.length - frequency + 0.5) / (frequency + 0.5));
      inverseDocumentFrequency.set(term, idf);
      inverseDocumentFrequencySum += idf;
    }
  }
  // No document's BM25 can reach (K1 + 1) * sum(idf): each term's tf factor is
  // strictly below K1 + 1. A boost above that bound is decisive at any query size.
  const mentionBoost = Math.max(EXACT_MENTION_BOOST, (K1 + 1) * inverseDocumentFrequencySum + 1);

  const ranked = candidates.map((skill, index) => {
    const document = documents[index] as (typeof documents)[number];
    let score = 0;
    for (const [term, idf] of inverseDocumentFrequency) {
      const frequency = document.counts.get(term);
      if (frequency !== undefined) {
        const lengthNorm = averageLength > 0 ? document.length / averageLength : 1;
        score += idf * (frequency * (K1 + 1)) / (frequency + K1 * (1 - B + B * lengthNorm));
      }
    }
    if (mentionsName(queryTokens, document.nameTokens)) score += mentionBoost;
    return { skill, score, index };
  });
  const scores = ranked
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ skill, score }) => ({ skill, score }));

  let kept: Candidate[];
  if (limit <= 0 || candidates.length <= limit) {
    kept = [...candidates];
  } else if (scores.every(({ score }) => score === 0)) {
    // No lexical overlap: keep the full catalog for the semantic judge.
    kept = [...candidates];
  } else {
    kept = scores.filter(({ score }) => score > 0).slice(0, limit).map(({ skill }) => skill);
  }
  return { kept, scores };
}
