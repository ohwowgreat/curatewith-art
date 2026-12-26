# curatewith.art

A collaborative art browsing tool built on open museum collections. Browse hundreds of thousands of artworks from six institutions, search across all of them at once, and build a shared "curate together" board in real time with anyone in the same room.

Inspired by [Jess Yin's enterportal.xyz](https://enterportal.xyz).

## What it does

**Search** — search by artist, title, department, type, material, or nationality across MoMA, The Met, Art Institute of Chicago, Cleveland Museum of Art, National Gallery of Art, and the Rijksmuseum simultaneously. Results pull from Redis-indexed open-access collection data seeded from each museum's public API.

**Curate together** — a shared four-slot board synced in real time via WebSocket. Anyone visiting the same URL sees the same board and can add or swap artworks. Online presence (names, visitor count) is shown live in the nav.

## Stack

- **Frontend** — single-file `public/index.html`, vanilla JS, no build step
- **Backend** — `party/server.ts`, a [PartyKit](https://partykit.io) edge server handling both HTTP artwork queries and WebSocket room state
- **Database** — [Upstash Redis](https://upstash.com) (REST API), shared with museum seed data
- **Proxy** — `worker.js`, a Cloudflare Worker that routes `curatewith.art` to the PartyKit deployment

## Museum data

All collections are open-access. Seed scripts in `scripts/` pull from each museum's public API or data files and write into Redis.

```bash
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-moma.mjs
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-met.mjs
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-aic.mjs
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-cma.mjs
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-nga.mjs
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-rijks.mjs
```

Add `--dry-run` to download and report without writing anything; it needs no Redis credentials. Each run prints roughly how many Redis commands and how much storage it needs, so check that against your Upstash plan first.

The site stays up while a script runs: new data is written alongside the old, swapped in, and only then are old records removed. A script changes nothing if the download is incomplete, or if the collection would shrink by more than 20% (`--force` overrides that).

Most take a few minutes. Chicago takes about half an hour because of its rate limit. The Met takes four hours or more: its API serves one object at a time and blocks callers that go too fast, so the script goes gently and waits out any block. The Rijksmuseum takes about an hour, because it has about 740,000 public domain works. If either of those two stops, run it again and it carries on where it left off.

## Deploy

```bash
npx wrangler deploy
```

This deploys everything: the page, the API and the shared board all run in the one Cloudflare Worker. Pushing to `main` does the same through GitHub Actions.

Required secrets (set via `npx wrangler secret put KEY`): `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`
