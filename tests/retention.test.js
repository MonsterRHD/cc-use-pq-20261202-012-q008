import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { scenario, chain, seal, publish } from './support.js';
import { digest, canonical } from '../src/contract.js';
import { ZERO } from '../src/persistence/journal.js';
import { verifyBundle } from '../src/reports/bundle.js';

function code(expected) {
  return error => error.code === expected;
}

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'src', 'cli.js');

test('retention period is manageable and reaching the deadline never deletes by itself', t => {
  const f = scenario(t, 3);
  const frames = chain(f, 3);
  for (const frame of frames) f.center.submit(frame);
  seal(f);

  assert.equal(f.apply('retention-policy', {}).periodSeconds, 0);
  const candidates = f.apply('retention-candidates', { limit: 10 });
  assert.equal(candidates.items.length, 3);
  assert.ok(candidates.items.every(item => item.eligible));
  for (const seq of [1, 2, 3]) {
    assert.equal(f.apply('material-state', { assignment: 'morning', seq }).tier, 'original');
  }

  f.apply('retention-config', { periodSeconds: 3600 });
  const early = f.apply('release-assessment', { items: [{ assignment: 'morning', seq: 1 }] });
  assert.equal(early.decision, 'blocked');
  assert.ok(early.items[0].blockers.some(b => b.code === 'retention-not-due'));
  assert.equal(early.items[0].dueAt, 3000180 + 3600);

  const request = f.apply('release-request', {
    reason: '到期前试办', items: [{ assignment: 'morning', seq: 1 }],
  });
  assert.throws(() => f.apply('release-review', { number: request.number, decision: 'approve' }),
    code('release_blocked'));
  assert.equal(f.apply('release-view', { number: request.number }).status, 'pending');
  assert.equal(f.apply('material-state', { assignment: 'morning', seq: 1 }).tier, 'original');

  f.at = 3005400;
  const due = f.apply('release-assessment', { number: request.number });
  assert.equal(due.decision, 'ready');
  assert.equal(due.items[0].due, true);
});

test('report-dependent frames need a truthfully verified archive before release', t => {
  const f = scenario(t, 2);
  const frames = chain(f, 2);
  for (const frame of frames) f.center.submit(frame);
  seal(f);
  const report = publish(f);
  f.apply('retention-config', { periodSeconds: 0 });

  const request = f.apply('release-request', {
    reason: '报告依赖帧', items: [{ assignment: 'morning', seq: 1 }],
  });
  const assessment = f.apply('release-assessment', { number: request.number });
  assert.equal(assessment.decision, 'blocked');
  const dependency = assessment.items[0].blockers.find(b => b.code === 'report-dependency');
  assert.ok(dependency);
  assert.deepEqual(dependency.reports, [report.number]);
  assert.throws(() => f.apply('release-review', { number: request.number, decision: 'approve' }),
    code('release_blocked'));
  assert.equal(f.apply('material-state', { assignment: 'morning', seq: 1 }).tier, 'original');

  const archivePath = join(f.folder, 'arc-seq1.json');
  const archived = f.apply('archive-materials', {
    archive: archivePath, reason: '报告证据归档',
    items: [{ assignment: 'morning', seq: 1 }],
  });
  assert.equal(archived.verified, true);
  unlinkSync(archivePath);
  const missingArchive = f.apply('release-assessment', { number: request.number });
  assert.ok(missingArchive.items[0].blockers.some(b => b.code === 'report-dependency'));
  assert.equal(missingArchive.items[0].archive.readable, false);

  const goodPath = join(f.folder, 'arc-seq1-good.json');
  f.apply('archive-materials', {
    archive: goodPath, reason: '重新形成可核归档',
    items: [{ assignment: 'morning', seq: 1 }],
  });
  const approved = f.apply('release-review', { number: request.number, decision: 'approve' });
  assert.equal(approved.status, 'approved');
  assert.deepEqual(approved.released.map(item => [item.assignment, item.seq]), [['morning', 1]]);

  assert.equal(f.apply('material-state', { assignment: 'morning', seq: 1 }).tier, 'archive');
  assert.equal(f.apply('material-state', { assignment: 'morning', seq: 2 }).tier, 'original');
  assert.equal(f.apply('inspect').ok, true);
  assert.equal(f.apply('historical-report', { report: report.number }).valid, true);
});

