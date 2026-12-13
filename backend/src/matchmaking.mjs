import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { createRequire } from "node:module";
import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { RequestError } from "./admission.mjs";

const { Contract, Wallet, utils } = createRequire(import.meta.url)("ethers");
const bytes32 = /^0x[0-9a-f]{64}$/i;
const address = /^0x[0-9a-f]{40}$/i;
const sig = /^0x[0-9a-f]{130}$/i;
const halfOrder = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const seconds = () => Math.floor(Date.now() / 1000);
const approvalSeconds = 60;
const proposalSignatureSeconds = 240;
const enrollmentSeconds = 180;
const prefundedEnrollmentSeconds = 7200;
const certifiedRecoverySeconds = 7100;
const recoveryMarginSeconds = 1800;
const waitingHeartbeatSeconds = 75;
const cooldownHistorySeconds = 600;
const cooldowns = [30, 60, 120];
const badRequest = () => new RequestError(400, "invalid_request");
const invalidSignature = () => new RequestError(403, "invalid_signature");

const enrollmentTypes = { QueueEnrollment: [
  { name: "wallet", type: "address" }, { name: "maxWei", type: "uint256" },
  { name: "nonce", type: "bytes32" }, { name: "expiresAt", type: "uint64" }
] };
const prefundedEnrollmentTypes = { PrefundedEnrollment: [
  ...enrollmentTypes.QueueEnrollment, { name: "gasCap", type: "uint128" }
] };
const certifiedEnrollmentTypes = { CertifiedEnrollment: [
  ...prefundedEnrollmentTypes.PrefundedEnrollment, { name: "ticketNumber", type: "uint64" }
] };
const proposalTypes = { MatchProposal: [
  { name: "proposalId", type: "bytes32" }, { name: "roster", type: "bytes32" }, { name: "expiresAt", type: "uint64" }
] };
const sessionTypes = { MatchConsent: [...proposalTypes.MatchProposal, { name: "sessionKey", type: "address" }] };
const budgetTypes = { BudgetMatchConsent: [...sessionTypes.MatchConsent, { name: "gasCap", type: "uint128" }] };
const seriesTypes = { SeriesMatchConsent: [...budgetTypes.BudgetMatchConsent, { name: "hands", type: "uint8" }] };
const hasSigner = (domain, types, message, signature, wallet) => {
  try {
    return typeof signature === "string" && sig.test(signature)
      && (signature.endsWith("1b") || signature.endsWith("1c"))
      && BigInt("0x" + signature.slice(66, 130)) <= halfOrder
      && utils.verifyTypedData(domain, types, message, signature) === wallet;
  } catch { return false; }
};
const proposalMessage = (proposalId, expiresAt, entries) => ({
  proposalId, expiresAt, roster: utils.keccak256(utils.defaultAbiCoder.encode(
    ["address[]", "uint256[]"], [entries.map((e) => e.wallet), entries.map((e) => e.maxWei)]
  ))
});

