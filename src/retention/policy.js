import { record, integer, id, choose } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as schedule from '../registry/schedule.js';
import { probeCertFor, parseArchiveItems } from './evidence.js';

export const MAX_PERIOD_SECONDS = 60 * 60 * 24 * 365 * 10;

export function getConfig(db, at = 0) {
  const row = missing(db.prepare('SELECT period_seconds,updated FROM retention_config WHERE id=1').get(),
    '保留周期未初始化');
  return { periodSeconds: row.period_seconds, updated: row.updated, at };
}

export function setConfig(db, at, raw, journal) {
  record(raw, ['periodSeconds']);
  const periodSeconds = integer(raw.periodSeconds, '保留周期秒数', 0, MAX_PERIOD_SECONDS);
  db.prepare('UPDATE retention_config SET period_seconds=?, updated=? WHERE id=1').run(periodSeconds, at);
  journal.append(db, at, 'retention-configured', 'retention', { periodSeconds });
  return { periodSeconds, updated: at };
}

function sealEvent(db, assignment) {
  const row = db.prepare(`
    SELECT at,details FROM journal WHERE subject=? AND kind='lane-sealed'
    ORDER BY number DESC LIMIT 1`).get(assignment);
  return row ? { at: row.at, details: JSON.parse(row.details) } : null;
}

/** Every published (including superseded/withdrawn) report summary that binds this frame. */
export function reportReferences(db, assignment, seq, checksum) {
  const refs = [];
  for (const row of db.prepare('SELECT number,status,revision,summary FROM reports ORDER BY number').all()) {
    let summary;
    try {
      summary = JSON.parse(row.summary);
    } catch {
      continue;
    }
    for (const component of summary.assignments ?? []) {
      if (component.assignment !== assignment) continue;
      for (const frame of component.evidence ?? []) {
        if (frame.seq === seq && frame.checksum === checksum) {
          refs.push({ number: row.number, status: row.status, revision: row.revision });
        }
      }
    }
  }
  return refs;
}

function archiveCoverage(db, assignment, seq, checksum, journal) {
  const rows = db.prepare('SELECT * FROM material_archives ORDER BY number').all()
    .filter(row => parseArchiveItems(row).some(item =>
      item.assignment === assignment && item.seq === seq && item.checksum === checksum));
  const probes = [];
  for (const row of rows) {
    const probed = probeCertFor(db, row, { assignment, seq, checksum }, journal);
    probes.push({ number: row.number, archiveId: row.archive_id, path: row.path, ok: probed.ok, reasons: probed.reasons });
    if (probed.ok) {
      return { readable: true, number: row.number, archiveId: row.archive_id, path: row.path, probes };
    }
  }
  const latestFailure = probes.at(-1) ?? null;
  return { readable: false, probes, reasons: latestFailure?.reasons ?? [] };
}

/**
 * Evaluate one concrete raw material against the review bases:
 * sealing state, manageable retention deadline, current open anomalies of the
 * segment, actual report dependencies and verified archive certificates.
 * Reaching the deadline only sets `due`; it never releases anything by itself.
 */
