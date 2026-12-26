#!/usr/bin/env node
/**
 * Seeds the Rijksmuseum's public domain works from its OAI-PMH service (no key):
 * https://data.rijksmuseum.nl/docs/oai-pmh
 *
 * About 740,000 works at 50 a request, so this takes half an hour or more. Progress is saved
 * in .seed-cache/ for a week; if it stops, run it again to carry on where it left off.
 * Delete .seed-cache/rijks.jsonl to download everything afresh.
 *
 * Usage (add --dry-run to try it without writing; see lib/seed.mjs):
 *   UPSTASH_REDIS_REST_URL=https://... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-rijks.mjs
 */

import { appendFileSync, createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from "fs";
import { createInterface } from "readline";
import { fetchWithRetry, seed } from "./lib/seed.mjs";

const OAI = "https://data.rijksmuseum.nl/oai";
const PUBLIC_DOMAIN_SET = "260239"; // "Entire Public Domain Set"
const CONCURRENCY = 4;
// Works are listed in ID order, compared as text, and nearly all IDs start with 200.
// These cut the list into chunks to read at once; see harvest().
const CUTS = Array.from({ length: 100 }, (_, i) => `200${String(i).padStart(2, "0")}`);
const CACHE_DIR = new URL("../.seed-cache/", import.meta.url);
const CACHE = new URL("rijks.jsonl", CACHE_DIR);
const CACHE_DAYS = 7;

// Paperwork and pictures of other works: about a quarter of the set, and not what people
// come to browse. Matched against a work's first type.
const SKIP_TYPES = new Set(["photomechanical print", "reproductie", "letter", "text sheet", "document",
  "prentbriefkaart", "postcard", "nieuwjaarswens", "titelpagina", "magazine", "questionnaire",
  "visiting card", "invitation", "kwitantie", "programma", "newspaper", "newspaper clipping", "envelope",
  "aantekening", "overlijdensbericht", "poem", "tekst", "admission ticket", "article", "telegram",
  "pamphlet", "brochure", "advertisement", "advertising card", "porcelain card", "wedding announcement"]);

// Types the museum has no English name for.
const TYPES = {
  schetsboekblad: "sketchbook page", albumblad: "album page", modeprent: "fashion print",
  kostuumprent: "costume print", titelprent: "title print", kermisprent: "fairground print",
  ornamentprent: "ornament print", historieplaat: "history print", prentalbum: "print album",
  boekillustratie: "book illustration", dierstudie: "animal study", glasdia: "glass slide",
  glasnegatief: "glass negative", filmnegatief: "film negative", snelfoto: "tintype", fles: "bottle",
  dekselpot: "lidded pot", kelkglas: "goblet", sitspapier: "chintz paper",
};

// Common words in Dutch titles, so that an English search finds them.
const ENGLISH = {
  portret: "portrait", portretten: "portraits", zelfportret: "self-portrait", groepsportret: "group portrait",
  gezicht: "view", zicht: "view", landschap: "landscape", stilleven: "still life", interieur: "interior",
  vrouw: "woman", vrouwen: "women", man: "man", mannen: "men", meisje: "girl", meisjes: "girls",
  jongen: "boy", kind: "child", kinderen: "children", dame: "lady", dames: "ladies", familie: "family",
  koning: "king", koningin: "queen", keizer: "emperor", prins: "prince", prinses: "princess", paus: "pope",
  graaf: "count", soldaat: "soldier", soldaten: "soldiers", boer: "farmer", boerderij: "farm",
  heilige: "saint", engel: "angel", engelen: "angels", kerk: "church", kasteel: "castle", paleis: "palace",
  huis: "house", huizen: "houses", stad: "city", dorp: "village", straat: "street", brug: "bridge",
  haven: "harbour harbor", toren: "tower", tempel: "temple", molen: "mill windmill", tuin: "garden",
  rivier: "river", zee: "sea", strand: "beach", water: "water", berg: "mountain", bergen: "mountains",
  bos: "forest", boom: "tree", bomen: "trees", bloem: "flower", bloemen: "flowers", winter: "winter",
  schip: "ship", schepen: "ships", boot: "boat", boten: "boats", paard: "horse", paarden: "horses",
  hond: "dog", honden: "dogs", kat: "cat", katten: "cats", koe: "cow", koeien: "cows", vogel: "bird",
  vogels: "birds", vis: "fish", vissen: "fish", leeuw: "lion", slag: "battle", zeeslag: "naval battle",
  beleg: "siege", kaart: "map", plattegrond: "plan map", ontwerp: "design", studie: "study",
  allegorie: "allegory", spotprent: "cartoon satire", hoed: "hat", japon: "dress", stoel: "chair",
  tafel: "table", vaas: "vase", schaal: "dish bowl", kom: "bowl", beker: "beaker cup", ruiter: "rider",
  "ruïne": "ruin", nachtwacht: "night watch", maan: "moon", sneeuw: "snow", dood: "death",
};

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s) => s
  .replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : ENTITIES[name] ?? all)
  .replace(/\s+/g, " ").trim();

