# curatewith.art

A collaborative art browsing tool built on open museum collections. Browse hundreds of thousands of artworks from five institutions, search across all of them at once, and build a shared "curate together" board in real time with anyone in the same room.

Inspired by [Jess Yin's enterportal.xyz](https://enterportal.xyz).

## What it does

**Search** — full-text search across MoMA, The Met, Art Institute of Chicago, Cleveland Museum of Art, and National Gallery of Art simultaneously. Results pull from Redis-indexed open-access collection data seeded from each museum's public API.

**Curate together** — a shared four-slot board synced in real time via WebSocket. Anyone visiting the same URL sees the same board and can add or swap artworks. Online presence (names, visitor count) is shown live in the nav.

## Stack

- **Frontend** — single-file `public/index.html`, vanilla JS, bundled into the Worker as a text module
- **HTTP backend** — `worker.js`, a Cloudflare Worker serving the site, artwork queries (`party/api.ts`), and image resolution (`party/resolve.ts`)
- **Collaboration** — `party/room.ts`, a Cloudflare Durable Object for each room, with WebSocket synchronization and persistent board storage
- **Database** — [Upstash Redis](https://upstash.com) (REST API), shared with museum seed data

The app runs on your own Cloudflare account. Hosted PartyKit is no longer required; `party/server.ts` and `partykit.json` are legacy files and are not used by the Worker deployment.

## Museum data

All collections are open-access. Seed scripts in `scripts/` pull from each museum's public API and write into Redis.

```bash
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-moma.mjs
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-met.mjs
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-aic.mjs
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-cma.mjs
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/seed-nga.mjs
```

## Deploy

Install dependencies, then configure the two Redis secrets on the Cloudflare Worker if they are not already set:

```bash
npm ci
npx wrangler secret put UPSTASH_REDIS_REST_URL
npx wrangler secret put UPSTASH_REDIS_REST_TOKEN
```

Deploy the Worker, including its `CurateRoom` Durable Object binding and migrations:

```bash
npm run deploy
```

`wrangler.toml` configures the `curatewith.art/*` route. To check the production bundle without deploying, run `npm run deploy -- --dry-run`.

GitHub Actions deploys the Worker on pushes to `main` and manual workflow runs. Configure these GitHub repository secrets:

- `CLOUDFLARE_ACCOUNT_ID` — the account hosting the Worker and Durable Objects
- `CLOUDFLARE_API_TOKEN` — a token with Worker deployment and route permissions for `curatewith.art`

The Redis values are Worker secrets, configured separately with the commands above. `PARTYKIT_TOKEN` is no longer used.
