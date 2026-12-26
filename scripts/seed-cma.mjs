#!/usr/bin/env node
/**
 * Seeds the Cleveland Museum of Art collection from its Open Access API (no key).
 *
 * Usage (add --dry-run to try it without writing; see lib/seed.mjs):
 *   UPSTASH_REDIS_REST_URL=https://... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-cma.mjs
 */

import { chunk, fetchJson, seed } from "./lib/seed.mjs";

const CMA_API     = "https://openaccess-api.clevelandart.org/api/artworks/";
const PAGE_SIZE   = 100;
const CONCURRENCY = 5;

function normalize(raw) {
  if (!raw || !raw.id) return null;
  const thumbnailUrl = raw.images?.web?.url || raw.images?.print?.url || "";
  if (!thumbnailUrl) return null;

  const id           = String(raw.id);
  const title        = (raw.title || "Untitled").slice(0, 300);
  const creators     = Array.isArray(raw.creators) ? raw.creators : [];
  const artist       = (creators[0]?.description || "Unknown").replace(/\([^)]*\)/g, "").trim().slice(0, 200);
  const artistBio    = creators[0]?.biography || "";
  const nationality  = creators[0]?.nationality || "";
  const date         = raw.creation_date || "";
  const medium       = (raw.technique || "").slice(0, 200);
  const dimensions   = typeof raw.dimensions === "string"
    ? raw.dimensions.slice(0, 200)
    : (raw.dimensions?.overall ? `${raw.dimensions.overall.height} × ${raw.dimensions.overall.width} cm` : "");
  const classification = raw.type || "";
  const department   = raw.department || "";
  const url          = raw.url || `https://www.clevelandart.org/art/${id}`;

  return { id, title, artist, artistBio: artistBio.slice(0, 200),
    nationality: nationality.slice(0, 100), date, medium, dimensions,
    classification, department, url, thumbnailUrl,
    origin: Array.isArray(raw.culture) ? raw.culture.join(" ") : "" };
}

async function fetchPage(skip) {
  const data = await fetchJson(`${CMA_API}?has_image=1&limit=${PAGE_SIZE}&skip=${skip}`);
  if (!data?.data) throw new Error(`CMA returned no data at offset ${skip}`);
  return data;
}

seed("cma", async () => {
  const { info } = await fetchPage(0);
  const skips = Array.from({ length: Math.ceil(info.total / PAGE_SIZE) }, (_, i) => i * PAGE_SIZE);
  console.log(`${info.total} artworks with images, ${skips.length} pages.`);

  const artworks = [];
  for (const [i, batch] of chunk(skips, CONCURRENCY).entries()) {
    for (const page of await Promise.all(batch.map(fetchPage))) {
      artworks.push(...page.data.map(normalize).filter(Boolean));
    }
    if (i % 20 === 0) console.log(`  ${artworks.length} / ${info.total}`);
  }
  return artworks;
});
