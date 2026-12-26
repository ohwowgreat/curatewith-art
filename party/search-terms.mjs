// How text becomes search terms. Shared by the seed scripts, which write the
// <museum>:search:<term> sets, and party/api.ts, which reads them. The two must agree:
// a query word the index leaves out would make every multi-word search come back empty.
//
// <museum>:search:<term> holds every match. A term with more than MAX_MATCHES also has
// <museum>:sample:<term>, holding the first MAX_MATCHES in spread() order, so that no
// search has to load a list of 100,000 works.

export const MAX_MATCHES = 2500;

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

/** Every word, plus the parts of compounds, so both are findable. */
const parts = (...texts) => texts.flatMap(words)
  .flatMap((word) => [word, ...word.split(/[^\p{L}\p{N}\p{M}]+/u)]).filter(keep);

/**
 * The singular of an English plural, or the word unchanged: 'vases' -> 'vase'. It only has
 * to be right for common words: a wrong guess makes an extra term that nobody searches for.
 */
export function singular(word) {
  if (word.length < 4 || !word.endsWith("s") || /(?:[saiu]s|series)$/.test(word)) return word;
  if (word.endsWith("ies")) return word.slice(0, -3) + "y";
  return word.slice(0, /(?:ss|sh|ch|x)es$/.test(word) ? -2 : -1);
}

// Museums often give a country where people search for "japanese" or "french".
const ADJECTIVES = {
  america: "american", austria: "austrian", belgium: "belgian", bohemia: "bohemian", brazil: "brazilian",
  britain: "british", byzantium: "byzantine", cambodia: "cambodian", canada: "canadian", china: "chinese",
  colombia: "colombian", cyprus: "cypriot", denmark: "danish", egypt: "egyptian", england: "english british",
  ethiopia: "ethiopian", flanders: "flemish", france: "french", germany: "german", greece: "greek",
  holland: "dutch", hungary: "hungarian", india: "indian", indonesia: "indonesian", iran: "iranian persian",
  ireland: "irish", italy: "italian", japan: "japanese", korea: "korean", mexico: "mexican", nepal: "nepalese",
  netherlands: "dutch", nigeria: "nigerian", norway: "norwegian", persia: "persian", peru: "peruvian",
  poland: "polish", portugal: "portuguese", russia: "russian", scotland: "scottish british", spain: "spanish",
  sweden: "swedish", switzerland: "swiss", syria: "syrian", thailand: "thai", tibet: "tibetan",
  turkey: "turkish", vietnam: "vietnamese",
};
const NATIONS = new Set([...Object.keys(ADJECTIVES), ...parts(...Object.values(ADJECTIVES))]);

function originTerms(...texts) {
  const terms = parts(...texts.map((t) => String(t ?? "").replace(/united states/gi, "$& america")));
  return [...terms, ...terms.flatMap((t) => Object.hasOwn(ADJECTIVES, t) ? parts(ADJECTIVES[t]) : [])];
}

/** A "gelatin silver print from a glass negative" is neither silver nor glass. */
function withoutProcess(text) {
  return String(text ?? "")
    .replace(/(?<=\b(?:gelatin|albumen|collodion)[\s-]+)silver\b/gi, "")
    .replace(/\bsilver(?=[\s-]+(?:gelatin|dye|bromide|chloride|platinum|prints?)\b)/gi, "")
    .replace(/\bgold[\s-]toned\b/gi, "")
    .replace(/\bfrom [^.;]{0,40}?\bnegatives?\b/gi, "");
}

/** What a work is made of. "Ivory wove paper" isn't ivory, and "Japanese paper" is used everywhere. */
function materialTerms(medium) {
  const text = withoutProcess(medium)
    .replace(/\bivory(?=(?:[\s-]+(?!on\b)[\w-]+){0,4}[\s-]+(?:papers?|card|cardboard|board|cardstock|chine|vellum)\b)/gi, "");
  return parts(text).filter((t) => !NATIONS.has(t));
}

/**
 * Terms to file an artwork under. `origin` and `keywords` are optional extras that are
 * searchable but not stored: where a work comes from, and anything else describing it.
 */
export function indexTerms(art) {
  return [...new Set([
    ...nameTerms(art),
    ...parts(art.title, art.department, art.classification, withoutProcess(art.keywords)),
    ...originTerms(art.nationality, art.origin),
    ...materialTerms(art.medium),
  ])];
}

/** The terms that come from an artist's name. */
export const nameTerms = (art) => parts(art.artist);

/** Terms to look up for a visitor's query. */
export function queryTerms(query) {
  const terms = [...new Set(words(query).filter(keep))];
  // withoutProcess() doesn't file "gelatin silver prints" under silver.
  return /\b(?:gelatin|albumen)\b/i.test(query ?? "") ? terms.filter((t) => t !== "silver") : terms;
}