export function assessItem(db, at, config, ref, journal = null) {
  const assignment = schedule.lookup(db, ref.assignment);
  const seq = integer(ref.seq, '序号', 1, assignment.expected);
  const item = { assignment: ref.assignment, seq, blockers: [] };
  const packet = db.prepare('SELECT * FROM packets WHERE assignment=? AND seq=?').get(ref.assignment, seq);
  if (!packet) {
    return { ...item, exists: false, eligible: false,
      blockers: [{ code: 'packet-missing', message: '没有对应原始材料' }] };
  }
  item.exists = true;
  item.checksum = packet.checksum;
  item.state = packet.state;
  item.received = packet.received;

  const lane = db.prepare('SELECT status,high,head FROM lanes WHERE assignment=?').get(ref.assignment);
  item.laneStatus = lane?.status ?? null;

  if (packet.envelope === null) {
    return { ...item, released: true, eligible: false,
      blockers: [{ code: 'already-released', message: '该原始材料已经办理释放' }] };
  }
  item.released = false;

  if (packet.state === 'waiting') {
    item.blockers.push({ code: 'unsettled-frame', message: '帧仍在乱序暂存，尚未结清' });
  }

  const seal = sealEvent(db, ref.assignment);
  item.sealed = lane?.status === 'sealed' && Boolean(seal);
  item.sealedAt = seal?.at ?? null;
  item.sealReason = seal?.details?.reason ?? null;
  if (!item.sealed) {
    item.blockers.push({ code: 'not-sealed', message: '观测试段尚未封窗' });
  }

  item.retentionPeriodSeconds = config.periodSeconds;
  const deadlineBase = seal?.at ?? packet.received;
  item.dueAt = deadlineBase + config.periodSeconds;
  item.at = at;
  item.due = at >= item.dueAt;
  if (item.sealed && !item.due) {
    item.blockers.push({ code: 'retention-not-due', message: '保留周期尚未到达', dueAt: item.dueAt });
  }

  const openAnomalies = db.prepare(
    "SELECT number,seq,reason FROM anomalies WHERE assignment=? AND state='open' ORDER BY number"
  ).all(ref.assignment);
  item.openAnomalies = openAnomalies;
  if (openAnomalies.length) {
    item.blockers.push({
      code: 'pending-anomaly',
      message: '该时段仍有待复核事项，相关原件不得整理删除',
      numbers: openAnomalies.map(row => row.number),
    });
  }

  const dependencies = reportReferences(db, ref.assignment, seq, packet.checksum);
  item.reportDependencies = dependencies;

  const coverage = archiveCoverage(db, ref.assignment, seq, packet.checksum, journal);
  item.archive = coverage.readable
    ? { number: coverage.number, archiveId: coverage.archiveId, path: coverage.path, readable: true }
    : { readable: false, reasons: coverage.reasons, probes: coverage.probes };

  if (dependencies.length && !coverage.readable) {
    item.blockers.push({
      code: 'report-dependency',
      message: '已发布报告仍实际依赖该帧，须先形成并真实核对外部归档证明',
      reports: dependencies.map(row => row.number),
      archive: item.archive,
    });
  }

  item.eligible = item.blockers.length === 0;
  return item;
}

export function validateRefs(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 128) {
    return fail('shape', '材料清单须为 1 至 128 项');
  }
  const refs = raw.map(one => {
    record(one, ['assignment', 'seq']);
    return { assignment: id(one.assignment), seq: integer(one.seq, '序号', 1, 180) };
  });
  const seen = new Set();
  for (const ref of refs) {
    const key = ref.assignment + '/' + ref.seq;
    if (seen.has(key)) fail('shape', '材料清单出现重复帧');
    seen.add(key);
  }
  return refs;
}

export function candidates(db, at, raw, journal) {
  record(raw, [], ['plot', 'assignment', 'dueOnly', 'after', 'limit']);
  const plot = raw.plot === undefined ? null : id(raw.plot, '观测区');
  const assignment = raw.assignment === undefined ? null : id(raw.assignment, '时段');
  const dueOnly = raw.dueOnly === undefined ? false : choose(raw.dueOnly, [true, false], '仅到期');
  const after = integer(raw.after ?? 0, '游标', 0);
  const limit = integer(raw.limit ?? 25, '页长', 1, 100);
  if (plot) missing(db.prepare('SELECT code FROM plots WHERE code=?').get(plot), '没有对应观测区');
  if (assignment) schedule.lookup(db, assignment);
  const rows = db.prepare(`
    SELECT p.rowid AS rowid,p.assignment,p.seq
    FROM packets p JOIN assignments a ON a.code=p.assignment
    WHERE p.envelope IS NOT NULL AND p.rowid>?
      AND (? IS NULL OR a.plot=?) AND (? IS NULL OR p.assignment=?)
    ORDER BY p.rowid LIMIT ?
  `).all(after, plot, plot, assignment, assignment, limit + 1);
  const pageRows = rows.slice(0, limit);
  const config = getConfig(db, at);
  const items = pageRows.map(row => {
    const assessment = assessItem(db, at, config, { assignment: row.assignment, seq: row.seq }, journal);
    return { rowid: row.rowid, ...assessment };
  }).filter(item => !dueOnly || item.due);
  return {
    at, periodSeconds: config.periodSeconds,
    items, next: rows.length > limit ? rows[limit - 1].rowid : null,
  };
}
