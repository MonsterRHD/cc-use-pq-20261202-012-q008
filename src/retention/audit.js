import { matches, sign } from '../contract.js';
import { reportReferences } from './policy.js';
import { parseArchiveItems } from './evidence.js';

function issue(code, reason, extra = {}) {
  return { group: 'retention', code, reason, ...extra };
}

function archiveCoversWithValidCertificate(db, assignment, seq, checksum, journal) {
  for (const row of db.prepare('SELECT * FROM material_archives ORDER BY number').all()) {
    const items = parseArchiveItems(row);
    if (!items.some(item => item.assignment === assignment && item.seq === seq &&
        item.checksum === checksum)) continue;
    if (!journal) return true;
    try {
      const certificate = JSON.parse(row.certificate);
      if (certificate?.value && certificate?.proof &&
          matches(sign(journal.secret, 'material-archive', certificate.value), certificate.proof)) {
        return true;
      }
    } catch {
      // fall through to finding
    }
  }
  return false;
}

/**
 * Ledger-internal consistency for the retention procedure. External archive
 * readability is probed by the operational review/checkpoint entries; this
 * audit verifies the durable governance projections and certificates recorded
 * in the ledger itself.
 */
export function retentionAudit(db, journal) {
  const findings = [];

  for (const request of db.prepare('SELECT * FROM release_requests ORDER BY number').all()) {
    let requested = [];
    try {
      requested = JSON.parse(request.items);
    } catch {
      findings.push(issue(`release-request-${request.number}`, 'items-encoding'));
      continue;
    }
    const itemRows = db.prepare('SELECT * FROM release_items WHERE request=? ORDER BY rowid').all(request.number);
    if (itemRows.length !== requested.length) {
      findings.push(issue(`release-request-${request.number}`, 'item-count'));
    }
    if (!['pending', 'approved', 'rejected'].includes(request.status)) {
      findings.push(issue(`release-request-${request.number}`, 'status'));
    }
    if (request.status === 'approved') {
      if (!request.decided || !request.executed || request.decision !== 'approve') {
        findings.push(issue(`release-request-${request.number}`, 'approval-metadata'));
      }
      const event = db.prepare("SELECT 1 FROM journal WHERE kind='release-approved' AND subject=?")
        .get(String(request.number));
      if (!event) findings.push(issue(`release-request-${request.number}`, 'approval-event'));
      for (const item of itemRows) {
        const packet = db.prepare('SELECT envelope,checksum,released_at,release_request FROM packets WHERE assignment=? AND seq=?')
          .get(item.assignment, item.seq);
        if (!packet) {
          findings.push(issue(`${item.assignment}/${item.seq}`, 'release-packet-missing'));
          continue;
        }
        if (item.outcome === 'released') {
          if (packet.envelope !== null || packet.release_request !== request.number || !packet.released_at) {
            findings.push(issue(`${item.assignment}/${item.seq}`, 'release-projection'));
          }
          if (reportReferences(db, item.assignment, item.seq, item.checksum).length &&
              !archiveCoversWithValidCertificate(db, item.assignment, item.seq, item.checksum, journal)) {
            findings.push(issue(`${item.assignment}/${item.seq}`, 'report-dependency-without-archive'));
          }
        } else if (item.outcome === 'pending') {
          findings.push(issue(`${item.assignment}/${item.seq}`, 'pending-item-in-approved-request'));
        }
      }
    }
    if (request.status === 'rejected' && request.decision !== 'reject') {
      findings.push(issue(`release-request-${request.number}`, 'rejection-metadata'));
    }
  }

  for (const archive of db.prepare('SELECT * FROM material_archives ORDER BY number').all()) {
    let certificate = null;
    try {
      certificate = JSON.parse(archive.certificate);
    } catch {
      findings.push(issue(`archive-${archive.number}`, 'certificate-encoding'));
    }
    if (journal && certificate?.value && certificate?.proof) {
      if (!matches(sign(journal.secret, 'material-archive', certificate.value), certificate.proof)) {
        findings.push(issue(`archive-${archive.number}`, 'certificate-signature'));
      }
    }
    const items = parseArchiveItems(archive);
    for (const item of items) {
      const packet = db.prepare('SELECT checksum FROM packets WHERE assignment=? AND seq=?')
        .get(item.assignment, item.seq);
      if (!packet || packet.checksum !== item.checksum) {
        findings.push(issue(`archive-${archive.number}/${item.assignment}/${item.seq}`, 'item-binding'));
      }
    }
  }

  for (const packet of db.prepare(`
    SELECT assignment,seq,release_request,released_at FROM packets WHERE envelope IS NULL
  `).all()) {
    if (!packet.release_request || !packet.released_at) {
      findings.push(issue(`${packet.assignment}/${packet.seq}`, 'released-without-request'));
      continue;
    }
    const request = db.prepare('SELECT status FROM release_requests WHERE number=?').get(packet.release_request);
    if (!request || request.status !== 'approved') {
      findings.push(issue(`${packet.assignment}/${packet.seq}`, 'release-request-not-approved'));
    }
  }

  return findings;
}