export function createMatchmaking({ filename, chainId, table, signer, policy, beforeEnroll, beforeApprove, proposalUsed, finishedLocalMatch, openMatch, checkRegistration,
  preparation, certifiedFunding, gasCap = 0n, hands, threeWalletDemo = false, now = seconds, pickIndex = randomInt }) {
  const { seats, minimumWei, maximumWei, bands } = policy;
  const upfrontFunding = preparation || certifiedFunding;
  if (certifiedFunding) assert.ok(filename !== ":memory:" && openMatch && seats === 3, "Certified funding requires a persistent three-seat issuer");
  if (checkRegistration) assert.ok(certifiedFunding, "Batched keys require certified funding");
  if (threeWalletDemo) assert.equal(seats, 3, "Three-wallet matchmaking requires a three-seat table");
  const minimumCandidates = threeWalletDemo ? seats : seats + 1;
  const domain = { name: "MentalPokerMatch", version: "1", chainId, verifyingContract: table };
  if (filename !== ":memory:") closeSync(openSync(filename, "a", 0o600));
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 2000;
    CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, expiry INTEGER NOT NULL, approve_by INTEGER);
    CREATE TABLE IF NOT EXISTS entries (
      nonce TEXT PRIMARY KEY, wallet TEXT NOT NULL, maxWei TEXT NOT NULL, band INTEGER NOT NULL,
      expiry INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      proposal TEXT REFERENCES proposals(id), seat INTEGER, approval TEXT, last_seen INTEGER, queued_at INTEGER,
      offer_seen INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS active_wallet ON entries(wallet) WHERE active = 1;
    CREATE INDEX IF NOT EXISTS match_candidates ON entries(band, active, proposal);
    CREATE TABLE IF NOT EXISTS draw_windows (band INTEGER PRIMARY KEY, draw_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS offer_cooldowns (
      wallet TEXT PRIMARY KEY, strikes INTEGER NOT NULL, last_strike INTEGER NOT NULL, retry_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS funding_locks (id TEXT PRIMARY KEY, expiry INTEGER NOT NULL, authorization TEXT);
    CREATE TABLE IF NOT EXISTS signed_tickets (wallet TEXT NOT NULL, serial TEXT NOT NULL, proposal TEXT NOT NULL,
      PRIMARY KEY (wallet, serial));
  `);
  db.exec("BEGIN IMMEDIATE");
  try {
    const columns = new Set(db.prepare("PRAGMA table_info(entries)").all().map(({ name }) => name));
    if (openMatch && !columns.has("sessionKey")) db.exec("ALTER TABLE entries ADD COLUMN sessionKey TEXT");
    if (checkRegistration && !columns.has("registration")) db.exec("ALTER TABLE entries ADD COLUMN registration TEXT");
    if (checkRegistration && !columns.has("registration_signature")) db.exec("ALTER TABLE entries ADD COLUMN registration_signature TEXT");
    if (preparation && !columns.has("enrollment_signature")) db.exec("ALTER TABLE entries ADD COLUMN enrollment_signature TEXT");
    if (!columns.has("ticket_serial")) db.exec("ALTER TABLE entries ADD COLUMN ticket_serial TEXT");
    if (certifiedFunding?.handoff && !columns.has("fold_handoff")) db.exec("ALTER TABLE entries ADD COLUMN fold_handoff TEXT");
    if (!columns.has("last_seen")) db.exec("ALTER TABLE entries ADD COLUMN last_seen INTEGER");
    if (!columns.has("queued_at")) db.exec("ALTER TABLE entries ADD COLUMN queued_at INTEGER");
    if (!columns.has("cancelled_proposal")) db.exec("ALTER TABLE entries ADD COLUMN cancelled_proposal TEXT");
    if (!columns.has("offer_seen")) {
      db.exec("ALTER TABLE entries ADD COLUMN offer_seen INTEGER NOT NULL DEFAULT 0");
      db.exec("UPDATE entries SET offer_seen = 1 WHERE proposal IS NOT NULL");
    }
    const proposalColumns = new Set(db.prepare("PRAGMA table_info(proposals)").all().map(({ name }) => name));
    if (!proposalColumns.has("salt")) db.exec("ALTER TABLE proposals ADD COLUMN salt TEXT");
    if (!proposalColumns.has("approve_by")) {
      db.exec("ALTER TABLE proposals ADD COLUMN approve_by INTEGER");
      db.exec("UPDATE proposals SET approve_by = expiry");
    }
    const time = now();
    db.prepare("UPDATE entries SET last_seen = COALESCE(last_seen, ?), queued_at = COALESCE(queued_at, ?) WHERE active = 1").run(time, time);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); db.close(); throw error; }
  const sql = (query, ...args) => db.prepare(query).run(...args);
  const all = (query, ...args) => db.prepare(query).all(...args);
  const get = (query, ...args) => db.prepare(query).get(...args);
  const roster = (id) => all("SELECT * FROM entries WHERE proposal = ? ORDER BY seat", id);
  const closeProposal = (id, time, keep, cancelled = false) => {
    for (const entry of roster(id)) {
      const requeued = keep(entry);
      sql(`UPDATE entries SET active = ?, queued_at = ?, last_seen = COALESCE(?, last_seen), proposal = NULL, seat = NULL, approval = NULL, offer_seen = 0,
        cancelled_proposal = COALESCE(?, cancelled_proposal)${openMatch ? ", sessionKey = NULL" : ""}${checkRegistration ? ", registration = NULL, registration_signature = NULL" : ""} WHERE nonce = ?`,
        requeued ? 1 : 0, time, cancelled && requeued ? time : null, cancelled && requeued ? id : null, entry.nonce);
    }
    if (certifiedFunding) sql("DELETE FROM funding_locks WHERE id = ? AND authorization IS NULL", id);
    sql("DELETE FROM proposals WHERE id = ?", id);
  };
  function recordOfferMiss(wallet, time) {
    const previous = get("SELECT strikes, last_strike FROM offer_cooldowns WHERE wallet = ?", wallet);
    const strikes = previous && time - previous.last_strike < cooldownHistorySeconds
      ? Math.min(previous.strikes + 1, cooldowns.length) : 1;
    sql(`INSERT INTO offer_cooldowns(wallet, strikes, last_strike, retry_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(wallet) DO UPDATE SET strikes = excluded.strikes, last_strike = excluded.last_strike, retry_at = excluded.retry_at`,
    wallet, strikes, time, time + cooldowns[strikes - 1]);
  }
  function tick() {
    const time = now();
    for (const { id, expiry, approve_by } of all(
      "SELECT id, expiry, approve_by FROM proposals WHERE (approve_by > 0 AND approve_by <= ?) OR expiry <= ? ORDER BY approve_by, expiry",
      time, time + (preparation ? recoveryMarginSeconds : 0)
    )) {
      const members = roster(id);
      const approved = members.filter((e) => e.approval).length;
      if (approved === seats && expiry > time && (!preparation || expiry - time > recoveryMarginSeconds)) continue;
      if (approve_by > 0) for (const member of members) if (!member.approval) recordOfferMiss(member.wallet, approve_by);
      // Expired offers release the players who responded. A fully signed offer
      // may have been submitted already, so those entries require a new enrollment.
      closeProposal(id, time, (e) => !preparation && approved < seats && Boolean(e.approval));
    }
    sql("UPDATE entries SET active = 0 WHERE active = 1 AND proposal IS NULL AND last_seen <= ?", time - waitingHeartbeatSeconds);
    if (preparation) {
      // Legacy preparations carry a signed enrollment deadline and must release their funding lock first.
      sql("UPDATE entries SET active = 0 WHERE active = 1 AND proposal IS NULL AND cancelled_proposal IS NOT NULL AND expiry <= ?", time);
    }
    sql("DELETE FROM draw_windows WHERE NOT EXISTS (SELECT 1 FROM entries WHERE band = draw_windows.band AND active = 1 AND proposal IS NULL)");
    sql("DELETE FROM offer_cooldowns WHERE last_strike <= ?", time - cooldownHistorySeconds);
    sql("DELETE FROM entries WHERE active = 0 AND expiry <= ?", time);
    return time;
  }
  function propose(band, time, draw) {
    const window = get("SELECT draw_at FROM draw_windows WHERE band = ?", band);
    if (window && (!draw || time < window.draw_at)) return;
    if (!get("SELECT 1 FROM entries WHERE band = ? AND active = 1 AND proposal IS NULL LIMIT 1", band)) return;
    // Crossing the threshold does not trigger a draw or reveal an arrival.
    sql(`INSERT INTO draw_windows(band, draw_at) VALUES (?, ?)
      ON CONFLICT(band) DO UPDATE SET draw_at = excluded.draw_at`, band, time + 6 + pickIndex(5));
    if (!window) return;
    const candidates = all(`SELECT nonce, expiry, ticket_serial FROM entries
      WHERE band = ? AND active = 1 AND proposal IS NULL AND queued_at < ? AND expiry > ?
      ${preparation ? "AND NOT EXISTS (SELECT 1 FROM funding_locks WHERE id = entries.cancelled_proposal)" : ""}
      ORDER BY rowid`,
      band, window.draw_at, preparation ? time + recoveryMarginSeconds + approvalSeconds : 0);
    if (candidates.length < minimumCandidates) return;
    for (let i = candidates.length - 1; i > 0; --i) {
      const j = pickIndex(i + 1);
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }
    for (let offset = 0; offset + seats <= candidates.length; offset += seats) {
      const selected = candidates.slice(offset, offset + seats);
      const salt = "0x" + randomBytes(32).toString("hex");
      const id = certifiedFunding
        ? utils.keccak256(utils.defaultAbiCoder.encode(["bytes32", "uint64[3]"], [salt, selected.map((entry) => entry.ticket_serial)]))
        : salt;
      const expiry = certifiedFunding ? time + certifiedRecoverySeconds
        : preparation ? Math.min(...selected.map((entry) => entry.expiry)) : time + proposalSignatureSeconds;
      sql("INSERT INTO proposals(id, expiry, approve_by, salt) VALUES (?, ?, ?, ?)", id, expiry, preparation ? 0 : time + approvalSeconds, salt);
      if (upfrontFunding) sql("INSERT INTO funding_locks(id, expiry) VALUES (?, ?)", id, expiry);
      selected.forEach(({ nonce }, seat) =>
        sql("UPDATE entries SET proposal = ?, seat = ? WHERE nonce = ?", id, seat, nonce));
    }
  }
  function status(entry) {
    if (!entry?.active) return { state: "idle" };
    const prior = entry.cancelled_proposal ? { cancelledProposalId: entry.cancelled_proposal } : {};
    if (!entry.proposal) return { state: "waiting", maxWei: entry.maxWei, ...prior };
    const members = roster(entry.proposal);
    const deadline = get("SELECT expiry, approve_by, salt FROM proposals WHERE id = ?", entry.proposal);
    if (deadline.approve_by === 0) return { state: "waiting", maxWei: entry.maxWei, ...prior };
    const statement = proposalMessage(entry.proposal, deadline.expiry, members);
    const approved = members.filter((e) => e.approval).length;
    const result = { state: approved === seats ? "ready" : entry.approval ? "approved" : "offered", maxWei: entry.maxWei,
      proposalId: statement.proposalId, expiresAt: statement.expiresAt, approved, submitter: members[0].wallet,
      wallets: members.map((e) => e.wallet), maxWeis: members.map((e) => e.maxWei),
      ...prior,
      ...(approved < seats && { approveBy: deadline.approve_by }),
      ...(gasCap && { gasCap: gasCap.toString() }), ...(hands && { hands }),
      ...(checkRegistration && { batchKeys: true }),
      ...(certifiedFunding && { salt: deadline.salt, ticketNumbers: members.map((e) => e.ticket_serial) }) };
    if (result.state === "ready") {
      if (certifiedFunding && !members.every((e) =>
        get("SELECT proposal FROM signed_tickets WHERE wallet = ? AND serial = ?", e.wallet, e.ticket_serial)?.proposal === entry.proposal)) {
        throw new RequestError(409, "ticket_already_assigned");
      }
      const digest = utils._TypedDataEncoder.hash(domain, proposalTypes, statement);
      result.approvals = members.map((e) => e.approval);
      result.issuerSignature = utils.joinSignature(signer._signingKey().signDigest(digest));
      if (openMatch) result.sessionKeys = members.map((e) => e.sessionKey);
      if (checkRegistration) {
        result.registrations = members.map((e) => e.registration);
        result.registrationSignatures = members.map((e) => e.registration_signature);
      }
      if (certifiedFunding?.handoff && members.some((e) => e.fold_handoff)) {
        result.handoffs = members.map((e) => e.fold_handoff ? JSON.parse(e.fold_handoff) : null);
      }
    }
    return result;
  }
  const working = new Set();
  let timer;
  let closed = false;
  async function advance({ id, expiry, authorization, approve_by }) {
    if (working.has(id)) return;
    working.add(id);
    try {
      const state = await (preparation ?? certifiedFunding).state(id);
      if (closed) return;
      if (state.safeActive) {
        sql("DELETE FROM funding_locks WHERE id = ?", id);
      } else if (certifiedFunding) {
        if (state.chainTime >= expiry) sql("DELETE FROM funding_locks WHERE id = ?", id);
        else if (authorization && !state.active) await openMatch(JSON.parse(authorization));
      } else if (state.chainTime >= expiry) {
        if (state.reserved) await preparation.release(id);
        else if (!state.active && state.safeRoster === utils.hexZeroPad("0x", 32)) sql("DELETE FROM funding_locks WHERE id = ?", id);
      } else if (authorization) {
        if (state.reserved && !state.active) await openMatch(JSON.parse(authorization));
      } else if (approve_by === 0 && expiry > now() + recoveryMarginSeconds + approvalSeconds) {
        const members = roster(id);
        const statement = proposalMessage(id, expiry, members);
        if (state.reserved) {
          if (state.safeRoster === statement.roster) sql("UPDATE proposals SET approve_by = ? WHERE id = ? AND approve_by = 0",
            now() + approvalSeconds, id);
        } else if (!state.active && members.length === seats) {
          const issuerSignature = utils.joinSignature(signer._signingKey().signDigest(utils._TypedDataEncoder.hash(domain, proposalTypes, statement)));
          await preparation.reserve({ ...statement, wallets: members.map((e) => e.wallet), maxWeis: members.map((e) => e.maxWei),
            issuerSignature }, members.map((e) => [e.nonce, e.expiry, e.enrollment_signature]));
        }
      }
    } finally { working.delete(id); }
  }
  async function maintain() {
    try {
      const work = all(`SELECT f.*, p.approve_by FROM funding_locks f LEFT JOIN proposals p ON p.id = f.id
        WHERE f.authorization IS NOT NULL OR p.approve_by = 0 OR f.expiry <= ? ORDER BY f.rowid`, now());
      for (const row of work) {
        if (closed) return;
        await advance(row).catch(() => {});
      }
    } finally {
      if (!closed) timer = setTimeout(maintain, 4000).unref();
    }
  }
  if (upfrontFunding) timer = setTimeout(maintain, 0).unref();
  return {
    certifiedFunding: !!certifiedFunding,
    batchKeys: !!checkRegistration,
    async request(action, body) {
      if (typeof body.wallet !== "string" || !address.test(body.wallet) || typeof body.nonce !== "string" || !bytes32.test(body.nonce))
        throw badRequest();
      const wallet = utils.getAddress(body.wallet.toLowerCase()), nonce = body.nonce.toLowerCase();
      let band, maxWei, ticketNumber, foldHandoff, finishedProposal;
      if (action === "enroll") {
        if (typeof body.maxWei !== "string" || !/^[1-9][0-9]{0,38}$/.test(body.maxWei)
            || !Number.isSafeInteger(body.expiresAt) || now() >= body.expiresAt ||
            body.expiresAt > now() + (upfrontFunding ? prefundedEnrollmentSeconds : enrollmentSeconds))
          throw badRequest();
        maxWei = BigInt(body.maxWei);
        band = bands.length ? bands.findIndex((bound) => maxWei <= bound) : 0;
        if (band < 0 || maxWei < minimumWei || maxWei > maximumWei) throw badRequest();
        if (certifiedFunding) {
          ticketNumber = body.ticketNumber;
          if (typeof ticketNumber !== "string" || !/^[1-9][0-9]{0,19}$/.test(ticketNumber) || BigInt(ticketNumber) >= 1n << 64n) throw badRequest();
        }
        if (!hasSigner(domain, certifiedFunding ? certifiedEnrollmentTypes : preparation ? prefundedEnrollmentTypes : enrollmentTypes,
          { wallet, maxWei, nonce, expiresAt: body.expiresAt, ...(upfrontFunding && { gasCap: gasCap.toString() }),
            ...(certifiedFunding && { ticketNumber }) }, body.signature, wallet))
          throw invalidSignature();
        const bandMinimum = upfrontFunding ? maxWei : band > 0 ? bands[band - 1] + 1n : minimumWei;
        foldHandoff = await beforeEnroll(wallet, bandMinimum > minimumWei ? bandMinimum : minimumWei, ticketNumber);
        // The previous tab may have closed at settlement before sending complete.
        if (finishedLocalMatch) {
          const previous = get("SELECT proposal FROM entries WHERE wallet = ? AND active = 1 AND nonce <> ?", wallet, nonce);
          if (previous?.proposal && await finishedLocalMatch(previous.proposal)) finishedProposal = previous.proposal;
        }
      }
      if (action === "approve-session" && openMatch) {
        if (!address.test(body.sessionKey ?? "") || /^0x0{40}$/i.test(body.sessionKey)) throw badRequest();
        const participants = roster(body.proposalId);
        const participant = participants.find((e) => e.wallet === wallet && e.nonce === nonce);
        const offer = get("SELECT expiry, approve_by FROM proposals WHERE id = ?", body.proposalId);
        if (!participant || !offer || offer.approve_by <= now()) throw new RequestError(409, "proposal_changed");
        const key = utils.getAddress(body.sessionKey.toLowerCase());
        const statement = proposalMessage(body.proposalId, offer.expiry, participants);
        const consent = { ...statement, sessionKey: key, ...(gasCap && { gasCap: gasCap.toString() }), ...(hands && { hands }) };
        if (!hasSigner(domain, hands ? seriesTypes : gasCap ? budgetTypes : sessionTypes, consent, body.signature, wallet)) throw invalidSignature();
        const stake = participants.map((e) => BigInt(e.maxWei)).reduce((a, b) => a < b ? a : b);
        if (certifiedFunding) await certifiedFunding.checkTicket(wallet, participant.ticket_serial, BigInt(participant.maxWei) + gasCap);
        else if (!preparation) await beforeApprove(wallet, stake + gasCap);
        if (checkRegistration) await checkRegistration({ wallet, proposalId: body.proposalId, key,
          registration: body.registration, registrationSignature: body.registrationSignature });
      }
      if (action === "open-session") {
        if (!openMatch) throw badRequest();
        const entry = get("SELECT * FROM entries WHERE wallet = ? AND nonce = ? AND active = 1", wallet, nonce);
        if (!entry || entry.proposal !== body.proposalId) throw new RequestError(409, "proposal_changed");
        const ready = status(entry);
        if (ready.state !== "ready" || ready.expiresAt <= now()) throw new RequestError(409, "proposal_changed");
        return { ...ready, transactionHash: await openMatch(ready) };
      }
      if (action === "complete") {
        const current = get("SELECT proposal FROM entries WHERE wallet = ? AND nonce = ? AND active = 1", wallet, nonce);
        if (!current?.proposal || current.proposal !== body.proposalId) return { state: "idle" };
        if (!await proposalUsed(current.proposal)) throw new RequestError(409, "match_not_confirmed");
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const time = tick();
        const lookup = () => get("SELECT * FROM entries WHERE wallet = ? AND nonce = ?", wallet, nonce);
        let entry = lookup();
        if (action === "enroll" && !entry) {
          if (time >= body.expiresAt) throw badRequest();
          if (finishedProposal && get("SELECT 1 FROM entries WHERE wallet = ? AND active = 1 AND proposal = ?", wallet, finishedProposal))
            closeProposal(finishedProposal, time, () => false);
          if (get("SELECT 1 FROM entries WHERE wallet = ? AND active = 1", wallet))
            throw new RequestError(409, "already_waiting");
          const cooldown = get("SELECT retry_at FROM offer_cooldowns WHERE wallet = ? AND retry_at > ?", wallet, time);
          if (cooldown) throw new RequestError(409, "offer_cooldown", cooldown.retry_at - time);
          if (get("SELECT count(*) AS n FROM entries WHERE active = 1").n >= 512)
            throw new RequestError(429, "queue_full");
          if (certifiedFunding && get("SELECT 1 FROM signed_tickets WHERE wallet = ? AND serial = ?", wallet, ticketNumber))
            throw new RequestError(409, "ticket_already_assigned");
          sql("INSERT INTO entries(nonce,wallet,maxWei,band,expiry,last_seen,queued_at,ticket_serial) VALUES (?,?,?,?,?,?,?,?)",
            nonce, wallet, body.maxWei, band, body.expiresAt, time, time, ticketNumber ?? null);
          if (certifiedFunding?.handoff && foldHandoff) sql("UPDATE entries SET fold_handoff = ? WHERE nonce = ?", JSON.stringify(foldHandoff), nonce);
          if (preparation) sql("UPDATE entries SET enrollment_signature = ? WHERE nonce = ?", body.signature, nonce);
          entry = lookup();
        }
        if (entry?.active) sql("UPDATE entries SET last_seen = ? WHERE nonce = ?", time, nonce);
        if (entry?.active && action === "cancel") {
          if (entry.proposal) {
            if (roster(entry.proposal).every((e) => e.approval)) throw new RequestError(409, "match_already_approved");
            // Another browser may have triggered the draw while this wallet
            // still sees the waiting screen.
            if (entry.offer_seen) recordOfferMiss(wallet, time);
            closeProposal(entry.proposal, time, (e) => e.nonce !== nonce, true);
          } else sql("UPDATE entries SET active = 0 WHERE nonce = ?", nonce);
        }
        if (action === "complete" && entry?.proposal && entry.proposal === body.proposalId) closeProposal(entry.proposal, time, () => false);
        if (action === "approve" || action === "approve-session") {
          if ((action === "approve-session") !== Boolean(openMatch)) throw badRequest();
          if (!entry?.active || !entry.proposal || body.proposalId !== entry.proposal)
            throw new RequestError(409, "proposal_changed");
          const expiry = get("SELECT expiry FROM proposals WHERE id = ?", entry.proposal).expiry;
          const message = proposalMessage(entry.proposal, expiry, roster(entry.proposal));
          if (openMatch) {
            const key = utils.getAddress(body.sessionKey.toLowerCase());
            if (entry.approval && (entry.approval !== body.signature || entry.sessionKey !== key ||
                (checkRegistration && (entry.registration !== body.registration ||
                  entry.registration_signature !== body.registrationSignature)))) throw invalidSignature();
            if (roster(entry.proposal).some((e) => e.wallet !== wallet && e.sessionKey === key)) throw invalidSignature();
            sql("UPDATE entries SET approval = ?, sessionKey = ? WHERE nonce = ?", body.signature, key, nonce);
            if (checkRegistration) sql("UPDATE entries SET registration = ?, registration_signature = ? WHERE nonce = ?",
              body.registration, body.registrationSignature, nonce);
            if (certifiedFunding) {
              const members = roster(entry.proposal);
              if (members.every((e) => e.approval)) {
                for (const member of members) {
                  const claim = get("SELECT proposal FROM signed_tickets WHERE wallet = ? AND serial = ?", member.wallet, member.ticket_serial);
                  if (claim && claim.proposal !== entry.proposal) throw new RequestError(409, "ticket_already_assigned");
                  if (!claim) sql("INSERT INTO signed_tickets(wallet,serial,proposal) VALUES (?,?,?)", member.wallet, member.ticket_serial, entry.proposal);
                }
              }
            }
          } else {
            if (!hasSigner(domain, proposalTypes, message, body.signature, wallet)) throw invalidSignature();
            sql("UPDATE entries SET approval = ? WHERE nonce = ?", body.signature, nonce);
          }
        }
        if (entry) propose(entry.band, time, action === "status");
        const result = status(lookup());
        if (result.state === "offered") sql("UPDATE entries SET offer_seen = 1 WHERE nonce = ?", nonce);
        if (upfrontFunding && result.state === "ready") sql("UPDATE funding_locks SET authorization = ? WHERE id = ?",
          JSON.stringify(result), result.proposalId);
        db.exec("COMMIT");
        if (checkRegistration && action === "approve-session" && result.state === "ready") {
          void advance({ id: result.proposalId, expiry: result.expiresAt, authorization: JSON.stringify(result) }).catch(() => {});
        }
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    close() { closed = true; clearTimeout(timer); db.close(); }
  };
}

export async function configuredMatchmaking({ provider, table, chainId, storePath, issuerPrivateKey, sessionRelay, threeWalletDemo = false }) {
  const contract = new Contract(table, [
    "function backendMatchmaking() pure returns (bool)", "function reservedWallets(address) view returns (bool)",
    "function getMatch(bytes32) view returns (tuple(uint8 status,uint16 rulesId,uint8 policyId,uint8 seatCount,uint64 epoch,uint256 stakeWei,address[] seats,uint16 fundedMask,uint32 handId,uint8 phase,uint32 seq,uint64 deadline,uint16 pendingMask,uint16 foldedMask))",
    "function usedNonces(bytes32) view returns (bool)",
    "function issuer() view returns (address)",
    "function currentEpoch() view returns (uint64,uint64,uint64)", "function fundingRetryEpoch(address) view returns (uint64)",
    "function matchPolicy(uint64) view returns (uint8,bytes)", "function minimumMaxWei() view returns (uint256)",
    "function credits(address) view returns (uint256)"
  ], provider);
  let enabled;
  try { enabled = await contract.backendMatchmaking(); }
  catch (error) {
    if (!threeWalletDemo && error.code === "CALL_EXCEPTION") return undefined;
    throw error;
  }
  if (threeWalletDemo) assert.ok(enabled, "Three-wallet matchmaking requires a backend queue");
  if (!enabled) return undefined;
  const [[, encoded], minimum, issuer] = await Promise.all([contract.matchPolicy(0), contract.minimumMaxWei(), contract.issuer()]);
  const [, seats, , bounds] = utils.defaultAbiCoder.decode(["uint16", "uint8", "uint16", "uint256[]"], encoded);
  const bands = bounds.map((n) => n.toBigInt());
  const signer = new Wallet(issuerPrivateKey);
  assert.equal(signer.address.toLowerCase(), issuer.toLowerCase());
  async function checkCollateral(wallet, minimum) {
    let balance;
    try { balance = await contract.credits(wallet); }
    catch { throw new RequestError(503, "validation_node_unavailable"); }
    if (balance.toBigInt() < minimum) throw new RequestError(409, "insufficient_collateral");
  }
  async function checkSafeCollateral(wallet, minimum) {
    let balance;
    try {
      const safe = await provider.send("eth_getBlockByNumber", ["safe", false]);
      if (!/^0x[0-9a-f]+$/i.test(safe?.number ?? "") || !bytes32.test(safe?.hash ?? "")) throw new Error("Safe block missing");
      balance = await contract.credits(wallet, { blockTag: safe.number });
      const canonical = await provider.send("eth_getBlockByNumber", [safe.number, false]);
      if (canonical?.hash !== safe.hash) throw new Error("Safe block changed");
    } catch { throw new RequestError(503, "validation_node_unavailable"); }
    if (balance.toBigInt() < minimum) throw new RequestError(409, "collateral_unconfirmed");
  }
  return createMatchmaking({
    chainId, table, signer, policy: { seats, minimumWei: minimum.toBigInt(), maximumWei: bands.at(-1) ?? (1n << 128n) - 1n, bands },
    filename: storePath ? `${storePath}.${table.toLowerCase()}${threeWalletDemo ? ".three-wallet-demo" : ""}.matchmaking.sqlite` : ":memory:",
    threeWalletDemo,
    proposalUsed: (id) => contract.usedNonces(id),
    finishedLocalMatch: threeWalletDemo && Number(chainId) === 31337 && !sessionRelay?.hands ? async (id) => {
      const matchId = utils.keccak256(utils.defaultAbiCoder.encode(["address","bytes32"], [table, id]));
      if (!await contract.usedNonces(id)) return false;
      // Like the local relay and TableClient, read the automined Anvil head.
      const {status} = await contract.getMatch(matchId, { blockTag: "latest" });
      return [3,4,5].includes(status); // Settled, Aborted, Cancelled
    } : undefined,
    openMatch: sessionRelay?.openMatch,
    checkRegistration: sessionRelay?.checkRegistration,
    preparation: sessionRelay?.preparation,
    certifiedFunding: sessionRelay?.certifiedFunding,
    gasCap: sessionRelay?.gasCap ?? 0n,
    hands: sessionRelay?.hands,
    beforeApprove: checkCollateral,
    async beforeEnroll(wallet, minimum, ticketNumber) {
      let eligibility;
      try {
        eligibility = await Promise.all([contract.reservedWallets(wallet), contract.currentEpoch(), contract.fundingRetryEpoch(wallet)]);
      } catch { throw new RequestError(503, "validation_node_unavailable"); }
      const [reserved, [epoch], retry] = eligibility;
      if (epoch.lt(retry)) throw new RequestError(409, "wallet_unavailable");
      let handoff;
      if (sessionRelay?.certifiedFunding?.handoff) {
        try { handoff = await sessionRelay.certifiedFunding.handoff(wallet); }
        catch { throw new RequestError(503, "validation_node_unavailable"); }
      }
      if (reserved && !handoff) throw new RequestError(409, "wallet_unavailable");
      if (sessionRelay?.certifiedFunding) {
        await sessionRelay.certifiedFunding.checkTicket(wallet, ticketNumber, minimum + sessionRelay.gasCap);
      } else if (sessionRelay) {
        const required = minimum + sessionRelay.gasCap;
        await checkCollateral(wallet, required);
        if (sessionRelay.preparation && chainId !== 31337) await checkSafeCollateral(wallet, required);
      }
      return handoff;
    }
  });
}
