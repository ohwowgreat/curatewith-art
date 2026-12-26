# curatewith.art

A collaborative art browsing tool built on open museum collections. Browse hundreds of thousands of artworks from six institutions, search across all of them at once, and build a shared "curate together" board in real time with anyone in the same room.

Inspired by [Jess Yin's enterportal.xyz](https://enterportal.xyz).

## What it does

**Search** — search by artist, title, department, type, material, or nationality across MoMA, The Met, Art Institute of Chicago, Cleveland Museum of Art, National Gallery of Art, and the Rijksmuseum simultaneously. Results pull from Redis-indexed open-access collection data seeded from each museum's public API.

**Curate together** — a shared four-slot board synced in real time via WebSocket. Anyone visiting the same URL sees the same board and can add or swap artworks. Online presence (names, visitor count) is shown live in the nav.

## Stack

- **Frontend** — single-file `public/index.html`, vanilla JS, bundled into the Worker as a text module
- **Backend** — `worker.js`, a Cloudflare Worker that serves the page, the artwork queries (`party/api.ts`) and full-size image lookups (`party/resolve.ts`)
- **Shared board** — `party/room.ts`, a Cloudflare Durable Object per room that syncs over WebSocket and saves the board
- **Database** — [Upstash Redis](https://upstash.com) (REST API), filled by the seed scripts

The site used to run on [PartyKit](https://partykit.io). `party/server.ts` and `partykit.json` are left over from that and aren't used.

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

Pushing to `main` deploys everything through GitHub Actions: the page, the API and the shared board all run in the one Cloudflare Worker. `wrangler.toml` holds its settings, including the `curatewith.art/*` route.

The workflow needs two GitHub repository secrets (Settings → Secrets and variables → Actions):

- `CLOUDFLARE_ACCOUNT_ID` — the Cloudflare account that runs the Worker
- `CLOUDFLARE_API_TOKEN` — a Cloudflare API token made from the "Edit Cloudflare Workers" template, with access to `curatewith.art`

If a deploy fails with `Authentication error [code: 10000]`, one of these is wrong or the token has expired.

To deploy from your own computer instead, use Node 22.19 or later:

```bash
npm ci
npx wrangler login
npm run deploy
```

To check the build without publishing, run `npm run deploy -- --dry-run`.

The Worker reads the database with two secrets of its own, stored in Cloudflare rather than GitHub. Deploys keep them, so they only need setting once:

```bash
npx wrangler secret put UPSTASH_REDIS_REST_URL
npx wrangler secret put UPSTASH_REDIS_REST_TOKEN
```