/** Texts by language from <tag xml:lang="en">..</tag> elements: { en: [..], nl: [..] }. */
function texts(xml, tag) {
  const out = { en: [], nl: [] };
  for (const [, lang, text] of xml.matchAll(new RegExp(`<${tag}(?: xml:lang="(\\w+)")?>([^<]*)</${tag}>`, "g"))) {
    out[lang === "en" ? "en" : "nl"].push(decode(text));
  }
  return out;
}

/** Drop the vocabulary's notes to itself: "oil paint (paint)" -> "oil paint". */
const plain = (label) => label.replace(/\s*\([^)]*\)$/, "");

const english = ({ en, nl }) => (en.length ? en : nl);

/** One <record> of Europeana Data Model XML, or null if it can't be used. */
function normalize(xml) {
  const id = xml.match(/<identifier>https:\/\/id\.rijksmuseum\.nl\/(\d+)<\/identifier>/)?.[1];
  const cho = xml.match(/<edm:ProvidedCHO [\s\S]*?<\/edm:ProvidedCHO>/)?.[0];
  if (!id || !cho) return null; // deleted
  const link = (tag) => xml.match(new RegExp(`<${tag} rdf:resource="([^"]+)"`))?.[1] ?? "";

  // party/plates.ts treats every work in the index as cleared for reuse.
  if (!/creativecommons\.org\/publicdomain\/(mark|zero)\//.test(link("edm:rights"))) return null;
  const image = link("edm:isShownBy").match(/^https:\/\/iiif\.micr\.io\/[^/]+\//)?.[0];
  if (!image) return null;

  // People, places and concepts are described once, below the object that links to them.
  const about = new Map();
  for (const [, , uri, body] of xml.matchAll(/<(edm:Agent|edm:Place|skos:Concept) rdf:about="([^"]+)">([\s\S]*?)<\/\1>/g)) {
    about.set(uri, body);
  }
  const linked = (tag) => [...cho.matchAll(new RegExp(`<${tag} rdf:resource="([^"]+)"`, "g"))]
    .map(([, uri]) => about.get(uri)).filter(Boolean);
  const labels = (tag) => [...new Set(linked(tag)
    .map((body) => english(texts(body, "skos:prefLabel"))[0]).filter(Boolean))];

  const titles = texts(cho, "dc:title");
  const other = texts(cho, "dcterms:alternative");
  const types = labels("dc:type");
  const materials = labels("dcterms:medium");
  const techniques = labels("edmfp:technique");
  const artist = labels("dc:creator")[0] || "Unknown";
  const maker = linked("dc:creator")[0] ?? "";
  const year = (tag) => texts(maker, tag).nl[0]?.match(/^\d{3,4}/)?.[0] ?? "";
  const born = year("rdaGr2:dateOfBirth");
  const died = year("rdaGr2:dateOfDeath");

  return {
    id,
    title: (english(titles)[0] || "Untitled").slice(0, 300),
    artist: artist.slice(0, 200),
    artistBio: born || died ? `${born || "?"}–${died}` : "",
    nationality: "",
    date: (english(texts(cho, "dcterms:created"))[0] || "").slice(0, 100),
    medium: [...new Set([...techniques, ...materials].map(plain))].join(", ").slice(0, 200),
    dimensions: english(texts(cho, "dcterms:extent")).join("; ").slice(0, 200),
    classification: plain(types[0] || "").slice(0, 100),
    department: "",
    url: link("edm:isShownAt").replace("/nl/collectie/", "/en/collection/"),
    thumbnailUrl: `${image}full/400,/0/default.jpg`,
    // Searchable but not shown. Most titles are only in Dutch, so the English names of
    // what a work is and shows are what make it findable in English.
    keywords: [...new Set([...titles.en, ...titles.nl, ...other.en, ...other.nl, ...types, ...materials,
      ...techniques, ...labels("dc:subject"), ...labels("dcterms:spatial")])].join(" "),
  };
}

// The museum marks some recent works as public domain that can't be, such as exhibition
// posters from the 1990s. EU copyright lasts until 70 years after the maker's death.
const LAST_CLEAR_YEAR = new Date().getFullYear() - 71;

function tooRecent(art) {
  const made = Math.min(...(art.date.match(/\b\d{4}\b/g) ?? []).map(Number)); // Infinity if undated
  const died = Number(art.artistBio.split("–")[1]);
  return (made !== Infinity && made > LAST_CLEAR_YEAR) || died > LAST_CLEAR_YEAR;
}

/**
 * Decide what a downloaded work looks like on the site. Kept apart from normalize() so
 * that changing it doesn't mean downloading everything again.
 */
function present(art) {
  if (SKIP_TYPES.has(art.classification) || tooRecent(art)) return null;
  const artist = /^(anoniem|anonymous)\b/i.test(art.artist) ? "Anonymous"
    : art.artist === "unknown" ? "Unknown" : art.artist;
  const classification = TYPES[art.classification] ?? art.classification;
  const words = art.title.toLowerCase().match(/[\p{L}]+/gu) ?? [];
  const translated = [...new Set(words.map((w) => Object.hasOwn(ENGLISH, w) ? ENGLISH[w] : ""))];
  return { ...art, artist, classification, keywords: [art.keywords, classification, ...translated].join(" ") };
}

/** One page of up to 50 records: the first, or the one a token leads to. */
async function fetchPage(token) {
  const query = token ? `resumptionToken=${encodeURIComponent(token)}`
    : `metadataPrefix=edm&set=${PUBLIC_DOMAIN_SET}`;
  const xml = await fetchWithRetry(`${OAI}?verb=ListRecords&${query}`, {
    read: async (res) => {
      const body = await res.text();
      if (!body.includes("</OAI-PMH>")) throw new Error("the Rijksmuseum's answer was cut off");
      return body;
    },
  });
  if (!xml) throw new Error("the Rijksmuseum's harvest service was not found");
  const error = xml.match(/<error code="(\w+)"/)?.[1];
  if (error === "noRecordsMatch") return { size: 0, records: [], next: null };
  if (error) throw new Error(`the Rijksmuseum refused the request: ${error}`);
  const [, attributes, next] = xml.match(/<resumptionToken([^>]*)>([^<]*)</) ?? [];
  return {
    size: Number(attributes?.match(/completeListSize="(\d+)"/)?.[1] ?? 0),
    records: (xml.match(/<record>[\s\S]*?<\/record>/g) ?? []).map((record) => ({
      id: record.match(/<identifier>[^<]*\/(\d+)<\/identifier>/)?.[1] ?? "",
      artwork: normalize(record),
    })),
    next: next || null,
  };
}

/** Replay the saved download: works found so far, and how far each chunk got. */
async function loadCache() {
  mkdirSync(CACHE_DIR, { recursive: true });
  const state = { size: 0, token: "", listed: 0, artworks: new Map(), progress: new Map() };
  if (existsSync(CACHE) && Date.now() - statSync(CACHE).birthtimeMs < CACHE_DAYS * 86_400_000) {
    for await (const line of createInterface({ input: createReadStream(CACHE), crlfDelay: Infinity })) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; } // cut off when the script stopped
      if (entry.token) Object.assign(state, entry);
      else {
        state.progress.set(entry.chunk, entry.next);
        state.listed += entry.listed;
        for (const art of entry.artworks) state.artworks.set(art.id, art);
      }
    }
    if (state.token) {
      appendFileSync(CACHE, "\n"); // so a cut-off line can't swallow the next one
      return state;
    }
  }
  const { size, next } = await fetchPage();
  if (!next) throw new Error("the Rijksmuseum returned no works");
  Object.assign(state, { size, token: next });
  writeFileSync(CACHE, JSON.stringify({ size, token: next }) + "\n");
  return state;
}

