#!/usr/bin/env node
/**
 * Seeds the Met Museum's public domain works from its Collection API (no key).
 *
 * The API serves one object per request and blocks callers it finds too eager, so this
 * goes gently and takes around four hours, longer if it has to pause. Progress is saved
 * in .seed-cache/ for a week; if it stops, run it again to carry on where it left off.
 * Delete that folder to download everything afresh.
 *
 * Usage (add --dry-run to try it without writing; see lib/seed.mjs):
 *   UPSTASH_REDIS_REST_URL=https://... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-met.mjs
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { fetchJson, seed, sleep, streamCSV } from "./lib/seed.mjs";

const MET_API = "https://collectionapi.metmuseum.org/public/collection/v1";
// The Met's bulk export. It has no image addresses, but it does say which objects are
// public domain, which saves requesting the half that aren't, and where each comes from.
const MET_CSV = "https://media.githubusercontent.com/media/metmuseum/openaccess/master/MetObjects.csv";
const MAX_RATE = 20;    // requests a second
const MIN_RATE = 3;
const MAX_IN_FLIGHT = 20;
const MAX_TRIES = 8;     // per object
const PAUSES = [1, 2, 5, 10, 15, 30, 30]; // minutes, for each block in a row
const MAX_FAILURES = 0.005; // share of objects that may fail before refusing to publish
const CACHE_DIR = new URL("../.seed-cache/", import.meta.url);
const CACHE = new URL("met.jsonl", CACHE_DIR);
const CACHE_DAYS = 7;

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

/**
 * Download objects into `seen`, returning the IDs that failed.
 *
 * The Met's bot protection refuses the odd request at any speed, so a refusal just goes
 * to the back of the queue. When most requests are refused it has blocked us: stop
 * completely for a while, then carry on more slowly.
 */
async function download(ids, seen) {
  const queue = ids.map((id) => ({ id, tries: 0 }));
  const failed = [];
  const running = new Set();
  let recent = []; // outcomes of the last requests, true for success
  let next = 0;
  let done = 0;
  let rate = MAX_RATE;
  let pauses = 0;
  let sinceChange = 0; // successes since the rate last changed

  async function request(job) {
    let ok = true;
    try {
      const art = normalize(await fetchJson(`${MET_API}/objects/${job.id}`, { retries: 0 }));
      seen.set(job.id, art);
      appendFileSync(CACHE, JSON.stringify({ id: job.id, art }) + "\n");
      sinceChange++;
      if (++done % 2000 === 0) {
        const hours = (ids.length - done) / rate / 3600;
        console.log(`  ${done} / ${ids.length}, about ${hours.toFixed(1)} hours left`);
      }
    } catch {
      ok = false;
      if (++job.tries < MAX_TRIES) queue.push(job);
      else failed.push(job.id);
    }
    recent = [...recent.slice(-39), ok];
    return ok;
  }

  while (next < queue.length || running.size) {
    if (recent.length >= 20 && recent.filter((ok) => !ok).length > recent.length / 2) {
      await Promise.all(running);
      rate = Math.max(MIN_RATE, rate / 2);
      sinceChange = 0;
      // One request at a time until the Met lets us back in.
      do {
        if (pauses === PAUSES.length) {
          throw new Error("the Met API is still refusing requests. " +
            "Progress is saved: try again in a few hours, or tomorrow.");
        }
        const minutes = PAUSES[pauses++];
        console.log(`  The Met has blocked us for now. Waiting ${minutes} min, then going slower...`);
        await sleep(minutes * 60_000);
      } while (next < queue.length && !(await request(queue[next++])));
      recent = [];
      continue;
    }
    if (sinceChange >= 1000) {
      sinceChange = 0;
      pauses = 0;
      rate = Math.min(MAX_RATE, rate * 1.25);
    }
    if (next === queue.length || running.size >= MAX_IN_FLIGHT) {
      await Promise.race(running);
      continue;
    }
    const task = request(queue[next++]).finally(() => running.delete(task));
    running.add(task);
    await sleep(1000 / rate);
  }
  return failed;
}

seed("met", async () => {
  const list = await fetchJson(`${MET_API}/objects`);
  if (!list?.objectIDs?.length) throw new Error("the Met API returned no object IDs");

  console.log("Reading the Met's public domain list...");
  const restricted = new Set();
  const extras = new Map(); // object ID -> searchable details the site doesn't show
  for await (const row of streamCSV(MET_CSV)) {
    const id = Number(row["Object ID"]);
    if (row["Is Public Domain"] === "False") restricted.add(id);
    else extras.set(id, { origin: `${row.Culture} ${row.Country}`, keywords: row["Object Name"] });
  }
  if (!restricted.size) throw new Error("the Met's bulk export has changed format");
  // Objects too new for the export are requested anyway; normalize() checks them.
  const ids = list.objectIDs.filter((id) => !restricted.has(id));

  const seen = loadCache();
  const todo = ids.filter((id) => !seen.has(id));
  console.log(`${ids.length} public domain objects, ${ids.length - todo.length} already downloaded.`);

  const failed = await download(todo, seen);
  if (failed.length > ids.length * MAX_FAILURES) {
    throw new Error(`${failed.length} objects could not be downloaded. Progress is saved: run this again.`);
  }
  if (failed.length) console.log(`Skipping ${failed.length} objects that could not be downloaded.`);
  return ids.filter((id) => seen.get(id)).map((id) => ({ ...seen.get(id), ...extras.get(id) }));
});