test('partial release of one continuous chain is refused with open review and succeeds afterwards', t => {
  const f = scenario(t, 3);
  const frames = chain(f, 3);
  const r1 = f.center.submit(frames[0]);
  const r2 = f.center.submit(frames[1]);
  const r3 = f.center.submit(frames[2]);
  seal(f);
  const report = publish(f);
  f.apply('retention-config', { periodSeconds: 30 });

  f.at = 3000320;
  f.assignment('afternoon', 'station', 2, { starts: 3000320, ends: 3000380 });
  const afternoonFrame = f.frame(1, ZERO, { assignment: 'afternoon' });
  const ra1 = f.center.submit(afternoonFrame);
  f.at = 3000501;
  f.apply('sweep', {});
  const pending = f.apply('anomalies', { assignment: 'afternoon' }).items[0];
  assert.equal(pending.state, 'open');
  f.at = 3000540;

  const archivePath = join(f.folder, 'morning-12.json');
  const archived = f.apply('archive-materials', {
    archive: archivePath, items: [{ assignment: 'morning', seq: 1 }, { assignment: 'morning', seq: 2 }],
  });

  const request = f.apply('release-request', {
    reason: '合成时段部分释放',
    items: [
      { assignment: 'morning', seq: 1 },
      { assignment: 'morning', seq: 2 },
      { assignment: 'afternoon', seq: 1 },
    ],
  });

  const blocked = f.apply('release-assessment', { number: request.number });
  assert.equal(blocked.decision, 'blocked');
  assert.ok(blocked.items.some(item => item.blockers.some(b => b.code === 'pending-anomaly')));

  let thrown;
  try {
    f.apply('release-review', { number: request.number, decision: 'approve' });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown && thrown.code === 'release_blocked');
  assert.ok(thrown.details.assessment.items.length === 3);
  const viewAfterRefusal = f.apply('release-view', { number: request.number });
  assert.equal(viewAfterRefusal.status, 'pending');
  assert.ok(viewAfterRefusal.items.every(item => item.outcome === 'pending'));
  assert.equal(f.apply('material-state', { assignment: 'morning', seq: 2 }).tier, 'original');

  f.apply('review-anomaly', { number: pending.number, note: '已复核，缺口依据保留' });
  const ready = f.apply('release-assessment', { number: request.number });
  assert.equal(ready.decision, 'ready');

  const executed = f.apply('release-review', {
    number: request.number, decision: 'approve', note: '准予部分释放',
  });
  assert.equal(executed.status, 'approved');
  assert.deepEqual(executed.released.map(item => `${item.assignment}/${item.seq}`),
    ['morning/1', 'morning/2', 'afternoon/1']);

  const audit = f.apply('inspect');
  assert.equal(audit.ok, true, JSON.stringify(audit.findings));
  const lane = f.apply('lane', { assignment: 'morning' });
  assert.equal(lane.high, 3);
  assert.equal(lane.head, digest(frames[2]));
  assert.equal(f.apply('material-state', { assignment: 'morning', seq: 3 }).tier, 'original');
  assert.equal(f.apply('material-state', { assignment: 'morning', seq: 1 }).tier, 'archive');
  assert.equal(f.apply('material-state', { assignment: 'morning', seq: 2 }).tier, 'archive');
  assert.equal(f.apply('material-state', { assignment: 'afternoon', seq: 1 }).tier, 'commitment');

  assert.equal(f.apply('historical-report', { report: report.number }).valid, true);
  const bundle = f.apply('report-bundle', { report: report.number });
  const publicKey = f.apply('receipt-key').publicKey;
  const checked = verifyBundle(publicKey, bundle);
  assert.equal(checked.valid, true);
  assert.equal(checked.independentReceiptCount, 3);

  const cpOriginal = f.apply('checkpoint-verify', r3);
  assert.equal(cpOriginal.valid, true);
  assert.equal(cpOriginal.verdict, 'original');
  assert.equal(cpOriginal.independentRecomputation, true);

  const cpArchive = f.apply('checkpoint-verify', { receipt: r2 });
  assert.equal(cpArchive.verdict, 'verified-archive');
  assert.equal(cpArchive.evidence.archive.archiveId, archived.archiveId);
  assert.equal(cpArchive.receivedFact.verifiable, true);

  const cpCommitment = f.apply('checkpoint-verify', { receipt: ra1 });
  assert.equal(cpCommitment.verdict, 'commitment-only');
  assert.equal(cpCommitment.independentRecomputation, false);
  assert.equal(cpCommitment.receivedFact.verifiable, true);
  assert.ok(cpCommitment.receivedFact.basis.includes('center-ed25519-signature'));
  assert.equal(f.apply('verify-receipt', ra1).valid, true);

  unlinkSync(archivePath);
  const cpUnreadable = f.apply('checkpoint-verify', { receipt: r2 });
  assert.equal(cpUnreadable.valid, true);
  assert.equal(cpUnreadable.evidence.tier, 'commitment');
  assert.equal(cpUnreadable.independentRecomputation, false);
  assert.equal(cpUnreadable.receivedFact.verifiable, true);
  assert.ok(cpUnreadable.evidence.archiveFailures.some(group =>
    group.reasons.some(reason => reason.code === 'archive-unreadable')));
  assert.equal(f.apply('verify-receipt', r2).valid, true);
});

