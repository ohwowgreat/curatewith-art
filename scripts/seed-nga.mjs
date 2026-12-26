#!/usr/bin/env node
/**
 * Seeds the National Gallery of Art's open access works from the CSV files it publishes
 * on GitHub, streamed so they never have to fit in memory.
 *
 * Usage (add --dry-run to try it without writing; see lib/seed.mjs):
 *   UPSTASH_REDIS_REST_URL=https://... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-nga.mjs
 */

import { seed, streamCSV } from "./lib/seed.mjs";

const DATA        = "https://raw.githubusercontent.com/NationalGalleryOfArt/opendata/main/data";
const OBJECTS_CSV = `${DATA}/objects.csv`;
const IMAGES_CSV  = `${DATA}/published_images.csv`;
const PEOPLE_CSV  = `${DATA}/constituents.csv`;
const ROLES_CSV   = `${DATA}/objects_constituents.csv`;

const DEPT_MAP = {
  "DCAM": "American and British Paintings",
  "DCEF": "French and British Paintings",
  "DCGM": "German and Flemish Paintings",
  "DCIT": "Italian and Spanish Paintings",
  "DCN":  "Northern European Paintings",
  "DCPH": "Photographs",
  "DCPG": "Prints and Drawings",
  "DCSM": "Sculpture and Decorative Arts",
};

seed("nga", async () => {
  console.log("Reading published_images.csv...");
  const thumbnails = new Map(); // objectid -> thumbnail of an open access image
  for await (const row of streamCSV(IMAGES_CSV)) {
    const id = row.depictstmsobjectid?.trim();
    const thumb = row.iiifthumburl?.trim();
    if (id && thumb && row.openaccess?.trim() === "1" && !thumbnails.has(id)) thumbnails.set(id, thumb);
  }
  console.log(`  ${thumbnails.size} objects have an open access image.`);

  console.log("Reading the artists' nationalities...");
  const people = new Map(); // constituentid -> nationality
  for await (const row of streamCSV(PEOPLE_CSV)) {
    if (row.nationality?.trim()) people.set(row.constituentid, row.nationality.trim());
  }
  const nationalities = new Map(); // objectid -> its artists' nationalities
  for await (const row of streamCSV(ROLES_CSV)) {
    const nationality = people.get(row.constituentid);
    if (row.roletype !== "artist" || !nationality || !thumbnails.has(row.objectid)) continue;
    if (!nationalities.has(row.objectid)) nationalities.set(row.objectid, new Set());
    nationalities.get(row.objectid).add(nationality);
  }
  if (!nationalities.size) throw new Error("the National Gallery's artist files have changed format");

  console.log("Reading objects.csv...");
  const artworks = [];
  for await (const row of streamCSV(OBJECTS_CSV)) {
    const id = row.objectid?.trim();
    const thumbnailUrl = thumbnails.get(id);
    if (!id || !thumbnailUrl) continue;

    const dept = row.departmentabbr?.trim() || "";
    artworks.push({
      id,
      title:          (row.title || "Untitled").trim().slice(0, 300),
      artist:         (row.attribution || "Unknown").trim().slice(0, 200),
      nationality:    [...(nationalities.get(id) ?? [])].join(", ").slice(0, 100),
      date:           (row.displaydate || "").trim(),
      medium:         (row.medium || "").trim().slice(0, 200),
      dimensions:     (row.dimensions || "").trim().slice(0, 200),
      classification: (row.classification || "").trim(),
      department:     DEPT_MAP[dept] || dept,
      url:            `https://www.nga.gov/collection/art-object-page.${id}.html`,
      thumbnailUrl,
      keywords:       (row.subclassification || "").trim(),
    });
  }
  return artworks;
});