/**
 * Each page's token leads to the next, which on its own means one page at a time. But a
 * token holds the last ID listed ("c=200100044"), so changing that starts a chunk anywhere.
 */
function startAfter(token, id) {
  const text = Buffer.from(token, "base64").toString();
  if (!/&c=\d+/.test(text)) throw new Error("the Rijksmuseum's page tokens have changed format");
  return Buffer.from(text.replace(/&c=\d+/, `&c=${id}`)).toString("base64");
}

/** Read every chunk into `state`, saving each page as it arrives. */
async function harvest(state) {
  // Each chunk runs from just after one cut up to and including the next.
  const chunks = [0, ...CUTS].map((cut, i) => ({ after: cut, last: CUTS[i] }));
  let pages = 0;

  async function readChunk({ after, last }) {
    let next = state.progress.has(after) ? state.progress.get(after) : startAfter(state.token, after);
    while (next) {
      const page = await fetchPage(next);
      const inside = page.records.filter(({ id }) => !last || id <= last);
      next = inside.length === page.records.length ? page.next : null;
      const line = JSON.stringify({
        chunk: after, next, listed: inside.length,
        artworks: inside.map(({ artwork }) => artwork).filter(Boolean),
      });
      appendFileSync(CACHE, line + "\n");
      state.listed += inside.length;
      // Keep a fresh copy: text cut from a page would hold the whole page in memory.
      for (const art of JSON.parse(line).artworks) state.artworks.set(art.id, art);
      if (++pages % 500 === 0) console.log(`  ${state.listed} / ${state.size}`);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (chunks.length) await readChunk(chunks.shift());
  }));
}

seed("rijks", async () => {
  const state = await loadCache();
  console.log(`${state.size} public domain works, ${state.listed} already read.`);
  await harvest(state);
  if (Math.abs(state.listed - state.size) > state.size * 0.005) {
    throw new Error(`read ${state.listed} works where the Rijksmuseum lists ${state.size}. ` +
      "Delete .seed-cache/rijks.jsonl and run this again.");
  }
  console.log(`${state.size - state.artworks.size} had no usable image.`);
  const artworks = [...state.artworks.values()].map(present).filter(Boolean);
  console.log(`Leaving out ${state.artworks.size - artworks.length} that are paperwork, reproductions or too recent.`);
  return artworks;
});
