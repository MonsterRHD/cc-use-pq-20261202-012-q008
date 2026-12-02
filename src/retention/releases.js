import { record, integer, text, choose, canonical, Problem, page, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as policy from './policy.js';

function descriptor(db, row) {
  const items = db.prepare('SELECT assignment,seq,checksum,outcome,released_at FROM release_items WHERE request=? ORDER BY rowid')
    .all(row.number);
  return {
    number: row.number, status: row.status, reason: row.reason,
    requestedItems: JSON.parse(row.items), items,
    created: row.created, decided: row.decided, decision: row.decision,
    note: row.note, executed: row.executed,
  };
}

export function createRequest(db, at, raw, journal) {
  record(raw, ['reason', 'items']);
  const reason = text(raw.reason, '释放申请说明', 500);
  const refs = policy.validateRefs(raw.items);
  const snapshot = [];
  for (const ref of refs) {
    const packet = missing(
      db.prepare('SELECT checksum FROM packets WHERE assignment=? AND seq=?').get(ref.assignment, ref.seq),
      '没有对应原始材料',
    );
    snapshot.push({ assignment: ref.assignment, seq: ref.seq, checksum: packet.checksum });
  }
  const inserted = db.prepare(
    "INSERT INTO release_requests(status,reason,items,created) VALUES('pending',?,?,?)",
  ).run(reason, canonical(snapshot), at);
  const number = Number(inserted.lastInsertRowid);
  for (const item of snapshot) {
    db.prepare(`
      INSERT INTO release_items(request,assignment,seq,checksum,outcome)
      VALUES (?,?,?,?, 'pending')
    `).run(number, item.assignment, item.seq, item.checksum);
  }
  journal.append(db, at, 'release-requested', String(number), { reason, items: snapshot });
  return descriptor(db, db.prepare('SELECT * FROM release_requests WHERE number=?').get(number));
}

export function assessment(db, at, raw, journal) {
  record(raw, [], ['number', 'items']);
  let request = null;
  let refs;
  if (raw.number !== undefined) {
    const number = integer(raw.number, '申请号', 1);
    request = missing(db.prepare('SELECT * FROM release_requests WHERE number=?').get(number),
      '没有对应释放申请');
    refs = db.prepare('SELECT assignment,seq FROM release_items WHERE request=? ORDER BY rowid')
      .all(number);
  } else if (raw.items !== undefined) {
    refs = policy.validateRefs(raw.items);
  } else {
    failShape('需要申请号或具体材料清单');
  }
  const config = policy.getConfig(db, at);
  const items = refs.map(ref => policy.assessItem(db, at, config, ref, journal));
  return {
    number: request?.number ?? null,
    status: request?.status ?? null,
    at,
    periodSeconds: config.periodSeconds,
    items,
    decision: items.every(item => item.eligible) ? 'ready' : 'blocked',
  };
}

function failShape(message) {
  throw new Problem('shape', message);
}

export function review(db, at, raw, journal) {
  record(raw, ['number', 'decision'], ['note']);
  const number = integer(raw.number, '申请号', 1);
  const decision = choose(raw.decision, ['approve', 'reject'], '审核决定');
  const note = raw.note === undefined ? null : text(raw.note, '审核意见', 500);
  const request = missing(db.prepare('SELECT * FROM release_requests WHERE number=?').get(number),
    '没有对应释放申请');

  if (request.status !== 'pending') {
    return { number, status: request.status, changed: false };
  }

  if (decision === 'reject') {
    db.prepare(`
      UPDATE release_requests SET status='rejected',decided=?,decision='reject',note=? WHERE number=?
    `).run(at, note, number);
    journal.append(db, at, 'release-rejected', String(number), { note });
    return { number, status: 'rejected', changed: true };
  }

  const checked = assessment(db, at, { number }, journal);
  const blocked = checked.items.filter(item => !item.eligible);
  if (blocked.length) {
    throw new Problem('release_blocked',
      '部分具体原始材料不满足办理条件，本次不予释放', { assessment: checked });
  }

  const released = [];
  for (const item of checked.items) {
    const packet = db.prepare('SELECT envelope FROM packets WHERE assignment=? AND seq=?')
      .get(item.assignment, item.seq);
    if (packet.envelope === null) {
      db.prepare(`
        UPDATE release_items SET outcome='skipped',released_at=?
        WHERE request=? AND assignment=? AND seq=?
      `).run(at, number, item.assignment, item.seq);
      continue;
    }
    db.prepare(`
      UPDATE packets SET envelope=NULL,released_at=?,release_request=?
      WHERE assignment=? AND seq=?
    `).run(at, number, item.assignment, item.seq);
    db.prepare(`
      UPDATE release_items SET outcome='released',released_at=?
      WHERE request=? AND assignment=? AND seq=?
    `).run(at, number, item.assignment, item.seq);
    const archive = item.archive?.readable
      ? { number: item.archive.number, archiveId: item.archive.archiveId }
      : null;
    journal.append(db, at, 'material-released', item.assignment, {
      request: number, seq: item.seq, checksum: item.checksum, archive,
    });
    released.push({ assignment: item.assignment, seq: item.seq, checksum: item.checksum,
      archiveId: archive?.archiveId ?? null });
  }

  db.prepare(`
    UPDATE release_requests SET status='approved',decided=?,decision='approve',note=?,executed=?
    WHERE number=?
  `).run(at, note, at, number);
  journal.append(db, at, 'release-approved', String(number), { items: released, note });

  return { number, status: 'approved', changed: true, at, released };
}

export function list(db, raw) {
  record(raw, [], ['status', 'after', 'limit']);
  const status = raw.status === undefined ? null : choose(raw.status, ['pending', 'approved', 'rejected'], '申请状态');
  const { after, limit } = page(raw);
  const rows = db.prepare(`
    SELECT * FROM release_requests WHERE number>? AND (? IS NULL OR status=?)
    ORDER BY number LIMIT ?
  `).all(after, status, status, limit + 1);
  return selectPage(rows.map(row => ({
    number: row.number, status: row.status, reason: row.reason, created: row.created,
    decided: row.decided, decision: row.decision, executed: row.executed,
    itemCount: JSON.parse(row.items).length,
  })), limit, 'number');
}

export function view(db, raw) {
  record(raw, ['number']);
  const number = integer(raw.number, '申请号', 1);
  const row = missing(db.prepare('SELECT * FROM release_requests WHERE number=?').get(number),
    '没有对应释放申请');
  return descriptor(db, row);
}
