import { mkdtempSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fixture } from '../demo.js';
import { createServer, listen, send } from '../ingest/transport.js';
import { verifyBundle } from '../reports/bundle.js';
import { digest } from '../contract.js';
import { ZERO } from '../persistence/journal.js';

function check(condition, message) {
  if (!condition) throw new Error('retention-demo 验收失败：' + message);
}

function blockerCodes(assessment) {
  return assessment.items.flatMap(item => item.blockers.map(blocker => blocker.code));
}

/**
 * Synthetic acceptance run for the retention procedure:
 *  - real sealing (sweep) and management/query entries through Center.operate;
 *  - a partial release inside one continuous chain while another segment still
 *    has an open review item (first review is refused, nothing is deleted);
 *  - after the pending anomaly is concluded, the same request is approved and
 *    the partial release executes;
 *  - later checkpoint receipts distinguish original / verified archive /
 *    commitment-only, including an unreadable archive degradation;
 *  - real loopback HTTP intake for a brand-new segment keeps working.
 */
export async function retentionDemo() {
  const keep = process.env.FIELDWATCH_KEEP === '1';
  const folder = mkdtempSync(join(tmpdir(), 'fieldwatch-retention-'));
  const f = new Fixture(folder, 3000000);
  const server = createServer(f.center);
  let port = 0;
  try {
    // ---- Synthetic period: settled morning chain with a published report ----
    f.assignment('morning', 'station', 3);
    const m1 = f.frame(1);
    const m2 = f.frame(2, digest(m1));
    const m3 = f.frame(3, digest(m2));
    const r1 = f.center.submit(m1);
    const r2 = f.center.submit(m2);
    const r3 = f.center.submit(m3);
    check(r3.value.high === 3, 'morning chain should confirm all three frames');

    f.at = 3000180;
    const sealMorning = f.apply('sweep', {});
    check(sealMorning.sealed === 1, 'morning window should seal at grace boundary');
    const morningScope = f.scope(3000000, 3000060);
    const preview = f.apply('preview', morningScope);
    check(preview.summary.state === 'complete', 'morning evidence should be complete');
    const morningReport = f.apply('publish-report', {
      ...morningScope, expectChecksum: preview.checksum,
    });

    // Manageable retention period: 30 seconds after sealing. Deadline alone
    // never authorizes deletion.
    f.apply('retention-config', { periodSeconds: 30 });

    // ---- A second segment in the same synthetic period still under review ----
    f.at = 3000320;
    f.assignment('afternoon', 'station', 2, { starts: 3000320, ends: 3000380 });
    const a1 = f.frame(1, ZERO, { assignment: 'afternoon' });
    const ra1 = f.center.submit(a1);
    check(ra1.value.state === 'accepted', 'afternoon first frame should be accepted');

    f.at = 3000501;
    const sealAfternoon = f.apply('sweep', {});
    check(sealAfternoon.sealed === 1, 'afternoon window should seal');
    const openAnomalies = f.apply('anomalies', { assignment: 'afternoon' });
    check(openAnomalies.items.length === 1 && openAnomalies.items[0].state === 'open',
      'afternoon missing-tail review item should be pending');
    const pendingNumber = openAnomalies.items[0].number;

    // Move the synthetic clock past both retention deadlines.
    f.at = 3000540;

    // ---- External independent archive for part of the continuous chain ----
    const archivePath = join(folder, 'morning-frames-001-002.archive.json');
    const archived = f.apply('archive-materials', {
      archive: archivePath,
      reason: '合成时段首批到期原始帧的外部独立归档',
      items: [{ assignment: 'morning', seq: 1 }, { assignment: 'morning', seq: 2 }],
    });
    check(archived.verified === true && archived.items.length === 2, 'archive should be content-verified');

    const candidates = f.apply('retention-candidates', { limit: 20 });
    check(candidates.items.length >= 4, 'candidate query should list live raw materials');

    // ---- Apply to release concrete materials across the period ----
    const request = f.apply('release-request', {
      reason: '定期缩减已结束观测试段长期占用的原始来件',
      items: [
        { assignment: 'morning', seq: 1 },
        { assignment: 'morning', seq: 2 },
        { assignment: 'afternoon', seq: 1 },
      ],
    });
    check(request.number === 1 && request.status === 'pending', 'release request should be pending');

    const blockedAssessment = f.apply('release-assessment', { number: request.number });
    check(blockedAssessment.decision === 'blocked', 'assessment should be blocked by pending review');
    const firstBlockerCodes = blockerCodes(blockedAssessment);
    check(firstBlockerCodes.includes('pending-anomaly'), 'pending anomaly must block release');
    check(!firstBlockerCodes.includes('report-dependency'),
      'archive-backed report dependencies should be satisfied by the verified certificate');
    const morningAssessment = blockedAssessment.items.filter(item => item.assignment === 'morning');
    check(morningAssessment.length === 2 && morningAssessment.every(item =>
      item.reportDependencies.length === 1 && item.archive.readable === true && item.eligible === true),
      'morning frames should show their published-report dependency and readable archive basis');
    const afternoonAssessment = blockedAssessment.items.find(item => item.assignment === 'afternoon');
    check(afternoonAssessment.blockers.some(b => b.code === 'pending-anomaly'),
      'afternoon item must carry the open-review blocker');

    let firstAttempt;
    try {
      f.apply('release-review', { number: request.number, decision: 'approve', note: '首批办理' });
      firstAttempt = { blocked: false };
    } catch (error) {
      firstAttempt = { blocked: true, code: error.code,
        codes: error.details ? blockerCodes(error.details.assessment) : firstBlockerCodes };
      check(error.code === 'release_blocked', 'first review must refuse with release_blocked');
    }
    check(firstAttempt.blocked === true, 'first release attempt must not execute');

    // Nothing was deleted by the refused attempt.
    const stillOriginal = f.apply('material-state', { assignment: 'morning', seq: 2 });
    check(stillOriginal.tier === 'original', 'refused review must leave originals in place');

    // ---- Pending review material is concluded, then execute again ----
    const concluded = f.apply('review-anomaly', {
      number: pendingNumber,
      note: '已复核缺尾：属合成时段预期内缺口，拒收依据与事件链继续保留',
    });
    check(concluded.changed === true, 'pending anomaly should be concluded');

    const readyAssessment = f.apply('release-assessment', { number: request.number });
    check(readyAssessment.decision === 'ready',
      'all three review bases should now permit handling: ' +
        JSON.stringify(blockerCodes(readyAssessment)));

    const executed = f.apply('release-review', {
      number: request.number, decision: 'approve',
      note: '待核事项已结清，报告依赖已有真实核对的归档证明，准予部分释放',
    });
    check(executed.status === 'approved' && executed.released.length === 3,
      'second review should release exactly the three named materials');

    const auditAfterRelease = f.apply('inspect');
    check(auditAfterRelease.ok === true,
      'ledger integrity must hold after partial release: ' +
        JSON.stringify(auditAfterRelease.findings.slice(0, 5)));

    // The untouched third frame keeps the chain's sequence explanation.
    const lane = f.apply('lane', { assignment: 'morning' });
    check(lane.status === 'sealed' && lane.high === 3 && lane.head === digest(m3),
      'lane head and sequence must survive partial release');
    const stateM3 = f.apply('material-state', { assignment: 'morning', seq: 3 });
    check(stateM3.tier === 'original' && stateM3.recomputable === true, 'untouched frame stays original');
    const stateM1 = f.apply('material-state', { assignment: 'morning', seq: 1 });
    const stateM2 = f.apply('material-state', { assignment: 'morning', seq: 2 });
    const stateA1 = f.apply('material-state', { assignment: 'afternoon', seq: 1 });
    check(stateM1.tier === 'archive' && stateM2.tier === 'archive', 'archived frames should resolve via archive');
    check(stateA1.tier === 'commitment' && stateA1.recomputable === false,
      'unarchived released frame should be commitment-only');

    // Published report still replays at its original cut via original + archive content.
    const historical = f.apply('historical-report', { report: morningReport.number });
    check(historical.valid === true, 'published report must still replay after governed release');
    const bundle = f.apply('report-bundle', { report: morningReport.number });
    const publicKey = f.apply('receipt-key').publicKey;
    const bundleCheck = verifyBundle(publicKey, bundle);
    check(bundleCheck.valid === true && bundleCheck.independentReceiptCount === 3,
      'report bundle with signed per-frame receipts must verify');

    // ---- Another historical receipt at the same checkpoint arrives ----
    const cpOriginal = f.apply('checkpoint-verify', { receipt: r3 });
    const cpArchive = f.apply('checkpoint-verify', { receipt: r2 });
    const cpCommitment = f.apply('checkpoint-verify', { receipt: ra1 });
    check(cpOriginal.valid && cpOriginal.verdict === 'original' && cpOriginal.independentRecomputation,
      'checkpoint receipt for retained original must be independently recomputable');
    check(cpArchive.valid && cpArchive.verdict === 'verified-archive' &&
      cpArchive.evidence.archive?.archiveId === archived.archiveId,
      'checkpoint receipt for archived frame must use the verified external archive');
    check(cpCommitment.valid && cpCommitment.verdict === 'commitment-only' &&
      cpCommitment.independentRecomputation === false && cpCommitment.receivedFact.verifiable === true,
      'commitment-only receipt must still prove which frame the signed center received');

    // ---- Unreadable external archive must not support recomputation claims ----
    const heldPath = archivePath + '.held';
    renameSync(archived.path, heldPath);
    const cpUnreadable = f.apply('checkpoint-verify', { receipt: r2 });
    check(cpUnreadable.valid === true && cpUnreadable.evidence.tier === 'commitment' &&
      cpUnreadable.independentRecomputation === false && cpUnreadable.receivedFact.verifiable === true,
      'unreadable archive must degrade to commitment without losing reception facts');
    check(cpUnreadable.evidence.archiveFailures.some(group =>
      group.reasons.some(reason => reason.code === 'archive-unreadable')),
      'unreadable reason should be recorded');
    renameSync(heldPath, archived.path);
    const cpRestored = f.apply('checkpoint-verify', { receipt: r2 });
    check(cpRestored.verdict === 'verified-archive', 'restored archive should be usable again');

    // ---- Original online reception for a new segment is unaffected ----
    port = await listen(server);
    f.at = 3000600;
    f.assignment('live', 'station', 2);
    f.at = 3000610;
    const live1 = f.frame(1, ZERO, { assignment: 'live' });
    const live2 = f.frame(2, digest(live1), { assignment: 'live' });
    const ack1 = await send(port, live1);
    const ack2 = await send(port, live2);
    check(ack1.value.state === 'accepted' && ack1.value.high === 1, 'real HTTP intake frame 1');
    check(ack2.value.state === 'accepted' && ack2.value.high === 2, 'real HTTP intake frame 2');
    const liveReceiptCheck = f.apply('verify-receipt', ack2);
    check(liveReceiptCheck.valid === true, 'live HTTP receipt must verify');

    f.at = 3000781;
    f.apply('sweep', {});
    const liveScope = f.scope(3000600, 3000660);
    const livePreview = f.apply('preview', liveScope);
    check(livePreview.summary.state === 'complete', 'live segment should be complete after HTTP intake');
    const liveReport = f.apply('publish-report', {
      ...liveScope, expectChecksum: livePreview.checksum,
    });

    const finalAudit = f.apply('inspect');
    check(finalAudit.ok === true, 'full ledger audit must remain ok after online intake');

    return {
      format: 1,
      scenario: 'retention-partial-release',
      folder: keep ? folder : null,
      periodSeconds: 30,
      request: { number: request.number, firstAttempt: firstAttempt, blockerCodes: firstBlockerCodes },
      pendingAnomaly: { number: pendingNumber, concluded: concluded.changed },
      archive: { number: archived.number, archiveId: archived.archiveId, path: archived.path,
        packageChecksum: archived.packageChecksum },
      released: executed.released,
      chain: { morningHead: lane.head, morningHigh: lane.high, m3Tier: stateM3.tier },
      evidenceTiers: {
        morningSeq1: stateM1.tier, morningSeq2: stateM2.tier,
        morningSeq3: stateM3.tier, afternoonSeq1: stateA1.tier,
      },
      checkpoint: {
        original: { verdict: cpOriginal.verdict, recomputable: cpOriginal.independentRecomputation,
          factVerifiable: cpOriginal.receivedFact.verifiable },
        archive: { verdict: cpArchive.verdict, recomputable: cpArchive.independentRecomputation,
          archiveId: cpArchive.evidence.archive?.archiveId },
        commitment: { verdict: cpCommitment.verdict, recomputable: cpCommitment.independentRecomputation,
          factVerifiable: cpCommitment.receivedFact.verifiable, basis: cpCommitment.receivedFact.basis },
        unreadableArchive: { verdict: cpUnreadable.verdict,
          recomputable: cpUnreadable.independentRecomputation,
          factVerifiable: cpUnreadable.receivedFact.verifiable },
        archiveRestored: cpRestored.verdict,
      },
      reports: { morning: morningReport.number, historicalReplayValid: historical.valid,
        bundleValid: bundleCheck.valid, independentReceipts: bundleCheck.independentReceiptCount,
        live: liveReport.number },
      onlineIntake: { transport: 'real-loopback-http', port, ack1State: ack1.value.state,
        ack2State: ack2.value.state, liveReport: liveReport.number },
      audit: { ok: finalAudit.ok, counts: finalAudit.counts },
    };
  } finally {
    await new Promise(resolve => server.close(resolve));
    f.center.close();
    if (!keep) rmSync(folder, { recursive: true, force: true });
  }
}
