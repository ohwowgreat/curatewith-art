// The curate-together board, rebuilt as a Cloudflare Durable Object.
//
// This replaces the PartyKit room (the onConnect/onMessage/onClose trio that used to
// live in party/server.ts). It is the one piece of the site that genuinely needs
// WebSockets and room state, which is why it could not move to the stateless Worker
// with the API routes when PartyKit's custom domain died on 2026-08-18.
//
// One DO instance per room, addressed by idFromName(room) from worker.js. The wire
// protocol extends PartyKit's; public/index.html is the contract:
//   server -> client:  {type:"init", state:{slots, users}}
//                      {type:"slots", slots, removed?}   removed = index another
//                                                        visitor just deleted
//                      {type:"users", users}
//   client -> server:  {type:"set_name", name}
//                      {type:"set_slot", slot, artwork}
//                      {type:"add_slot"}
//                      {type:"remove_slot", slot, id}    id = artwork the sender saw
//                                                        there, null if empty
//                      {type:"update_slots", slots}      whole board: shuffle, clear
//
// Single-slot edits must use the single-slot messages. Sending the whole board for
// them silently undoes whatever other visitors changed in the meantime.
//
// Rooms are open to anyone, so nothing from a client is stored as received: artworks
// are reduced to known fields, and the board and message sizes are bounded. A refused
// edit gets the current board back, so the sender's optimistic view corrects itself.
//
// Differences from the PartyKit room, both deliberate:
//   - Slots persist in DO storage, so a board now survives restarts. PartyKit kept
//     them in memory and lost them whenever the room instance recycled.
//   - Uses the WebSocket hibernation API, so an idle room costs nothing; presence is
//     reconstructed from the surviving sockets' attachments on wake.

type Artwork = Record<string, string>;

type Slots = (Artwork | null)[];

const EMPTY_SLOTS: Slots = [null, null, null, null];

const MAX_SLOTS = 50; // keep in step with MAX_SLOTS in public/index.html
const MAX_MESSAGE_CHARS = 256 * 1024;
const MAX_TEXT = 500;
const MAX_URL = 2000;

const TEXT_FIELDS = new Set([
  "id", "title", "artist", "artistBio", "nationality", "date", "medium",
  "dimensions", "classification", "department", "museum",
]);
const URL_FIELDS = new Set(["url", "thumbnailUrl"]);

/** Reduce untrusted input to a well-formed artwork, or null if it isn't one. */
function cleanArtwork(raw: unknown): Artwork | null {
  if (!raw || typeof raw !== "object") return null;
  const out: Artwork = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") continue;
    if (TEXT_FIELDS.has(key)) out[key] = value.slice(0, MAX_TEXT);
    else if (URL_FIELDS.has(key) && value.length <= MAX_URL && /^https?:\/\//i.test(value)) {
      out[key] = value;
    }
  }
  return out.id ? out : null;
}

function cleanSlots(raw: unknown[]): Slots {
  return raw.slice(0, MAX_SLOTS).map(cleanArtwork);
}

export class CurateRoom {
  ctx: DurableObjectState;
  slots: Slots = [...EMPTY_SLOTS];

  constructor(ctx: DurableObjectState, _env: unknown) {
    this.ctx = ctx;
    // Restore persisted slots before any request is allowed in.
    this.ctx.blockConcurrencyWhile(async () => {
      const stored = await this.ctx.storage.get<Slots>("slots");
      // Cleaned on the way in too: boards saved before validation existed may hold junk.
      if (Array.isArray(stored)) this.slots = cleanSlots(stored);
    });
  }

  /** Presence map rebuilt from the live sockets; survives hibernation. */
  users(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as { id: string; name: string } | null;
      if (att) out[att.id] = att.name;
    }
    return out;
  }

  broadcast(msg: unknown, except?: WebSocket) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try {
        ws.send(data);
      } catch {
        // A socket can die between getWebSockets() and send(); close events clean up.
      }
    }
  }

  sendSlots(ws: WebSocket) {
    ws.send(JSON.stringify({ type: "slots", slots: this.slots }));
  }

  async saveSlots() {
    await this.ctx.storage.put("slots", this.slots);
  }

  isSlot(slot: unknown): slot is number {
    return Number.isInteger(slot) && (slot as number) >= 0 && (slot as number) < this.slots.length;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    const id = crypto.randomUUID();
    // Same order as the PartyKit room: init reflects the users present BEFORE this
    // connection, then the join is announced to everyone including the newcomer.
    server.serializeAttachment({ id, name: `visitor-${id.slice(0, 4)}` });
    this.ctx.acceptWebSocket(server);

    server.send(
      JSON.stringify({ type: "init", state: { slots: this.slots, users: this.users() } })
    );
    this.broadcast({ type: "users", users: this.users() });

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if ((typeof raw === "string" ? raw.length : raw.byteLength) > MAX_MESSAGE_CHARS) {
      this.sendSlots(ws);
      return;
    }

    let msg: {
      type?: string;
      slot?: unknown;
      id?: unknown;
      artwork?: unknown;
      slots?: unknown;
      name?: unknown;
    } | null;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "update_slots" && Array.isArray(msg.slots)) {
      this.slots = cleanSlots(msg.slots);
      await this.saveSlots();
      this.broadcast({ type: "slots", slots: this.slots });
    }

    if (msg.type === "set_slot") {
      const artwork = cleanArtwork(msg.artwork);
      // An explicit null empties the slot; anything else has to be a real artwork.
      if (!this.isSlot(msg.slot) || (!artwork && msg.artwork != null)) {
        this.sendSlots(ws);
        return;
      }
      this.slots[msg.slot] = artwork;
      await this.saveSlots();
      this.broadcast({ type: "slots", slots: this.slots });
    }

    if (msg.type === "add_slot") {
      if (this.slots.length >= MAX_SLOTS) {
        this.sendSlots(ws);
        return;
      }
      this.slots.push(null);
      await this.saveSlots();
      this.broadcast({ type: "slots", slots: this.slots });
    }

    if (msg.type === "remove_slot") {
      // The id check stops a removal from deleting a work someone else just put there.
      if (!this.isSlot(msg.slot) || (this.slots[msg.slot]?.id ?? null) !== (msg.id ?? null)) {
        this.sendSlots(ws);
        return;
      }
      this.slots.splice(msg.slot, 1);
      await this.saveSlots();
      this.broadcast({ type: "slots", slots: this.slots, removed: msg.slot }, ws);
      this.sendSlots(ws);
    }

    if (msg.type === "set_name" && msg.name) {
      const att = ws.deserializeAttachment() as { id: string; name: string };
      ws.serializeAttachment({ ...att, name: String(msg.name).slice(0, 60) });
      this.broadcast({ type: "users", users: this.users() });
    }
  }

  webSocketClose(ws: WebSocket) {
    this.leave(ws);
  }

  webSocketError(ws: WebSocket) {
    this.leave(ws);
  }

  /** The departing socket is still listed by getWebSockets() here, so drop it explicitly. */
  leave(ws: WebSocket) {
    ws.serializeAttachment(null);
    try {
      ws.close(1000);
    } catch {
      // Already fully closed.
    }
    this.broadcast({ type: "users", users: this.users() });
  }
}
