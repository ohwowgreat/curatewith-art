/**
 * Shared by the seed-<museum>.mjs scripts: fetching, and publishing a collection to
 * Upstash Redis without the live site ever seeing a half-loaded one.
 *
 * Data model, per museum prefix:
 *   <p>:ids             -> List of artwork IDs
 *   <p>:artwork:<id>    -> Hash of artwork fields
 *   <p>:search:<term>   -> Set of all IDs matching that term
 *   <p>:sample:<term>   -> Set of MAX_MATCHES of them, for terms with more than that
 *
 * Flags, for every script:
 *   --dry-run   fetch and report, write nothing (no Redis credentials needed)
 *   --force     publish even if the collection would shrink by more than 20%
 */

import { indexTerms, nameTerms, singular, MAX_MATCHES, spread } from "../../party/search-terms.mjs";

const REDIS_URL   = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const DRY_RUN     = process.argv.includes("--dry-run");
const FORCE       = process.argv.includes("--force");

const FIELDS = [
  "id", "title", "artist", "artistBio", "nationality", "date", "medium",
  "dimensions", "classification", "department", "url", "thumbnailUrl",
];

const MIN_IDS_PER_TERM = 2;    // terms matching one work aren't worth a key each
const MAX_IDS_PER_REQUEST = 50_000; // about half a megabyte
const MIN_KEPT = 0.8;          // refuse to publish less than this share of what's live

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

const backoff = (attempt) => Math.min(1000 * 2 ** attempt, 30_000);

/**
 * GET with retries. Returns the Response (or what `read` makes of it, which is retried
 * too, so a connection cut mid-body counts as a failure), or null for a 404. Throws once retries run
 * out, so a caller can't mistake a rate limit for a missing record. 403 is retried
 * because the Met answers 403, not 429, when it throttles.
 */
export async function fetchWithRetry(url, { retries = 6, timeoutMs = 60_000, read = (res) => res } = {}) {
  let problem;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let wait = backoff(attempt);
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "curatewith-art-seed/1.0" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return await read(res);
      await res.body?.cancel();
      if (res.status === 404) return null;
      problem = `HTTP ${res.status}`;
      if (res.status !== 403 && res.status !== 429 && res.status < 500) break;
      const retryAfter = Number(res.headers.get("retry-after"));
      if (retryAfter > 0) wait = Math.min(retryAfter * 1000, 120_000);
    } catch (e) {
      problem = e.cause?.message ?? e.message;
    }
    if (attempt < retries) await sleep(wait);
  }
  throw new Error(`${problem} for ${url}`);
}

export function fetchJson(url, options) {
  return fetchWithRetry(url, { ...options, read: (res) => res.json() });
}

/** Yield each row of a CSV as an object. Quoted fields may contain commas and newlines. */
export async function* streamCSV(url) {
  const res = await fetchWithRetry(url, { timeoutMs: 600_000 });
  if (!res) throw new Error(`${url} was not found`);

  let headers = null;
  let row = [];
  let field = "";
  let quoted = false;
  let quoteEnded = false; // the previous character closed a quote, or was half of ""

  for await (const text of res.body.pipeThrough(new TextDecoderStream())) {
    for (const ch of text) {
      if (quoted) {
        if (ch === '"') { quoted = false; quoteEnded = true; }
        else field += ch;
        continue;
      }
      if (ch === '"') {
        if (quoteEnded) field += '"';
        quoted = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\n") {
        row.push(field);
        if (!headers) headers = row.map((h) => h.trim());
        else if (row.length > 1) yield toObject(headers, row);
        row = [];
        field = "";
      } else if (ch !== "\r") {
        field += ch;
      }
      quoteEnded = false;
    }
  }
  if (quoted) throw new Error(`${url} ended in the middle of a row`);
  if (row.length) yield toObject(headers, [...row, field]);
}

const toObject = (headers, row) => Object.fromEntries(headers.map((h, i) => [h, row[i] ?? ""]));

/**
 * Send commands to Upstash. Its endpoints answer 200 even when individual commands
 * fail (out of storage, over quota), so every result has to be checked.
 */
