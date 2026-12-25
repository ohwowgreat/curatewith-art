#!/usr/bin/env node
/**
 * Seeds the MoMA collection from the Artworks.json it publishes on GitHub.
 *
 * Usage (add --dry-run to try it without writing; see lib/seed.mjs):
 *   UPSTASH_REDIS_REST_URL=https://... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-moma.mjs
 */

import { fetchJson, seed } from "./lib/seed.mjs";

const MOMA_JSON = "https://media.githubusercontent.com/media/MuseumofModernArt/collection/main/Artworks.json";

function normalize(raw) {
  const id = String(raw.ObjectID ?? raw.id ?? "");
  if (!id) return null;

  const url          = raw.URL ?? `https://www.moma.org/collection/works/${id}`;
  const thumbnailUrl = raw.ImageURL ?? "";

  const artists    = Array.isArray(raw.Artist) ? raw.Artist.join(", ") : (raw.Artist ?? "Unknown");
  const artistBio  = Array.isArray(raw.ArtistBio) ? raw.ArtistBio.join(", ") : (raw.ArtistBio ?? "");
  const nationality= Array.isArray(raw.Nationality) ? raw.Nationality.join(", ") : (raw.Nationality ?? "");
  const date       = raw.Date ?? raw.DateAcquired ?? "";
  const medium     = (raw.Medium ?? "").slice(0, 200);
  const dept       = raw.Department ?? "";
  const title      = (raw.Title ?? "Untitled").slice(0, 300);
  const dimensions = (raw.Dimensions ?? "").slice(0, 200);
  const classification = raw.Classification ?? "";

  return { id, title, artist: artists.slice(0, 200), artistBio: artistBio.slice(0, 200),
    nationality: nationality.slice(0, 100), date, medium, department: dept,
    dimensions, classification, url, thumbnailUrl };
}

seed("moma", async () => {
  console.log("Downloading Artworks.json from GitHub...");
  const records = await fetchJson(MOMA_JSON, { timeoutMs: 600_000 });
  if (!Array.isArray(records)) throw new Error("Artworks.json was not found");
  console.log(`${records.length} records.`);
  return records.map(normalize).filter(Boolean);
});
