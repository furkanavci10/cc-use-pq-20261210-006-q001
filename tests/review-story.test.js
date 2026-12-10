import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildStoryWorkspace } from '../fixtures/review-story.js';
import { explain, inspectBundle } from '../audit/inspection.js';
import { seal } from '../audit/report-file.js';
import {
  issueDispatchVoucher,
  publishDispatchVoucher,
  verifyDispatchVoucher,
  readVoucherFile,
} from '../audit/dispatch.js';
import { verifyDispatchVoucher as verifyViaVoucherAlias } from '../audit/voucher.js';
import { readObservations as readObservationsAlias } from '../recorder/attribution.js';
import { readObservations } from '../recorder/observations.js';

let work;
let d;
let r1;
let r2;
let r3;

before(async () => {
  work = await mkdtemp(join(tmpdir(), 'story-tests-'));
  ({ directories: d } = await buildStoryWorkspace(work));
  r1 = await inspectBundle(d.intake);
  r2 = await inspectBundle(d.supplement);
  r3 = await inspectBundle(d.conflictWitness);
});

after(async () => {
  await rm(work, { recursive: true, force: true });
});

test('初始材料把半写槽作用域限定到归属枪，同时保留另一枪的完整误报', () => {
  assert.deepEqual(r1.observations.attributions, [{
    sequence: 5, port: 1, tick: 30, file: 'witness.ndjson', line: 1,
  }]);
  const gap5 = r1.coverage.gaps.find((gap) => gap.first === 5);
  assert.equal(gap5.scope, 'ports');
  assert.deepEqual(gap5.ports, [1]);
  assert.equal(r1.coverage.gaps.find((gap) => gap.first === 7).scope, undefined);

  assert.equal(explain(r1, 'north-dc', 31).classification, 'unconfirmed-free');
  const a31 = explain(r1, 'north-dc', 31);
  assert.equal(a31.site.evidence.firstMissing, 5);
  assert.equal(a31.site.evidence.attribution.port, 1);
  assert.equal(explain(r1, 'north-dc', 25).classification, 'matched');
  assert.equal(r1.ports[0].durations['false-free'], 0);

  const b30 = explain(r1, 'south-ac', 30);
  assert.equal(b30.classification, 'false-free');
  assert.equal(b30.site.state, 'occupied');
  assert.equal(b30.site.evidence.sequence, 4);
  assert.equal(b30.site.evidence.offset, 160);
  assert.equal(b30.platform.receipt.id, 'b-free');
  assert.deepEqual([b30.from, b30.to], [24, 34]);
  assert.equal(explain(r1, 'south-ac', 40).classification, 'unconfirmed-free');
  assert.equal(r1.ports[1].durations['false-free'], 10);
});

test('可信补读闭合归属槽并坐实受影响枪误报，且与独立观测互证', () => {
  assert.equal(r2.coverage.missing, 1);
  assert.deepEqual(r2.coverage.gaps.map((gap) => gap.first), [7]);
  assert.equal(r2.observations.attributions.length, 0);
  assert.equal(r2.observations.corroborations[0].sequence, 5);
  const confirmed = explain(r2, 'north-dc', 31);
  assert.equal(confirmed.classification, 'false-free');
  assert.equal(confirmed.site.fault, 44);
  assert.equal(confirmed.site.evidence.sequence, 5);
  assert.equal(confirmed.site.evidence.file, 'ring-repair.bin');
  assert.equal(explain(r2, 'south-ac', 30).classification, 'false-free');
});

test('归属副本冲突时不用顺序下结论，退回必要的全枪待核并留痕', () => {
  assert.equal(r3.observations.conflicts.length, 1);
  assert.equal(r3.observations.conflicts[0].sequence, 5);
  assert.deepEqual(r3.observations.conflicts[0].candidates.map((c) => c.port), [1, 2]);
  const gap5 = r3.coverage.gaps.find((gap) => gap.first === 5);
  assert.equal(gap5.scope, undefined);
  const a31 = explain(r3, 'north-dc', 31);
  const b30 = explain(r3, 'south-ac', 30);
  assert.equal(a31.classification, 'unconfirmed-free');
  assert.equal(a31.site.evidence.attribution, undefined);
  assert.equal(b30.classification, 'unconfirmed-free');
  assert.equal(b30.site.evidence.firstMissing, 5);
});

