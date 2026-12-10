import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { compileController, makeStation } from '../fixtures/station.js';
import { explain, inspectBundle } from '../audit/inspection.js';
import { seal } from '../audit/report-file.js';
import { issueDispatchVoucher } from '../audit/dispatch.js';
import { sha256 } from '../recorder/contract.js';

// 用 GCC 编译的原生控制器产出真实半写槽（torn 模式），再补一份独立观测，
// 验证作用域化在原生环字节上同样成立，而不是只在 JS 构造镜像上成立。
let work;
let directory;
let report;

before(async () => {
  work = await mkdtemp(join(tmpdir(), 'native-attribution-'));
  const executable = await compileController(join(work, 'controller'));
  directory = join(work, 'torn-attributed');
  const manifest = await makeStation(executable, directory, 'torn');
  const witness = `${JSON.stringify({ kind: 'independent-observation', sequence: 5, port: 1, tick: 30 })}\n`;
  await writeFile(join(directory, 'witness.ndjson'), witness);
  manifest.observations = { file: 'witness.ndjson', sha256: sha256(Buffer.from(witness)) };
  await writeFile(join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  report = await inspectBundle(directory);
});

after(async () => {
  await rm(work, { recursive: true, force: true });
});

test('原生半写槽经独立观测归属后只待核对应枪，另一枪的完整误报仍可开单', () => {
  const gap5 = report.coverage.gaps.find((gap) => gap.first === 5);
  assert.equal(gap5.scope, 'ports');
  assert.deepEqual(gap5.ports, [1]);
  assert.equal(gap5.witnesses[0].file, 'witness.ndjson');

  const northAt31 = explain(report, 'north-dc', 31);
  assert.equal(northAt31.classification, 'unconfirmed-free');
  assert.equal(northAt31.site.evidence.attribution.port, 1);

  // 未加归属时这里会被全局缺口打成 controller-gap；作用域化后 south-ac 保持已确认空闲。
  const southAt31 = explain(report, 'south-ac', 31);
  assert.equal(southAt31.classification, 'matched');
  assert.equal(southAt31.site.state, 'available');

  // 35 刻度的完整占用帧与仍有效的 free 回执构成 [35,38) 误报，可先行派工。
  const southAt36 = explain(report, 'south-ac', 36);
  assert.equal(southAt36.classification, 'false-free');
  assert.equal(southAt36.site.state, 'occupied');
  assert.equal(southAt36.site.evidence.sequence, 6);

  const voucher = issueDispatchVoucher(seal(report), 'south-ac');
  assert.ok(voucher.voucher.decision.windows.some((window) =>
    window.from === 35 && window.to === 38 && window.classification === 'false-free'));
});

test('同一原生包不带独立观测时维持基线的全枪缺口语义', async () => {
  const plainDirectory = join(work, 'torn-plain');
  const executable = join(work, 'controller');
  await makeStation(executable, plainDirectory, 'torn');
  const plain = await inspectBundle(plainDirectory);
  const gap5 = plain.coverage.gaps.find((gap) => gap.first === 5);
  assert.equal(gap5.scope, undefined);
  const southAt31 = explain(plain, 'south-ac', 31);
  assert.equal(southAt31.site.reason, 'controller-gap');
  assert.equal(southAt31.classification, 'unconfirmed-free');
});
