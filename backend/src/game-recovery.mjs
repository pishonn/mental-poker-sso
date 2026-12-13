import { DatabaseSync } from "node:sqlite";
import { closeSync, openSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { RequestError } from "./admission.mjs";

const receiptWaitMs = 15_000;
const intervalMs = 3_000;

/**
 * An outbox for authorized gameplay. The signed calldata is written before
 * broadcast. A successful receipt remains the anchor even while its replacement
 * is pending. All reads that can advance the outbox run on the relay write queue.
 */
export function gameRecovery({ filename, chain, inspect, broadcast, refused, serialize, describe, now = Date.now }) {
  if (filename !== ":memory:") closeSync(openSync(filename, "a", 0o600));
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 2000;
    CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'idle',
      reason TEXT, sealed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS moves (
      number INTEGER PRIMARY KEY, game TEXT NOT NULL, key TEXT NOT NULL,
      payload TEXT NOT NULL, prior TEXT NOT NULL, start INTEGER NOT NULL, parent TEXT,
      tx TEXT, sent_at INTEGER, attempt INTEGER NOT NULL DEFAULT 0,
      block INTEGER, hash TEXT, outcome TEXT,
      UNIQUE (game, key)
    );
    CREATE TABLE IF NOT EXISTS hands (id TEXT PRIMARY KEY, game TEXT NOT NULL);
  `);
  const statement = (sql) => db.prepare(sql);
  const game = statement("SELECT * FROM games WHERE id = ?");
  const enroll = statement("INSERT OR IGNORE INTO games (id) VALUES (?)");
  const live = statement("SELECT id FROM games WHERE sealed = 0");
  const hand = statement("SELECT game FROM hands WHERE id = ?");
  const rememberHand = statement("INSERT OR IGNORE INTO hands (id, game) VALUES (?, ?)");
  const seal = statement("UPDATE games SET sealed = 1 WHERE id = ?");
  const update = statement("UPDATE games SET state = ?, reason = ? WHERE id = ?");
  const entry = statement("SELECT * FROM moves WHERE game = ? AND key = ?");
  const latest = statement("SELECT block, hash FROM moves WHERE game = ? AND hash IS NOT NULL ORDER BY number DESC LIMIT 1");
  const entries = statement("SELECT * FROM moves WHERE game = ? ORDER BY number");
  const earliest = statement("SELECT min(start) AS block FROM moves WHERE game = ?");
  const insert = statement(`INSERT OR IGNORE INTO moves (game, key, payload, prior, start, parent, sent_at)
    SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM moves WHERE game = ? AND hash IS NULL)`);
  const sent = statement("UPDATE moves SET tx = ?, sent_at = ? WHERE number = ?");
  const claim = statement(`UPDATE moves SET sent_at = ?, attempt = attempt + (tx IS NOT NULL), tx = NULL
    WHERE number = ? AND sent_at IS ? AND tx IS ? AND hash IS ? RETURNING attempt`);
  const accept = statement("UPDATE moves SET block = ?, hash = ?, outcome = ?, start = min(start, ?) WHERE number = ?");
  const remove = statement("DELETE FROM moves WHERE number = ? AND hash IS NULL");
  let closed = false;
  let timer;
  let polling = false;
  const replays = new Map();

  function showProgress(id, rows, next) {
    const move = rows[next];
    let replay = replays.get(id);
    if (!replay || replay.done || next < replay.next) {
      const retained = rows[next - 1];
      if (replays.size >= 128) replays.delete(replays.keys().next().value);
      replay = {
        revision: randomUUID(), next, total: rows.length - next, done: false,
        base: retained?.hash ? { block: retained.block, hash: retained.hash } : null, frames: []
      };
      replays.set(id, replay);
    }
    replay.next = next;
    replay.stage = describe(JSON.parse(move.payload));
  }

  function showReceipt(id, row, receipt) {
    const replay = replays.get(id);
    if (!describe || !replay || replay.done) return;
    replay.frames.push({ block: receipt.block, hash: receipt.hash, stage: describe(JSON.parse(row.payload)) });
  }

  function status(id) {
    const row = game.get(id);
    const anchor = row?.state === "idle" ? latest.get(id) : undefined;
    const replay = replays.get(id);
    return { state: row?.state ?? "idle", reason: row?.reason ?? null, tracked: !!row,
      ...(anchor && { anchor }),
      ...(replay && { progress: {
        revision: replay.revision, total: replay.total, stage: replay.stage, base: replay.base,
        frames: replay.frames
      } }) };
  }

  async function observe(row) {
    if (!row.tx) return;
    const receipt = await chain.receipt(row.tx);
    if (!receipt || await chain.blockHash(receipt.block) !== receipt.hash) return;
    if (!receipt.ok) return receipt;
    if (row.outcome !== null && row.outcome !== receipt.outcome) return { different: true };
    accept.run(receipt.block, receipt.hash, receipt.outcome, receipt.block, row.number);
    return receipt;
  }

  async function reconcile(id, head) {
    const match = game.get(id);
    if (!match || match.sealed) return;
    const rows = entries.all(id);
    const lastAccepted = rows.findLastIndex((row) => row.hash !== null);
    let next = lastAccepted + 1;
    let recovering = match.state !== "idle";
    if (lastAccepted >= 0 && await chain.blockHash(rows[lastAccepted].block) !== rows[lastAccepted].hash) {
      recovering = true;
      next = lastAccepted;
      while (next > 0) {
        const previous = rows[next - 1];
        if (await chain.blockHash(previous.block) === previous.hash) break;
        next--;
      }
      if (match.state === "idle") update.run("recovering", null, id);
    }
    const row = rows[next];
    if (!row) {
      if (recovering) {
        update.run("idle", null, id);
        const replay = replays.get(id);
        if (replay) replay.done = true;
      }
      const anchor = rows[lastAccepted];
      if (anchor && head?.finalized >= anchor.block &&
          (await inspect({ id, terminal: head.finalized })).terminal) seal.run(id);
      return;
    }
    if (recovering && describe) showProgress(id, rows, next);
    const observed = await observe(row);
    if (observed?.different) {
      update.run("blocked", "history_changed", id);
      return;
    }
    if (observed?.ok) {
      showReceipt(id, row, observed);
      return { progressed: true };
    }
    if (observed && row.hash === null) {
      remove.run(row.number);
      return { progressed: true };
    }
    if (row.sent_at !== null && now() - row.sent_at < receiptWaitMs) return { pending: row };
    if (row.tx && !observed && await chain.pending(row.tx)) return { pending: row };
    const missingBroadcast = !!row.tx && !observed;

    const payload = JSON.parse(row.payload);
    const current = await inspect({ ...payload, id, start: earliest.get(id).block });
    if (current.fingerprint !== row.prior) {
      // A matching receipt may already be present with a different outer
      // transaction (another payer or an unacknowledged RPC response).
      const found = await chain.find?.({ ...payload, prior: row.prior, outcome: row.outcome,
        parent: row.parent, since: row.start, current });
      if (found) {
        sent.run(found.tx, now(), row.number);
        accept.run(found.block, found.hash, found.outcome, found.block, row.number);
        showReceipt(id, row, found);
        return { progressed: true };
      }
      // An unconfirmed send can expire in ordinary play. Only drop it if the
      // exact block it was prepared against is still on the canonical chain.
      if (!recovering && row.hash === null && row.parent && await chain.blockHash(row.start) === row.parent) {
        remove.run(row.number);
        return { progressed: true };
      }
      update.run("blocked", "history_changed", id);
      return;
    }
    if (payload.timeout && current.time < current.deadline ||
        payload.method === "finalizeClose" && current.time < current.closeAt) {
      if (recovering) update.run("recovering", null, id);
      return { pending: row };
    }
    if (recovering || missingBroadcast) {
      update.run("recovering", null, id);
      if (!recovering && describe) showProgress(id, rows, next);
    }
    try {
      // Keep the same idempotency key after a crash between journaling and sending.
      // Use a new key after an observed broadcast fell out of the chain.
      const claimed = claim.get(now(), row.number, row.sent_at, row.tx, row.hash);
      if (!claimed) return { pending: row };
      const tx = await broadcast({ ...payload, anchor: current, replayKey: claimed.attempt });
      sent.run(tx, now(), row.number);
    } catch (error) {
      if (!refused(error)) throw error;
      if (row.hash !== null) update.run("blocked", "action_unavailable", id);
      else remove.run(row.number);
    }
    return { pending: row };
  }

  async function advance(id, head) {
    let result;
    do { result = await reconcile(id, head); } while (result?.progressed);
    return result;
  }

  async function submit(payload, open, child) {
    const match = game.get(payload.id);
    if (!match && !open) {
      if (payload.method === "finalizeClose") throw new RequestError(409, "session_action_refused");
      return broadcast(payload);
    }
    if (match?.sealed) {
      const existing = entry.get(payload.id, payload.key);
      if (existing?.hash) return existing.tx;
      throw new RequestError(409, "session_action_refused");
    }
    const result = await advance(payload.id);
    const state = status(payload.id).state;
    if (state !== "idle") throw new RequestError(409, "game_recovering");
    const existing = entry.get(payload.id, payload.key);
    if (existing?.tx) return existing.tx;
    if (existing || result?.pending) throw new RequestError(409, "game_transaction_pending");
    const { anchor, send } = await broadcast({ ...payload, prepare: async () =>
      inspect({ ...payload, start: earliest.get(payload.id).block }) });
    const encoded = JSON.stringify(payload);
    if (open) enroll.run(payload.id);
    const stored = insert.run(payload.id, payload.key, encoded, anchor.fingerprint, anchor.block, anchor.hash ?? null, now(), payload.id);
    if (!stored.changes) throw new RequestError(409, "game_transaction_pending");
    if (child) rememberHand.run(child, payload.id);
    const tx = await send();
    sent.run(tx, now(), stored.lastInsertRowid);
    return tx;
  }

  async function poll() {
    if (closed || polling) return;
    polling = true;
    try {
      const head = await chain.head();
      for (const { id } of live.all()) {
        if (closed) break;
        await serialize(() => closed ? undefined : advance(id, head)).catch(() => {});
      }
    } finally {
      polling = false;
      if (closed) db.close();
    }
  }

  function schedule() {
    if (closed) return;
    timer = setTimeout(async () => {
      try { await poll(); }
      catch { /* A failed RPC read is retried on the next poll. */ }
      finally { schedule(); }
    }, intervalMs).unref();
  }
  schedule();

  return {
    status, submit, poll,
    rootOf(id) { return hand.get(id)?.game; },
    current(id) { return serialize(async () => { await advance(id); return status(id); }); },
    close() {
      closed = true;
      clearTimeout(timer);
      if (!polling) db.close();
    }
  };
}