test('checkpoint verification accepts a presented external archive only after content checks and rejects tamper', t => {
  const f = scenario(t, 1);
  const [frame] = chain(f, 1);
  const receipt = f.center.submit(frame);
  seal(f);
  publish(f);
  f.apply('retention-config', { periodSeconds: 0 });
  f.apply('archive-materials', {
    archive: join(f.folder, 'morning.json'), items: [{ assignment: 'morning', seq: 1 }],
  });
  const request = f.apply('release-request', { reason: '归档释放', items: [{ assignment: 'morning', seq: 1 }] });
  f.apply('release-review', { number: request.number, decision: 'approve' });
  assert.equal(f.apply('checkpoint-verify', { receipt }).verdict, 'verified-archive');

  f.add('quiet-src');
  f.assignment('quiet', 'quiet-src', 1);
  const quietFrame = f.frame(1, ZERO, { source: 'quiet-src', assignment: 'quiet' });
  const quietReceipt = f.center.submit(quietFrame);
  f.at = 3000361;
  f.apply('sweep', {});
  const quietRequest = f.apply('release-request', {
    reason: '无归档承诺保留', items: [{ assignment: 'quiet', seq: 1 }],
  });
  f.apply('release-review', { number: quietRequest.number, decision: 'approve' });
  assert.equal(f.apply('material-state', { assignment: 'quiet', seq: 1 }).tier, 'commitment');

  const packageValue = {
    format: 1, kind: 'raw-material-archive', archiveId: 'manual-audit-copy',
    created: 3000361, reason: '审计员持有的独立归档副本',
    items: [{ assignment: 'quiet', seq: 1, checksum: digest(quietFrame), envelope: quietFrame }],
  };
  const manualPath = join(f.folder, 'manual-archive.json');
  writeFileSync(manualPath, canonical(packageValue), { mode: 0o600 });
  chmodSync(manualPath, 0o600);
  const cpManual = f.apply('checkpoint-verify', { receipt: quietReceipt, archivePath: manualPath });
  assert.equal(cpManual.verdict, 'verified-archive');
  assert.equal(cpManual.evidence.archive.external, true);
  assert.equal(cpManual.independentRecomputation, true);

  const tampered = structuredClone(packageValue);
  tampered.items[0].envelope.value.readings[0].value += 7;
  const badPath = join(f.folder, 'tampered-archive.json');
  writeFileSync(badPath, canonical(tampered), { mode: 0o600 });
  chmodSync(badPath, 0o600);
  const cpBad = f.apply('checkpoint-verify', { receipt: quietReceipt, archivePath: badPath });
  assert.equal(cpBad.verdict, 'commitment-only');
  assert.equal(cpBad.independentRecomputation, false);
  assert.ok(cpBad.evidence.archiveFailures.some(group =>
    group.reasons.some(reason => reason.code === 'content-invalid')));
  assert.equal(cpBad.receivedFact.verifiable, true);

  const missingPath = join(f.folder, 'never-there.json');
  const cpMissing = f.apply('checkpoint-verify', { receipt: quietReceipt, archivePath: missingPath });
  assert.equal(cpMissing.evidence.tier, 'commitment');
  assert.ok(cpMissing.evidence.archiveFailures.some(group =>
    group.reasons.some(reason => reason.code === 'archive-unreadable')));
});

