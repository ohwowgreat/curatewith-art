#!/usr/bin/env node
/**
 * Seeds the Met Museum's public domain works from its Collection API (no key).
 *
 * The API serves one object per request, so this takes a few hours. Progress is saved
 * in .seed-cache/ for a week; if it stops, run it again to carry on where it left off.
 * Delete that folder to download everything afresh.
 *
 * Usage (add --dry-run to try it without writing; see lib/seed.mjs):
 *   UPSTASH_REDIS_REST_URL=https://... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-met.mjs
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { chunk, fetchJson, seed, sleep } from "./lib/seed.mjs";

const MET_API      = "https://collectionapi.metmuseum.org/public/collection/v1";
const CONCURRENCY  = 25;
const BATCH_MS     = 400;   // about 60 requests a second; the Met asks for at most 80
const MAX_FAILURES = 0.005; // share of objects that may fail before refusing to publish
const CACHE_DIR    = new URL("../.seed-cache/", import.meta.url);
const CACHE        = new URL("met.jsonl", CACHE_DIR);
const CACHE_DAYS   = 7;

function normalize(raw) {
  if (!raw || !raw.objectID) return null;
  // The ID list covers the whole collection. party/plates.ts treats every Met work in
  // the index as cleared for reuse, so in-copyright ones must be dropped here.
  if (raw.isPublicDomain !== true) return null;
  const thumbnailUrl = raw.primaryImageSmall || raw.primaryImage || "";
  if (!thumbnailUrl) return null; // skip artworks without images

  const id             = String(raw.objectID);
  const title          = (raw.title || "Untitled").slice(0, 300);
  const artist         = (raw.artistDisplayName || "Unknown").slice(0, 200);
  const artistBio      = (raw.artistDisplayBio || "").slice(0, 200);
  const nationality    = (raw.artistNationality || "").slice(0, 100);
  const date           = raw.objectDate || raw.objectBeginDate || "";
  const medium         = (raw.medium || "").slice(0, 200);
  const dimensions     = (raw.dimensions || "").slice(0, 200);
  const classification = (raw.classification || "").slice(0, 100);
  const department     = raw.department || "";
  const url            = raw.objectURL || `https://www.metmuseum.org/art/collection/search/${id}`;

  return { id, title, artist, artistBio, nationality, date, medium,
    dimensions, classification, department, url, thumbnailUrl };
}

/** Objects already downloaded by an earlier run: id -> artwork, or null if unusable. */
function loadCache() {
  const seen = new Map();
  mkdirSync(CACHE_DIR, { recursive: true });
  if (!existsSync(CACHE)) return seen;
  if (Date.now() - statSync(CACHE).birthtimeMs > CACHE_DAYS * 86_400_000) {
    writeFileSync(CACHE, "");
    return seen;
  }
  for (const line of readFileSync(CACHE, "utf8").split("\n")) {
    try {
      const { id, art } = JSON.parse(line);
      seen.set(id, art);
    } catch {
      // Blank, or cut short when the last run stopped. It is simply downloaded again.
    }
  }
  // A cut-short line has no newline, so don't let the next record join onto it.
  appendFileSync(CACHE, "\n");
  return seen;
}

/** Download objects into `seen`, returning the IDs that failed. */
async function download(ids, seen) {
  const failed = [];
  for (const [i, batch] of chunk(ids, CONCURRENCY).entries()) {
    const pace = sleep(BATCH_MS);
    const results = await Promise.allSettled(
      batch.map((id) => fetchJson(`${MET_API}/objects/${id}`))
    );
    let lines = "";
    results.forEach((r, j) => {
      if (r.status === "rejected") return failed.push(batch[j]);
      const art = normalize(r.value);
      seen.set(batch[j], art);
      lines += JSON.stringify({ id: batch[j], art }) + "\n";
    });
    appendFileSync(CACHE, lines);
    if (!lines && batch.length === CONCURRENCY) {
      throw new Error(`the Met API is refusing requests (${results[0].reason.message}). ` +
        "Progress is saved: wait a while, then run this again.");
    }
    if (i % 200 === 0) console.log(`  ${i * CONCURRENCY + batch.length} / ${ids.length}`);
    await pace;
  }
  return failed;
}

seed("met", async () => {
  const list = await fetchJson(`${MET_API}/objects`);
  if (!list?.objectIDs?.length) throw new Error("the Met API returned no object IDs");
  const ids = list.objectIDs;

  const seen = loadCache();
  const todo = ids.filter((id) => !seen.has(id));
  console.log(`${ids.length} objects, ${ids.length - todo.length} already downloaded.`);

  let failed = await download(todo, seen);
  if (failed.length) {
    console.log(`Retrying ${failed.length} that failed...`);
    failed = await download(failed, seen);
  }
  if (failed.length > ids.length * MAX_FAILURES) {
    throw new Error(`${failed.length} objects could not be downloaded. Progress is saved: run this again.`);
  }
  if (failed.length) console.log(`Skipping ${failed.length} objects that could not be downloaded.`);
  return ids.map((id) => seen.get(id)).filter(Boolean);
});
