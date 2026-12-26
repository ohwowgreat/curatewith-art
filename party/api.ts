// The read-only collection routes: ?random, ?page, ?search.
//
// Extracted from party/server.ts 2026-08-18 so they can be served by the Cloudflare
// Worker on the curatewith.art zone. They are stateless reads over Upstash's REST API
// and never needed PartyKit; only the curate-together board does, because that is the
// one piece using WebSockets and room state.
//
// Shared by both runtimes so there is exactly one implementation of each route.

import {
  redisCmd,
  redisPipeline,
  fetchArtworkPairs,
  SINGLE_MUSEUMS,
  ALL_MUSEUMS,
  type Artwork,
} from "./redis";
import { CORS } from "./resolve";
import { MAX_MATCHES, queryTerms, singular, spread } from "./search-terms.mjs";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: CORS });

// Every artwork returned costs at least one Redis command, so request sizes are capped.
const MAX_ARTWORKS = 100;
const MAX_PAGE = 1_000_000;
const MAX_SEARCH_WORDS = 10;
const MAX_LOADED = 20_000; // most IDs to load for one search of one museum
const MAX_SEARCH_ROUNDS = 5;

// About 40% of MoMA's records have no image. Sample extra when the caller wants images.
const IMAGE_OVERSAMPLE: Record<string, number> = { moma: 2 };

/** Parse an integer parameter: fallback when absent or not a number, else clamped. */
function intParam(raw: string | null, fallback: number, max: number, min = 1): number {
  const n = parseInt(raw ?? "", 10);
  return Number.isNaN(n) ? fallback : Math.min(Math.max(n, min), max);
}

/**
 * Find the works matching every word, one list of IDs per museum: all of them, unless
 * more than MAX_LOADED match. Then the least common word is looked up in its sample of
 * MAX_MATCHES works instead of its full list, which can hold 400,000.
 */
async function findMatches(
  redisUrl: string, redisToken: string, prefixes: string[], words: string[]
): Promise<string[][]> {
  const checks = (p: string) => [
    ["sintercard", String(words.length), ...words.map((w) => `${p}:search:${w}`),
      "limit", String(MAX_LOADED + 1)],
    ...words.flatMap((w) => [w, singular(w)].map((term) => ["scard", `${p}:search:${term}`])),
  ];
  const checked = await redisPipeline(redisUrl, redisToken, prefixes.flatMap(checks));
  const perMuseum = 1 + words.length * 2;

  const cmds: string[][] = [];
  const cmdMuseums: number[] = [];
  prefixes.forEach((p, i) => {
    const [matching, ...sizes] = checked
      .slice(i * perMuseum, (i + 1) * perMuseum)
      .map((r) => Number(r.result) || 0);
    // The index already joins "print" and "prints", but it can't join a plural that no
    // work uses, so look those up by their singular.
    const terms = words.map((w, j) => (sizes[j * 2] ? w : singular(w)));
    const counts = words.map((_, j) => sizes[j * 2] || sizes[j * 2 + 1]);
    const smallest = Math.min(...counts);
    const asTyped = terms.every((t, j) => t === words[j]);
    if (smallest === 0 || (asTyped && matching === 0)) return;
    const keys = terms.map((t) => `${p}:search:${t}`);
    // For a single word the sample is exactly what would be shown anyway.
    const loadAll = words.length > 1 && asTyped && matching <= MAX_LOADED;
    if (smallest > MAX_MATCHES && !loadAll) {
      const j = counts.indexOf(smallest);
      keys[j] = `${p}:sample:${terms[j]}`;
    }
    cmds.push([keys.length === 1 ? "smembers" : "sinter", ...keys]);
    cmdMuseums.push(i);
  });

  const matches: string[][] = prefixes.map(() => []);
  if (cmds.length === 0) return matches;
  const found = await redisPipeline(redisUrl, redisToken, cmds);
  found.forEach((r, n) => { matches[cmdMuseums[n]] = (r.result as string[] | null) ?? []; });
  return matches;
}

/**
 * Dispatch ?random / ?page / ?search. Returns null when none of them is present,
 * so the caller can fall through to its own handling.
 *
 * ?random and ?search accept &images=1 to return only works that have an image.
 */
