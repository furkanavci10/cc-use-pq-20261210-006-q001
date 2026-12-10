import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { crc32 } from 'node:zlib';
import { sha256 } from '../recorder/contract.js';
import { readObservations } from '../recorder/observations.js';
import { readSnapshot } from '../recorder/ring.js';
import { encodeRing } from '../fixtures/review-story.js';

let work;
before(async () => {
  work = await mkdtemp(join(tmpdir(), 'attribution-tests-'));
});
after(async () => {
  await rm(work, { recursive: true, force: true });
});

async function writeSidecar(name, text, manifestKey = 'observations') {
  const file = join(work, name);
  await writeFile(file, text);
  const descriptor = { file: name, sha256: sha256(Buffer.from(text)) };
  return { root: work, manifest: { [manifestKey]: descriptor }, cursor: 7, ports: new Set([1, 2]) };
}

test('独立观测接受规范记录与别名键，重复行去重并计数', async () => {
  const text = [
    JSON.stringify({ kind: 'independent-observation', sequence: 5, port: 1, tick: 30 }),
    JSON.stringify({ kind: 'observation', seq: 5, portIndex: 1, observedTick: 30 }),
    JSON.stringify({ kind: 'witness', slotSequence: 6, hardwarePort: 2, at: 34 }),
  ].join('\n') + '\n';
  const input = await writeSidecar('witness-a.ndjson', text);
  const result = await readObservations(input.root, input.manifest, input.cursor, input.ports, new Map());
  assert.equal(result.records.length, 2);
  assert.equal(result.retries, 1);
  assert.deepEqual([...result.attributions.keys()], [5, 6]);
  assert.equal(result.attributions.get(5).file, 'witness-a.ndjson');
  assert.equal(result.attributions.get(6).port, 2);
});

test('同一槽序两个合理归属冲突时不产生生效归属，也不按行序择一', async () => {
  const text = [
    JSON.stringify({ sequence: 5, port: 1, tick: 30 }),
    JSON.stringify({ sequence: 5, port: 2, tick: 30 }),
  ].join('\n') + '\n';
  const input = await writeSidecar('witness-conflict.ndjson', text);
  const result = await readObservations(input.root, input.manifest, 7, new Set([1, 2]), new Map());
  assert.equal(result.attributions.size, 0);
  assert.equal(result.conflicts.length, 1);
  assert.deepEqual(result.conflicts[0].candidates.map((c) => c.port), [1, 2]);
});

test('独立观测与已提交环槽的枪口归属矛盾时拒绝整包', async () => {
  const text = JSON.stringify({ sequence: 5, port: 2, tick: 30 }) + '\n';
  const input = await writeSidecar('witness-cross.ndjson', text);
  const committed = new Map([[5, { sequence: 5, port: 1, tick: 30 }]]);
  await assert.rejects(
    readObservations(input.root, input.manifest, 7, new Set([1, 2]), committed),
    /枪口归属与已提交环槽互相冲突/,
  );
});

test('引用未登记枪口或越界槽序号的观测被拒绝', async () => {
  const badPort = await writeSidecar('witness-bad-port.ndjson',
    JSON.stringify({ sequence: 5, port: 9, tick: 30 }) + '\n');
  await assert.rejects(readObservations(badPort.root, badPort.manifest, 7, new Set([1, 2]), new Map()),
    /未登记枪口/);
  const badSeq = await writeSidecar('witness-bad-seq.ndjson',
    JSON.stringify({ sequence: 99, port: 1, tick: 30 }) + '\n');
  await assert.rejects(readObservations(badSeq.root, badSeq.manifest, 7, new Set([1, 2]), new Map()),
    /槽序号/);
  const malformed = await writeSidecar('witness-bad-json.ndjson', '{not-json\n');
  await assert.rejects(readObservations(malformed.root, malformed.manifest, 7, new Set([1, 2]), new Map()),
    /不是有效 JSON/);
});

test('JS 构造的半写环镜像被生产解析器识别为 torn-slot，补写后成为已提交帧', () => {
  const torn = encodeRing({
    cursor: 2, captureTick: 40,
    slots: [
      { sequence: 1, tick: 8, port: 1, bits: 21, availableAmps: 80 },
      { sequence: 2, tick: 30, port: 1, bits: 21, fault: 44, availableAmps: 0, torn: true },
    ],
  });
  const first = readSnapshot(torn, 'story-torn.bin', 17, new Set([1, 2]));
  assert.deepEqual(first.diagnostics, [
    { sequence: 2, position: 80, reason: 'torn-slot' },
  ]);
  assert.equal(first.records.has(2), false);

  const repaired = encodeRing({
    cursor: 2, captureTick: 41,
    slots: [
      { sequence: 1, tick: 8, port: 1, bits: 21, availableAmps: 80 },
      { sequence: 2, tick: 30, port: 1, bits: 21, fault: 44, availableAmps: 0 },
    ],
  });
  const second = readSnapshot(repaired, 'story-repair.bin', 17, new Set([1, 2]));
  assert.equal(second.diagnostics.length, 0);
  assert.equal(second.records.get(2).fault, 44);
  assert.equal(second.records.get(2).shaPosition, 80);
  // 构造器写出的 CRC 与 zlib 直接计算一致。
  const slotPosition = 80;
  assert.equal(crc32(repaired.subarray(slotPosition + 4, slotPosition + 32)),
    repaired.readUInt32LE(slotPosition + 32));
});
