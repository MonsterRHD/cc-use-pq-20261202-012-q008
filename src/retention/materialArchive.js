import { randomBytes } from 'node:crypto';
import { record, id, integer, text, canonical, digest, sign, fail, page, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import { saveObject, readPrivate } from '../persistence/files.js';
import * as wire from '../ingest/wire.js';
import { assignmentMaterial, verifyArchiveBytes, certificateView, MAX_ARCHIVE_BYTES } from './evidence.js';

function archivePath(raw) {
  if (typeof raw !== 'string' || !raw.length || raw.length > 1024 || raw.includes('\0')) {
    fail('value', '归档路径不符合规则');
  }
  return raw;
}

function readRequestItems(raw) {
  if (!Array.isArray(raw.items) || !raw.items.length || raw.items.length > 128) {
    fail('shape', '归档清单须为 1 至 128 项具体帧');
  }
  const refs = raw.items.map(one => {
    record(one, ['assignment', 'seq']);
    return { assignment: id(one.assignment), seq: integer(one.seq, '序号', 1, 180) };
  });
  const seen = new Set();
  for (const ref of refs) {
    const key = `${ref.assignment}/${ref.seq}`;
    if (seen.has(key)) fail('shape', '归档清单出现重复帧');
    seen.add(key);
  }
  return refs;
}

/**
 * Build an external independent raw-material archive for the named frames.
 * The package is written privately outside the ledger, then re-read from disk
 * and every frame is re-authenticated before the center signs the archive
 * certificate and records it as a usable review basis.
 */
export function create(db, at, raw, journal) {
  record(raw, ['archive', 'items'], ['reason']);
  const target = archivePath(raw.archive);
  const reason = raw.reason === undefined ? null : text(raw.reason, '归档事由', 500);
  const refs = readRequestItems(raw);

  const entries = [];
  const certificateItems = [];
  for (const ref of refs) {
    const packet = missing(
      db.prepare('SELECT * FROM packets WHERE assignment=? AND seq=?').get(ref.assignment, ref.seq),
      '没有对应原始材料',
    );
    if (packet.envelope === null) fail('state', '该帧原始材料已释放，不能再建立来件归档');
    let envelope;
    try {
      envelope = JSON.parse(packet.envelope);
    } catch {
      fail('storage', '原始来件不可解析');
    }
    const meta = assignmentMaterial(db, ref.assignment);
    if (!meta) fail('unknown', '时段登记材料缺失');
    const authenticated = wire.authenticate(meta.secret, envelope);
    if (authenticated.checksum !== packet.checksum || digest(envelope) !== packet.checksum ||
        authenticated.value.seq !== ref.seq || authenticated.value.assignment !== ref.assignment) {
      fail('archive', '待归档内容与账本绑定摘要不符');
    }
    const storedEvent = db.prepare(`
      SELECT details FROM journal WHERE subject=? AND kind='packet-stored' ORDER BY number
    `).all(ref.assignment).map(row => JSON.parse(row.details)).find(detail => detail.seq === ref.seq);
    if (!storedEvent || storedEvent.checksum !== packet.checksum) {
      fail('archive', '事件承诺与待归档帧不符');
    }
    entries.push({ assignment: ref.assignment, seq: ref.seq, checksum: packet.checksum, envelope });
    certificateItems.push({ assignment: ref.assignment, seq: ref.seq, checksum: packet.checksum });
  }

  const archiveId = 'ma-' + randomBytes(12).toString('hex');
  const packageValue = {
    format: 1, kind: 'raw-material-archive', archiveId, created: at, reason, items: entries,
  };
  const packageChecksum = digest(packageValue);
  const writtenPath = saveObject(target, packageValue);

  // Truthful post-write verification from the bytes actually on the external medium.
  const bytes = readPrivate(writtenPath, MAX_ARCHIVE_BYTES);
  const verified = verifyArchiveBytes(db, bytes, {
    expectedPackageChecksum: packageChecksum, items: certificateItems,
  });
  if (!verified.ok) {
    fail('archive_verify', '归档写入后内容核对未通过：' + verified.reasons.map(r => r.code).join(','));
  }

  const certificateValue = {
    format: 1, kind: 'raw-material-certificate', archiveId, path: writtenPath,
    packageChecksum, created: at, items: certificateItems,
  };
  const proof = sign(journal.secret, 'material-archive', certificateValue);
  const certificate = canonical({ value: certificateValue, proof });

  const inserted = db.prepare(`
    INSERT INTO material_archives(archive_id,path,package_checksum,items,certificate,created,status)
    VALUES (?,?,?,?,?,?,'verified')
  `).run(archiveId, writtenPath, packageChecksum, canonical(certificateItems), certificate, at);
  const number = Number(inserted.lastInsertRowid);
  journal.append(db, at, 'material-archived', archiveId, {
    number, path: writtenPath, packageChecksum, items: certificateItems,
  });

  return {
    number, archiveId, path: writtenPath, packageChecksum,
    items: certificateItems, verified: true,
    certificate: { value: certificateValue, proof },
  };
}

function descriptor(row) {
  return {
    number: row.number, archiveId: row.archive_id, path: row.path,
    packageChecksum: row.package_checksum, created: row.created, status: row.status,
    items: JSON.parse(row.items), certificate: certificateView(row),
  };
}

export function list(db, raw) {
  record(raw, [], ['after', 'limit']);
  const { after, limit } = page(raw);
  const rows = db.prepare('SELECT * FROM material_archives WHERE number>? ORDER BY number LIMIT ?')
    .all(after, limit + 1);
  return selectPage(rows.map(descriptor), limit, 'number');
}

export function view(db, raw) {
  record(raw, ['number']);
  const number = integer(raw.number, '归档证明号', 1);
  return descriptor(missing(db.prepare('SELECT * FROM material_archives WHERE number=?').get(number),
    '没有对应归档证明'));
}