export async function handleApi(
  params: URLSearchParams,
  redisUrl: string,
  redisToken: string,
  defaultPrefix = "moma"
): Promise<Response | null> {
  const museumParam = params.get("museum") ?? "";
  const isAll = museumParam === "all";
  const prefix = SINGLE_MUSEUMS.has(museumParam) ? museumParam : defaultPrefix;
  const imagesOnly = params.get("images") === "1";

  // GET ?random=N
  if (params.has("random")) {
    const n = intParam(params.get("random"), 4, MAX_ARTWORKS);
    const prefixes = isAll ? ALL_MUSEUMS : [prefix];
    const perMuseum = Math.max(1, Math.ceil(n / prefixes.length));

    const totals = await Promise.all(
      prefixes.map(
        (p) => redisCmd(redisUrl, redisToken, "llen", `${p}:ids`) as Promise<number>
      )
    );

    const indexCmds: (string | number)[][] = [];
    const indexPrefixes: string[] = [];
    prefixes.forEach((p, i) => {
      const total = totals[i];
      if (!total) return;
      const sample = perMuseum * ((imagesOnly && IMAGE_OVERSAMPLE[p]) || 1);
      const count = Math.min(sample, total);
      const indices = new Set<number>();
      while (indices.size < count) indices.add(Math.floor(Math.random() * total));
      [...indices].forEach((idx) => {
        indexCmds.push(["lindex", `${p}:ids`, idx]);
        indexPrefixes.push(p);
      });
    });

    if (indexCmds.length === 0) return json({ artworks: [] });

    const idsData = await redisPipeline(redisUrl, redisToken, indexCmds);
    const pairs = idsData
      .map((r, i) => (r.result ? { prefix: indexPrefixes[i], id: r.result as string } : null))
      .filter(Boolean) as { prefix: string; id: string }[];

    const artworks = await fetchArtworkPairs(redisUrl, redisToken, pairs);
    if (!imagesOnly) return json({ artworks });

    // Trim the oversampling back to the requested number per museum.
    const taken: Record<string, number> = {};
    return json({
      artworks: artworks.filter((a) => {
        if (!a.thumbnailUrl) return false;
        const m = a.museum ?? "";
        taken[m] = (taken[m] ?? 0) + 1;
        return taken[m] <= perMuseum;
      }),
    });
  }

  // GET ?page=N&limit=N  (single museum only)
  if (params.has("page")) {
    const page = intParam(params.get("page"), 1, MAX_PAGE);
    const limit = intParam(params.get("limit"), 24, MAX_ARTWORKS);
    const start = (page - 1) * limit;
    const end = start + limit - 1;

    const ids = (await redisCmd(
      redisUrl, redisToken, "lrange", `${prefix}:ids`, start, end
    )) as string[];

    if (!ids || ids.length === 0) return json({ artworks: [] });

    const pairs = ids.map((id) => ({ prefix, id }));
    return json({ artworks: await fetchArtworkPairs(redisUrl, redisToken, pairs) });
  }

  // GET ?search=Q[&offset=N]
  // `next` in the response is the offset of the following batch, or null at the end.
  if (params.has("search")) {
    const words = queryTerms(params.get("search")).slice(0, MAX_SEARCH_WORDS);
    if (words.length === 0) return json({ artworks: [], next: null });
    const prefixes = isAll ? ALL_MUSEUMS : [prefix];
    const limitPerMuseum = isAll ? 6 : 30;

    const idSets = await findMatches(redisUrl, redisToken, prefixes, words);
    // Upstash returns set members in a different order each time. Paging by offset needs a
    // fixed order, or batches repeat some works and skip others.
    for (const ids of idSets) ids.sort((a, b) => spread(a) - spread(b)).splice(MAX_MATCHES);

    // Walk every museum's matches in step, one window at a time, so a single offset can
    // resume all of them. With imagesOnly a window may come back thin, so keep going
    // until there is at least half a batch to show.
    const longest = Math.max(...idSets.map((ids) => ids.length));
    const enough = imagesOnly ? (limitPerMuseum * prefixes.length) / 2 : 0;
    const artworks: Artwork[] = [];
    let offset = intParam(params.get("offset"), 0, MAX_MATCHES, 0);

    for (let round = 0; round < MAX_SEARCH_ROUNDS && offset < longest; round++) {
      const pairs = idSets.flatMap((ids, i) =>
        ids
          .slice(offset, offset + limitPerMuseum)
          .map((id) => ({ prefix: prefixes[i], id }))
      );
      const found = await fetchArtworkPairs(redisUrl, redisToken, pairs);
      artworks.push(...(imagesOnly ? found.filter((a) => a.thumbnailUrl) : found));
      offset += limitPerMuseum;
      if (artworks.length >= enough) break;
    }

    return json({ artworks, next: offset < longest ? offset : null });
  }

  return null;
}