test('CLI retention-demo performs the full block-release-retry and live intake script', t => {
  const run = spawnSync(process.execPath, [cli, 'retention-demo'], {
    cwd: root, encoding: 'utf8', timeout: 90000,
  });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout.trim());
  assert.equal(out.scenario, 'retention-partial-release');
  assert.equal(out.request.firstAttempt.code, 'release_blocked');
  assert.deepEqual(out.request.firstAttempt.codes, ['pending-anomaly']);
  assert.equal(out.pendingAnomaly.concluded, true);
  assert.equal(out.request.number, 1);
  assert.equal(out.released.length, 3);
  assert.deepEqual(
    [out.evidenceTiers.morningSeq1, out.evidenceTiers.morningSeq2,
      out.evidenceTiers.morningSeq3, out.evidenceTiers.afternoonSeq1],
    ['archive', 'archive', 'original', 'commitment'],
  );
  assert.equal(out.checkpoint.original.verdict, 'original');
  assert.equal(out.checkpoint.archive.verdict, 'verified-archive');
  assert.equal(out.checkpoint.commitment.verdict, 'commitment-only');
  assert.equal(out.checkpoint.commitment.factVerifiable, true);
  assert.equal(out.checkpoint.unreadableArchive.verdict, 'commitment-only');
  assert.equal(out.checkpoint.unreadableArchive.recomputable, false);
  assert.equal(out.checkpoint.unreadableArchive.factVerifiable, true);
  assert.equal(out.checkpoint.archiveRestored, 'verified-archive');
  assert.equal(out.reports.historicalReplayValid, true);
  assert.equal(out.reports.bundleValid, true);
  assert.equal(out.reports.independentReceipts, 3);
  assert.equal(out.onlineIntake.transport, 'real-loopback-http');
  assert.equal(out.onlineIntake.ack1State, 'accepted');
  assert.equal(out.onlineIntake.ack2State, 'accepted');
  assert.equal(out.audit.ok, true);

  const help = spawnSync(process.execPath, [cli, 'help'], { cwd: root, encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('checkpoint-verify'));
  assert.ok(help.stdout.includes('retention-demo'));
});

test('CLI operate dispatches the new retention actions with canonical JSON inputs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fw-cli-retention-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'center.key');
  const db = join(dir, 'ledger.sqlite');
  const run = args => spawnSync(process.execPath, [cli, ...args], {
    cwd: root, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });

  let result = run(['key', keyFile]);
  assert.equal(result.status, 0, result.stderr);
  result = run(['init', db, keyFile]);
  assert.equal(result.status, 0, result.stderr);

  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, canonical({ periodSeconds: 42 }), { mode: 0o600 });
  chmodSync(configFile, 0o600);
  result = run(['operate', db, keyFile, 'retention-config', configFile]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).periodSeconds, 42);

  result = run(['operate', db, keyFile, 'retention-policy']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).periodSeconds, 42);

  const emptyFile = join(dir, 'empty.json');
  writeFileSync(emptyFile, canonical({}), { mode: 0o600 });
  chmodSync(emptyFile, 0o600);
  result = run(['operate', db, keyFile, 'retention-candidates', emptyFile]);
  assert.equal(result.status, 0, result.stderr);
  const candidates = JSON.parse(result.stdout);
  assert.equal(candidates.periodSeconds, 42);
  assert.deepEqual(candidates.items, []);

  result = run(['operate', db, keyFile, 'retention-list']);
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stderr).error, 'action');
});
