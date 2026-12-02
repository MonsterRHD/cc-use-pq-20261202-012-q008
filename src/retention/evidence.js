import { createHash } from 'node:crypto';
import { readPrivate } from '../persistence/files.js';
import { parse, canonical, digest, matches, sign } from '../contract.js';
import * as wire from '../ingest/wire.js';

export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

export function keyOf(ref) {
  return { assignment: ref.assignment, seq: ref.seq, checksum: ref.checksum ?? null };
}

export function assignmentMaterial(db, assignment) {
  return db.prepare(`
    SELECT a.code,a.source,a.epoch,a.expected,a.starts,a.ends,c.secret AS secret
    FROM assignments a JOIN credentials c ON a.source=c.source AND a.epoch=c.epoch
    WHERE a.code=?`).get(assignment);
}

export function parseArchiveItems(row) {
  try {
    const items = JSON.parse(row.items);
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

function failure(code, message, extra = {}) {
  return { code, message, ...extra };
}

function verifyEnvelopeAgainst(db, assignment, key, envelope) {
  if (!envelope || typeof envelope !== 'object') throw new Error('envelope-shape');
  if (digest(envelope) !== key.checksum) throw new Error('checksum-binding');
  const meta = assignmentMaterial(db, assignment);
  if (!meta) throw new Error('assignment-missing');
  const { value, checksum } = wire.authenticate(meta.secret, envelope);
  if (checksum !== key.checksum || value.seq !== key.seq || value.assignment !== assignment) {
    throw new Error('content-binding');
  }
  return { value, checksum };
}

/**
 * Truthfully verify an archive package's bytes: canonical digest binding and,
 * when `items` are given, every listed frame is re-authenticated against the
 * registered source material and bound to its stored checksum.
 */
export function verifyArchiveBytes(db, bytes, { expectedPackageChecksum = null, items = null } = {}) {
  const reasons = [];
  const fileChecksum = createHash('sha256').update(bytes).digest('hex');
  if (expectedPackageChecksum && fileChecksum !== expectedPackageChecksum) {
    reasons.push(failure('package-checksum', '归档文件字节摘要与归档证明不符'));
  }
  let pkg;
  try {
    pkg = parse(bytes.toString('utf8'), MAX_ARCHIVE_BYTES);
  } catch {
    return { ok: false, reasons: [failure('archive-encoding', '归档内容不可解析或非规范 JSON')], fileChecksum };
  }
  if (!pkg || pkg.format !== 1 || pkg.kind !== 'raw-material-archive' || !Array.isArray(pkg.items)) {
    return { ok: false, reasons: [failure('archive-shape', '归档包格式不符')], fileChecksum };
  }
  if (expectedPackageChecksum && digest(pkg) !== expectedPackageChecksum) {
    reasons.push(failure('package-canonical', '归档规范摘要与归档证明不符'));
  }
  const wanted = items ?? pkg.items.map(item => ({
    assignment: item.assignment, seq: item.seq, checksum: item.checksum,
  }));
  const matchesByKey = new Map(pkg.items.map(item => [`${item.assignment}/${item.seq}`, item]));
  const verified = new Map();
  for (const key of wanted) {
    const entry = matchesByKey.get(`${key.assignment}/${key.seq}`);
    if (!entry || entry.checksum !== key.checksum) {
      reasons.push(failure('item-missing', `归档不含 ${key.assignment}/${key.seq} 的指定摘要`));
      continue;
    }
    try {
      const parsed = verifyEnvelopeAgainst(db, key.assignment, key, entry.envelope);
      verified.set(`${key.assignment}/${key.seq}`, { entry, ...parsed });
    } catch (error) {
      reasons.push(failure('content-invalid', `归档帧 ${key.assignment}/${key.seq} 内容核对失败`,
        { detail: error.message }));
    }
  }
  return { ok: reasons.length === 0, reasons, fileChecksum, package: pkg, verified };
}

export function probeArchivePath(db, path, options = {}) {
  let bytes;
  try {
    bytes = readPrivate(path, MAX_ARCHIVE_BYTES);
  } catch (error) {
    return {
      ok: false, path,
      reasons: [failure('archive-unreadable', '外部归档不可读取', { path, detail: error.code ?? 'unreadable' })],
    };
  }
  const result = verifyArchiveBytes(db, bytes, options);
  return { ...result, path };
}

/**
 * Probe a ledger-registered archive certificate row. The certificate signature
 * is checked against the center journal key when a Journal is supplied, and the
 * external file is re-read and its content truthfully re-verified.
 */
export function probeCertFor(db, row, key, journal = null) {
  const reasons = [];
  let certificate = null;
  if (journal) {
    try {
      certificate = JSON.parse(row.certificate);
      if (!certificate?.value || !certificate?.proof ||
          !matches(sign(journal.secret, 'material-archive', certificate.value), certificate.proof)) {
        reasons.push(failure('certificate-signature', '归档证明签章不符'));
      }
    } catch {
      reasons.push(failure('certificate-shape', '归档证明不可解析'));
    }
  }
  const listed = parseArchiveItems(row);
  if (!listed.some(item => item.assignment === key.assignment && item.seq === key.seq &&
      item.checksum === key.checksum)) {
    reasons.push(failure('item-not-listed', '归档证明未列该帧'));
  }
  const probe = probeArchivePath(db, row.path, {
    expectedPackageChecksum: row.package_checksum, items: [key],
  });
  return {
    ok: reasons.length === 0 && probe.ok,
    reasons: [...reasons, ...probe.reasons],
    probe,
    archive: { number: row.number, archiveId: row.archive_id, path: row.path, created: row.created },
    match: probe.verified?.get(`${key.assignment}/${key.seq}`) ?? null,
  };
}

/**
 * Resolve the strongest currently available evidence for one received frame.
 *
 * tier is one of:
 *  - 'original'   : the signed raw envelope still lives in the ledger and re-verifies;
 *  - 'archive'    : a readable, content-verified external archive holds the envelope;
 *  - 'commitment' : only retained anchors, journal events and signed receipts remain;
 *  - 'missing'/'original-invalid' are exceptional integrity states.
 *
 * `recomputable` is true only when the old observation values can be
 * independently recomputed from verified frame content (original or archive).
 */
export function resolveFrame(db, journal, ref, options = {}) {
  const key = keyOf(ref);
  const packet = db.prepare('SELECT * FROM packets WHERE assignment=? AND seq=?')
    .get(key.assignment, key.seq);
  if (!packet) {
    return { tier: 'missing', recomputable: false, key, reasons: [failure('packet-missing', '账本中没有该帧锚点')] };
  }
  key.checksum = packet.checksum;

  if (packet.envelope != null) {
    try {
      const envelope = JSON.parse(packet.envelope);
      const parsed = verifyEnvelopeAgainst(db, key.assignment, key, envelope);
      return {
        tier: 'original', recomputable: true, key, checksum: packet.checksum,
        envelope, value: parsed.value, archive: null, reasons: [], failures: [],
      };
    } catch (error) {
      return {
        tier: 'original-invalid', recomputable: false, key, checksum: packet.checksum,
        reasons: [failure('original-invalid', '在档原始来件核对失败', { detail: error.message })],
        failures: [],
      };
    }
  }

  const failures = [];
  const rows = db.prepare('SELECT * FROM material_archives ORDER BY number').all()
    .filter(row => parseArchiveItems(row).some(item =>
      item.assignment === key.assignment && item.seq === key.seq && item.checksum === key.checksum));
  for (const row of rows) {
    const probed = probeCertFor(db, row, key, journal);
    if (probed.ok && probed.match) {
      return {
        tier: 'archive', recomputable: true, key, checksum: packet.checksum,
        envelope: probed.match.entry.envelope, value: probed.match.value,
        archive: { ...probed.archive, certificateValid: true }, reasons: [], failures,
      };
    }
    failures.push({ source: 'registered-archive', archive: { number: row.number, archiveId: row.archive_id, path: row.path },
      reasons: probed.reasons });
  }

  if (options.archivePath) {
    const probe = probeArchivePath(db, options.archivePath, { items: [key] });
    const match = probe.verified?.get(`${key.assignment}/${key.seq}`) ?? null;
    if (probe.ok && match) {
      return {
        tier: 'archive', recomputable: true, key, checksum: packet.checksum,
        envelope: match.entry.envelope, value: match.value,
        archive: { number: null, archiveId: null, path: options.archivePath, certificateValid: false, external: true },
        reasons: [], failures,
      };
    }
    failures.push({ source: 'presented-archive', path: options.archivePath, reasons: probe.reasons });
  }

  return {
    tier: 'commitment', recomputable: false, key, checksum: packet.checksum,
    envelope: null, value: null, archive: null, reasons: failures.flatMap(item => item.reasons), failures,
  };
}

export function certificateView(row) {
  try {
    return JSON.parse(row.certificate);
  } catch {
    return null;
  }
}

export { canonical };
