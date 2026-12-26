#!/usr/bin/env node
/**
 * Seeds the Art Institute of Chicago collection from its public REST API (no key).
 * Takes around half an hour: anonymous callers are limited to 60 requests a minute.
 *
 * Usage (add --dry-run to try it without writing; see lib/seed.mjs):
 *   UPSTASH_REDIS_REST_URL=https://... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-aic.mjs
 */

import { fetchJson, seed, sleep } from "./lib/seed.mjs";

const AIC_API      = "https://api.artic.edu/api/v1/artworks";
const FIELDS       = "id,title,artist_display,date_display,medium_display,dimensions,department_title,image_id,artwork_type_title,place_of_origin,style_titles,classification_titles,subject_titles";
const PAGE_SIZE    = 100;
const REQUEST_GAP  = 1100; // ms, to stay under the rate limit

function normalize(raw) {
  if (!raw || !raw.id || !raw.image_id) return null;
  const id           = String(raw.id);
  const thumbnailUrl = `https://www.artic.edu/iiif/2/${raw.image_id}/full/400,/0/default.jpg`;
  const title        = (raw.title || "Untitled").slice(0, 300);
  const artist       = (raw.artist_display || "Unknown").replace(/\n/g, " ").slice(0, 200);
  const date         = raw.date_display || "";
  const medium       = (raw.medium_display || "").slice(0, 200);
  const dimensions   = (raw.dimensions || "").slice(0, 200);
  const classification = raw.artwork_type_title || "";
  const department   = raw.department_title || "";
  const nationality  = raw.place_of_origin || "";
  const url          = `https://www.artic.edu/artworks/${id}`;
  // Styles, subjects and the like: searchable but not shown. Qualifiers go: "drawings (visual works)".
  const keywords     = [raw.style_titles, raw.classification_titles, raw.subject_titles]
    .flatMap((titles) => titles ?? []).join(" ").replace(/\([^)]*\)/g, "");
  return { id, title, artist, artistBio: "", nationality, date, medium,
    dimensions, classification, department, url, thumbnailUrl, keywords };
}

seed("aic", async () => {
  const artworks = [];
  let pages = 1;
  for (let page = 1; page <= pages; page++) {
    const data = await fetchJson(`${AIC_API}?fields=${FIELDS}&limit=${PAGE_SIZE}&page=${page}`);
    if (!data?.data) throw new Error(`AIC returned no data for page ${page}`);
    pages = Math.ceil(data.pagination.total / PAGE_SIZE);
    artworks.push(...data.data.map(normalize).filter(Boolean));
    if (page % 50 === 1) console.log(`  page ${page} / ${pages}: ${artworks.length} with images`);
    await sleep(REQUEST_GAP);
  }
  return artworks;
});
