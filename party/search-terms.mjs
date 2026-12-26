// How text becomes search terms. Shared by the seed scripts, which write the
// <museum>:search:<term> sets, and party/api.ts, which reads them. The two must agree:
// a query word the index leaves out would make every multi-word search come back empty.
//
// <museum>:search:<term> holds every match. A term with more than MAX_MATCHES also has
// <museum>:sample:<term>, holding the first MAX_MATCHES in spread() order, so that no
// search has to load a list of 100,000 works.

export const MAX_MATCHES = 1000;

/**
 * Sort key giving a fixed order that scatters neighbouring IDs. In plain ID order, works
 * from one series sit together, and a long run without images leaves a batch nearly empty.
 */
export const spread = (id) => Math.imul(Number(id), 2654435761) >>> 0;

const MIN_LENGTH = 3;
const STOPWORDS = new Set(["the", "and", "for", "with", "from"]);

const keep = (w) => w.length >= MIN_LENGTH && !STOPWORDS.has(w);

/** Lowercased words with surrounding punctuation removed: '"Lilies,"' -> 'lilies'. */
function words(text) {
  return String(text ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}\p{M}]+$/gu, ""));
}

/** Terms to file an artwork under. Compounds are findable whole or by part. */
export function indexTerms(...texts) {
  const terms = new Set();
  for (const word of texts.flatMap(words)) {
    for (const term of [word, ...word.split(/[^\p{L}\p{N}\p{M}]+/u)]) {
      if (keep(term)) terms.add(term);
    }
  }
  return [...terms];
}

/** Terms to look up for a visitor's query. */
export function queryTerms(query) {
  return [...new Set(words(query).filter(keep))];
}