async function redis(commands, { endpoint = "pipeline", retries = 4 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let problem;
    try {
      const res = await fetch(`${REDIS_URL}/${endpoint}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(commands),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) {
        const results = await res.json();
        const error = Array.isArray(results) ? results.find((r) => r.error)?.error : results.error;
        if (error) throw Object.assign(new Error(`Redis: ${error}`), { fatal: true });
        return results.map((r) => r.result);
      }
      problem = new Error(`Redis HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      if (res.status !== 429 && res.status < 500) problem.fatal = true;
    } catch (e) {
      problem = e;
    }
    if (problem.fatal || attempt >= retries) throw problem;
    await sleep(backoff(attempt));
  }
}

/** Run a seed script. Checks Redis first: some collections take hours to download. */
export function seed(prefix, fetchArtworks) {
  (async () => {
    let live = 0;
    if (!DRY_RUN) {
      if (!REDIS_URL || !REDIS_TOKEN) {
        throw new Error("Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN, or pass --dry-run.");
      }
      [live] = await redis([["llen", `${prefix}:ids`]]);
      console.log(`${live} ${prefix} artworks are live now.`);
    }
    await publish(prefix, await fetchArtworks(), live);
  })().catch((e) => {
    console.error(`\nSeed failed: ${e.message}`);
    process.exit(1);
  });
}

function buildIndex(artworks) {
  const index = new Map();
  for (const art of artworks) {
    for (const term of indexTerms(art)) {
      const ids = index.get(term);
      if (!ids) index.set(term, [art.id]);
      else ids.push(art.id);
    }
  }
  joinPlurals(index, artworks);
  for (const [term, ids] of index) if (ids.length < MIN_IDS_PER_TERM) index.delete(term);
  return index;
}

/**
 * File works under both forms of a word, so "print" and "prints" find the same ones. Words
 * that are mostly artists' names are left alone: Ansel Adams isn't several Adams.
 */
function joinPlurals(index, artworks) {
  const inNames = new Map(); // term -> works with it in the artist's name
  for (const art of artworks) {
    for (const term of new Set(nameTerms(art))) inNames.set(term, (inNames.get(term) ?? 0) + 1);
  }
  const plurals = new Map(); // singular -> its plurals
  for (const [term, ids] of index) {
    const single = singular(term);
    if (single === term || (inNames.get(term) ?? 0) * 2 >= ids.length) continue;
    plurals.set(single, [...(plurals.get(single) ?? []), term]);
  }
  for (const [single, terms] of plurals) {
    const ids = new Set(index.get(single));
    for (const term of terms) for (const id of index.get(term)) ids.add(id);
    for (const term of [single, ...terms]) index.set(term, [...ids]);
  }
}

/**
 * Replace a museum's data. Visitors keep seeing a complete collection throughout: works
 * are written first, then each search term is replaced atomically, then the ID list is
 * swapped in one step, and only then are leftovers deleted. If this stops part-way the
 * site still works, and running it again finishes the job.
 */
async function publish(prefix, fetched, live) {
  // Paged APIs can repeat a record when the collection changes mid-download.
  const artworks = [...new Map(fetched.map((a) => [a.id, a])).values()];
  const index = buildIndex(artworks);
  const terms = [...index];
  const common = terms.filter(([, ids]) => ids.length > MAX_MATCHES).length;
  const postings = terms.reduce((n, [, ids]) => n + ids.length, common * MAX_MATCHES);
  const megabytes = artworks.reduce((n, a) => n + FIELDS.join("").length + FIELDS.reduce(
    (m, f) => m + Buffer.byteLength(String(a[f] ?? "")), 0), postings * 8) / 1e6;

  console.log(`\n${artworks.length} artworks, ${index.size} search terms.`);
  console.log(`Needs roughly ${(artworks.length + index.size * 3 + common).toLocaleString("en")} Redis commands ` +
    `and ${Math.ceil(megabytes)} MB of storage; check that your Upstash plan allows it.`);

  if (artworks.length === 0) throw new Error("no artworks were fetched, so nothing was changed.");
  if (DRY_RUN) return console.log("Dry run: nothing written.");
  if (artworks.length < live * MIN_KEPT && !FORCE) {
    throw new Error(`that is far fewer than the ${live} live now, so nothing was changed. ` +
      "If it is right, run again with --force.");
  }

  console.log("Writing artworks...");
  let done = 0;
  for (const batch of chunk(artworks, 100)) {
    await redis(batch.map((art) => [
      "hset", `${prefix}:artwork:${art.id}`, ...FIELDS.flatMap((f) => [f, String(art[f] ?? "")]),
    ]));
    done += batch.length;
    if (done % 10_000 === 0) console.log(`  ${done} / ${artworks.length}`);
  }

  console.log("Replacing search terms...");
  let batch = [];
  let size = 0;
  for (const [term, ids] of terms) {
    if (size + ids.length > MAX_IDS_PER_REQUEST || batch.length >= 75) {
      if (batch.length) await redis(batch, { endpoint: "multi-exec" });
      batch = [];
      size = 0;
    }
    if (ids.length > MAX_IDS_PER_REQUEST) {
      await replaceHugeTerm(prefix, term, ids);
      continue;
    }
    batch.push(["del", `${prefix}:search:${term}`], ["sadd", `${prefix}:search:${term}`, ...ids],
      ...sampleCommands(prefix, term, ids));
    size += ids.length;
  }
  if (batch.length) await redis(batch, { endpoint: "multi-exec" });

  console.log("Swapping in the new list...");
  await swapIds(prefix, artworks.map((a) => a.id));

  console.log("Removing old records...");
  const removed = await removeStale(prefix, new Set(artworks.map((a) => a.id)), index);
  console.log(`Seed complete: ${artworks.length} ${prefix} artworks live, ${removed} old records removed.`);
}

/** Refresh the sample a search uses for a common term; see party/search-terms.mjs. */
function sampleCommands(prefix, term, ids) {
  const key = `${prefix}:sample:${term}`;
  if (ids.length <= MAX_MATCHES) return [["del", key]];
  const sample = [...ids].sort((a, b) => spread(a) - spread(b)).slice(0, MAX_MATCHES);
  return [["del", key], ["sadd", key, ...sample]];
}

/** A term too big for one request: build it beside the live one, then rename it over. */
async function replaceHugeTerm(prefix, term, ids) {
  const key = `${prefix}:search:${term}`;
  const next = `${key}:new`;
  await redis([["del", next]]);
  for (const part of chunk(ids, MAX_IDS_PER_REQUEST)) await redis([["sadd", next, ...part]]);
  // Sample first: a search only looks for one once the full set is over MAX_MATCHES.
  await redis(sampleCommands(prefix, term, ids), { endpoint: "multi-exec" });
  await onlyOnce(["rename", next, key], async () => {
    const [exists] = await redis([["exists", next]]);
    return !exists;
  });
}

/** Build the new ID list beside the live one, then rename it over the top. */
async function swapIds(prefix, ids) {
  const next = `${prefix}:ids:new`;
  await redis([["del", next]]);
  let length = 0;
  for (const batch of chunk(ids, 1000)) {
    const before = length;
    length += batch.length;
    await onlyOnce(["rpush", next, ...batch], async () => {
      const [now] = await redis([["llen", next]]);
      if (now !== before && now !== length) throw new Error(`${next} was changed by something else`);
      return now === length;
    });
  }
  await onlyOnce(["rename", next, `${prefix}:ids`], async () => {
    const [exists] = await redis([["exists", next]]);
    return !exists;
  });
}

/**
 * Run a command that must not be applied twice. If a request fails there's no telling
 * whether Redis acted on it, so ask before trying again.
 */
async function onlyOnce(command, wasApplied, retries = 4) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await redis([command], { retries: 0 });
    } catch (e) {
      if (e.fatal || attempt >= retries) throw e;
      await sleep(backoff(attempt));
      if (await wasApplied()) return;
    }
  }
}

/** Delete this museum's works and terms that aren't in the new data. */
async function removeStale(prefix, ids, index) {
  const artworkKey = `${prefix}:artwork:`;
  const searchKey = `${prefix}:search:`;
  const sampleKey = `${prefix}:sample:`;
  let cursor = "0";
  let removed = 0;
  do {
    const [[next, keys]] = await redis([["scan", cursor, "match", `${prefix}:*`, "count", 1000]]);
    cursor = String(next);
    const stale = keys.filter((k) =>
      (k.startsWith(artworkKey) && !ids.has(k.slice(artworkKey.length))) ||
      (k.startsWith(searchKey) && !index.has(k.slice(searchKey.length))) ||
      (k.startsWith(sampleKey) && !index.has(k.slice(sampleKey.length))));
    if (stale.length) await redis([["del", ...stale]]);
    removed += stale.length;
  } while (cursor !== "0");
  return removed;
}
