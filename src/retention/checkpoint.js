import { record, id, integer, hashValue, canonical, digest } from '../contract.js';
import * as schedule from '../registry/schedule.js';
import { receiptPublic, verifyReceipt } from '../ingest/wire.js';
import { ZERO } from '../persistence/journal.js';
import { resolveFrame } from './evidence.js';

export function materialState(db, at, raw, journal) {
  record(raw, ['assignment', 'seq'], ['archivePath']);
  const assignment = id(raw.assignment, '时段');
  schedule.lookup(db, assignment);
  const seq = integer(raw.seq, '序号', 1, 180);
  const resolved = resolveFrame(db, journal, { assignment, seq }, {
    archivePath: raw.archivePath === undefined ? null : String(raw.archivePath),
  });
  const packet = db.prepare(`
    SELECT seq,checksum,state,reason,received,released_at,release_request
    FROM packets WHERE assignment=? AND seq=?
  `).get(assignment, seq);
  return {
    assignment, seq, at,
    tier: resolved.tier,
    recomputable: resolved.recomputable,
    checksum: resolved.checksum ?? packet?.checksum ?? null,
    packet: packet ? {
      state: packet.state, reason: packet.reason, received: packet.received,
      releasedAt: packet.released_at, releaseRequest: packet.release_request,
    } : null,
    archive: resolved.archive ?? null,
    reasons: resolved.reasons ?? [],
    archiveFailures: resolved.failures ?? [],
  };
}

/**
 * Verify a historical center receipt presented at a checkpoint (the same cut a
 * report or audit used). The receipt signature and the center's issuance facts
 * stay verifiable even when raw content is gone and the archive is unreadable;
 * independent recomputation of old values is only claimed for original or
 * truthfully verified archive content.
 */
export function verifyCheckpoint(db, raw, journal) {
  // Accept either the wrapped request {receipt:{value,proof}, archivePath?} or
  // a raw historical receipt {value,proof} as held by the collecting side.
  const receipt = raw.receipt ?? ((raw.value && raw.proof) ? raw : null);
  if (!receipt) {
    return { valid: false, reason: 'shape' };
  }
  const archivePath = raw.archivePath === undefined ? null : String(raw.archivePath);
  const publicKey = receiptPublic(journal.secret);
  if (!verifyReceipt(publicKey, receipt)) return { valid: false, reason: 'signature' };

  const value = record(receipt.value, [
    'format', 'assignment', 'seq', 'checksum', 'state', 'duplicate', 'high', 'head', 'at', 'progressed',
  ]);
  integer(value.format, '格式', 1, 1);
  const assignment = id(value.assignment, '时段');
  const seq = integer(value.seq, '序号', 1, 180);
  hashValue(value.checksum);
  integer(value.at, '回执时刻');
  schedule.lookup(db, assignment);

  const payload = canonical(value);
  const receiptRow = db.prepare(`
    SELECT number,proof,at FROM receipts
    WHERE assignment=? AND seq=? AND checksum=? AND payload=?
  `).get(assignment, seq, value.checksum, payload);
  const receiptRecord = Boolean(receiptRow && receiptRow.proof === receipt.proof);

  const issued = db.prepare(`
    SELECT number,at,details FROM journal
    WHERE subject=? AND kind='receipt-issued' ORDER BY number
  `).all(assignment).map(row => ({ number: row.number, at: row.at, details: JSON.parse(row.details) }))
    .find(event => event.details.seq === seq && event.details.checksum === value.checksum &&
      event.details.proofHash === digest(receipt));

  let watermark = null;
  if (issued) {
    const accepted = db.prepare(`
      SELECT details FROM journal WHERE subject=? AND kind='packet-accepted' AND number<? ORDER BY number
    `).all(assignment, issued.number).map(row => JSON.parse(row.details));
    const last = accepted.at(-1);
    watermark = {
      high: accepted.length,
      head: last?.checksum ?? ZERO,
      ok: value.high === accepted.length && value.head === (last?.checksum ?? ZERO),
    };
  }

  const anchor = db.prepare('SELECT checksum,state FROM packets WHERE assignment=? AND seq=?')
    .get(assignment, seq);
  const anchorOk = Boolean(anchor && anchor.checksum === value.checksum);

  const resolved = resolveFrame(db, journal, { assignment, seq, checksum: value.checksum }, {
    archivePath,
  });

  const basis = ['center-ed25519-signature'];
  if (receiptRecord) basis.push('receipt-record');
  if (issued) basis.push('journal-issuance');
  if (anchorOk) basis.push('packet-chain-anchor');
  if (watermark?.ok) basis.push('checkpoint-watermark');
  const receivedFactVerifiable = Boolean(anchorOk && (receiptRecord || issued));

  const evidence = {
    tier: resolved.tier,
    recomputable: resolved.recomputable === true,
    archive: resolved.archive ?? null,
    reasons: resolved.reasons ?? [],
    archiveFailures: resolved.failures ?? [],
  };

  return {
    valid: true,
    kind: 'checkpoint-verification',
    assignment, seq, checksum: value.checksum,
    receipt: {
      state: value.state, duplicate: value.duplicate, at: value.at,
      high: value.high, head: value.head,
    },
    checkpoint: {
      at: value.at, high: value.high, head: value.head,
      watermarkOk: watermark ? watermark.ok : null,
      journalNumber: issued?.number ?? null,
    },
    receivedFact: {
      verifiable: receivedFactVerifiable,
      basis,
      receiptRecord,
      journalIssuance: Boolean(issued),
      packetAnchor: anchorOk,
    },
    evidence,
    independentRecomputation: evidence.recomputable,
    verdict: resolved.tier === 'original'
      ? 'original'
      : resolved.tier === 'archive' ? 'verified-archive' : 'commitment-only',
  };
}
