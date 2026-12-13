import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gameRecovery } from "../src/game-recovery.mjs";
import { RequestError } from "../src/admission.mjs";

function harness(t) {
  let timestamp = 0;
  let branch = 0;
  let blocks = [];
  let txs = new Map();
  let pending = new Map();
  let track;
  const submissions = [];
  const move = (key, method = "relay", options) => ({ id: "game", key, method, args: `signed:${key}`, ...options });
  const mine = (tx, key = pending.get(tx)) => {
    const block = blocks.length + 1;
    const hash = `block:${branch}:${block}`;
    blocks.push({ hash, key });
    txs.set(tx, { ok: true, block, hash, outcome: key });
    pending.delete(tx);
  };
  const directory = mkdtempSync(join(tmpdir(), "mental-poker-replay-"));
  const options = {
    filename: join(directory, "journal.sqlite"),
    now: () => timestamp,
    serialize: (run) => Promise.resolve().then(run),
    refused: (error) => error instanceof RequestError,
    chain: {
      head: async () => ({}),
      blockHash: async (block) => blocks[block - 1]?.hash,
      receipt: async (tx) => txs.get(tx),
      pending: async (tx) => pending.has(tx)
    },
    async inspect() {
      return { fingerprint: blocks.map(({ key }) => key).join(","), block: blocks.length,
        time: timestamp / 1000, deadline: 100, closeAt: 200 };
    },
    async broadcast(payload) {
      const send = async () => {
        const tx = `tx:${submissions.length}`;
        pending.set(tx, payload.key);
        submissions.push({ tx, action: payload.args, replayKey: payload.replayKey });
        return tx;
      };
      return payload.prepare ? { anchor: await payload.prepare(), send } : send();
    }
  };
  const start = () => { track = gameRecovery(options); return track; };
  const reorg = (keep) => {
    branch++;
    timestamp += 16_000;
    blocks = blocks.slice(0, keep);
    txs = new Map([...txs].filter(([, { block }]) => block <= keep));
    pending = new Map();
  };
  const play = async (key, method, extra) => {
    const tx = await track.submit(move(key, method, extra), key === "open");
    mine(tx);
    await track.poll();
    return tx;
  };
  t.after(() => {
    track.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { start, move, mine, play, reorg, submissions, tick(ms) { timestamp += ms; } };
}

test("replays only the missing suffix, using the saved signed input for every stage", async (t) => {
  const h = harness(t);
  const game = h.start();
  const stages = [
    ["open", "openCertifiedMatchWithKeys"], ["shuffle"], ["hole shares"], ["preflop bet"],
    ["flop shares"], ["turn shares"], ["river shares"], ["showdown", "certifyShowdown"],
    ["reveal"], ["settlement", "finalize"], ["close", "finalizeClose"]
  ];
  for (const [key, method] of stages) await h.play(key, method);
  h.tick(201_000);
  h.reorg(3);
  await game.poll();
  assert.equal(game.status("game").state, "recovering");
  await assert.rejects(game.submit(h.move("new bet")), { code: "game_recovering" });
  for (const [key] of stages.slice(3)) {
    const newest = h.submissions.at(-1);
    assert.equal(newest.action, `signed:${key}`);
    assert.equal(newest.replayKey, 1);
    h.mine(newest.tx);
    await game.poll();
  }
  assert.equal(game.status("game").state, "idle");
  assert.equal(h.submissions.length, stages.length * 2 - 3);
  assert.equal(game.status("game").anchor.block, stages.length);
});

test("an opening erased from the chain is replayed across a server restart", async (t) => {
  const h = harness(t);
  const old = h.start();
  await h.play("open", "openCertifiedMatchWithHandoffs");
  await h.play("first shuffle");
  old.close();
  h.reorg(0);
  const restarted = h.start();
  await restarted.poll();
  assert.equal(restarted.status("game").state, "recovering");
  assert.equal(h.submissions.at(-1).action, "signed:open");
  h.mine(h.submissions.at(-1).tx);
  await restarted.poll();
  assert.equal(h.submissions.at(-1).action, "signed:first shuffle");
  h.mine(h.submissions.at(-1).tx);
  await restarted.poll();
  assert.equal(restarted.status("game").state, "idle");
});

test("rejects a new betting history even if a signed call still has the same sequence", async (t) => {
  const h = harness(t);
  const game = h.start();
  await h.play("open", "openBudgetMatch");
  await h.play("bet one wei");
  await h.play("signed call at sequence 8");
  h.reorg(1);
  h.mine("external bet", "bet two wei");
  await game.poll();
  assert.deepEqual(game.status("game"), { state: "blocked", reason: "history_changed", tracked: true });
  assert.equal(h.submissions.length, 3);
  await assert.rejects(game.submit(h.move("new bet")), { code: "game_recovering" });
});

test("a timeout is replayed after the replacement chain reaches the new deadline", async (t) => {
  const h = harness(t);
  const game = h.start();
  await h.play("open", "openBudgetMatch");
  await h.play("timeout", "finalize", { timeout: true });
  h.reorg(1);
  await game.poll();
  assert.equal(game.status("game").state, "recovering");
  assert.equal(h.submissions.length, 2);
  h.tick(84_000);
  await game.poll();
  assert.equal(h.submissions.at(-1).action, "signed:timeout");
  h.mine(h.submissions.at(-1).tx);
  await game.poll();
  assert.equal(game.status("game").state, "idle");
});