test('两个已提交副本内容冲突时整包拒绝，调换清单顺序同样拒绝', async () => {
  await assert.rejects(inspectBundle(d.conflictCopies), /内容不同的已提交环槽，序号 5/);
  await assert.rejects(inspectBundle(d.conflictCopiesRev), /内容不同的已提交环槽，序号 5/);
});

test('单枪派工凭证冻结当时报告，原包与仅含关联原件的材料包都可复查', async () => {
  const sealed1 = seal(r1);
  const voucherPath = join(work, 'lib-voucher-b.json');
  const bundleDir = join(work, 'lib-bundle-b');
  const issued = await publishDispatchVoucher(voucherPath, sealed1, 'south-ac', d.intake, bundleDir);
  assert.match(issued.id, /^DV-[0-9a-f]{16}$/);
  assert.deepEqual(issued.windows.map((w) => [w.from, w.to, w.classification]), [[24, 34, 'false-free']]);

  const reopened = await readVoucherFile(voucherPath);
  assert.equal(reopened.voucher.reportSha256, sealed1.sha256);

  const original = await verifyDispatchVoucher(voucherPath, d.intake);
  assert.equal(original.verified, true);
  assert.equal(original.basis, 'original-package');
  assert.ok(original.citations.frameChecks >= 4);

  const frozenOnly = await verifyDispatchVoucher(voucherPath);
  assert.equal(frozenOnly.basis, 'frozen-report');

  const bundleCheck = await verifyDispatchVoucher(join(bundleDir, 'voucher.json'), bundleDir);
  assert.equal(bundleCheck.basis, 'order-bundle');
  assert.deepEqual(bundleCheck.citations.files.map((f) => f.file).sort(), ['gateway.ndjson', 'ring.bin']);

  // 补读包的清单摘要不同，不能冒充当时材料。
  await assert.rejects(verifyDispatchVoucher(voucherPath, d.supplement),
    /采集声明与凭证冻结的当时材料不匹配/);

  // 无派工误报的枪不能开单。
  assert.throws(() => issueDispatchVoucher(sealed1, 'north-dc'), /没有证据完整的可派工误报/);

  // 凭证文件被改动后封签核验失败。
  const tampered = await readFile(voucherPath, 'utf8');
  await writeFile(voucherPath, tampered.replace('DV-', 'DV0'));
  await assert.rejects(verifyDispatchVoucher(voucherPath, d.intake), /摘要不符|校验失败/);
});

test('同一凭证重复开具内容一致，不同内容拒绝替换', async () => {
  const sealed1 = seal(r1);
  const path = join(work, 'idempotent-voucher.json');
  const first = await publishDispatchVoucher(path, sealed1, 'south-ac');
  const second = await publishDispatchVoucher(path, sealed1, 'south-ac');
  assert.equal(first.sha256, second.sha256);
  await assert.rejects(
    publishDispatchVoucher(path, seal(r2), 'south-ac'),
    /不匹配接收方的已知摘要/,
  );
  const onDisk = await readVoucherFile(path, first.sha256);
  assert.equal(onDisk.sha256, first.sha256);
});

test('完整故事可经普通 CLI 入口一路走通', () => {
  const storyScript = fileURLToPath(new URL('../fixtures/review-story.js', import.meta.url));
  const result = spawnSync(process.execPath, [storyScript],
    { encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.deepEqual(summary.highlights, {
    initialNorthAt31: 'unconfirmed-free',
    initialSouthAt30: 'false-free',
    supplementNorthAt31: 'false-free',
    conflictSouthAt30: 'unconfirmed-free',
    voucherBAfterSupplement: 'original-package',
    heldBundle: 'order-bundle',
  });
});

test('凭证与归属的别名入口导出同一套实现', () => {
  assert.equal(verifyViaVoucherAlias, verifyDispatchVoucher);
  assert.equal(readObservationsAlias, readObservations);
});
