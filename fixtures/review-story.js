import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import { sha256 } from '../recorder/contract.js';
import { readReport } from '../audit/report-file.js';
import { offer, ack } from './station.js';

// 复盘故事：
//  north-dc(1, dc) 的 5 号故障槽半写，独立观测把归属证明到 1 号枪；
//  south-ac(2, ac) 在争议间隔之前就有连续占用观测，平台却仍发布 free，
//  凭初始报告即可开单派工；7 号槽无任何归属，维持全枪必要待核。
//  晚班可信补读修好 5 号槽后，north-dc 的误报才被坐实；旧派工凭证始终按当时材料可复查。
export const STORY = {
  station: 'review-story',
  boot: 17,
  period: { from: 0, to: 120 },
  policy: { maxSilence: 30, idleConfirm: 8, publicLifetime: 40 },
  ports: [
    { index: 1, id: 'north-dc', connector: 'dc', minimumAmps: 40 },
    { index: 2, id: 'south-ac', connector: 'ac', minimumAmps: 16 },
  ],
};

const IDLE_BITS = 1 | 4 | 16; // present | enabled | selfTest
const USED_BITS = 1 | 2 | 4 | 8; // present | plugged | enabled | energized

export function storyGatewayRows() {
  // 行序即记录顺序，tick 必须单调。
  return [
    offer('a-free', 1, 1, 18, 'free', 3),
    ack('a-free', 20),
    offer('b-free', 2, 1, 22, 'free', 4),
    ack('b-free', 24),
  ];
}

export function observationRow(sequence, port, tick) {
  return { kind: 'independent-observation', sequence, port, tick };
}

const intakeSlots = [
  { sequence: 1, tick: 8, port: 1, bits: IDLE_BITS, availableAmps: 80 },
  { sequence: 2, tick: 10, port: 2, bits: USED_BITS, availableAmps: 32, session: 201, meterWatts: 4200 },
  { sequence: 3, tick: 16, port: 1, bits: IDLE_BITS, availableAmps: 80 },
  { sequence: 4, tick: 20, port: 2, bits: USED_BITS, availableAmps: 32, session: 201, meterWatts: 4200 },
  // 5 号：目标内容是 fault=44 的故障帧，但提交代际只写到一半。
  { sequence: 5, tick: 30, port: 1, bits: IDLE_BITS, fault: 44, availableAmps: 0, torn: true },
  { sequence: 6, tick: 34, port: 2, bits: USED_BITS, availableAmps: 32, session: 201, meterWatts: 4200 },
  // 7 号：另一个连归属都无法证实的半写槽；体字段里的 port=2 只是不可采信的字节。
  { sequence: 7, tick: 42, port: 2, bits: IDLE_BITS, availableAmps: 32, torn: true },
];

const repairSlots = intakeSlots.map((slot) => (slot.sequence === 5 ? { ...slot, torn: false } : slot));

const conflictCopyASlots = intakeSlots.map((slot) =>
  slot.sequence === 5 ? { ...slot, torn: false } : slot);
const conflictCopyBSlots = intakeSlots.map((slot) =>
  slot.sequence === 5 ? { ...slot, torn: false, fault: 7 } : slot);

// 按 README 的 40 字节头/槽布局写出原生可解析环镜像。
export function encodeRing({ capacity = 16, boot = STORY.boot, cursor, captureTick, slots }) {
  const buffer = Buffer.alloc(40 + 40 * capacity);
  buffer.write('BAYR', 0, 'ascii');
  buffer.writeUInt16LE(1, 4); // ABI
  buffer.writeUInt16LE(40, 6); // stride
  buffer.writeUInt32LE(capacity, 8);
  buffer.writeUInt32LE(boot, 12);
  buffer.writeUInt32LE(cursor, 16);
  buffer.writeUInt32LE(captureTick, 20);
  buffer.writeUInt32LE(cursor * 2, 24); // 头起止提交代际相等且为游标两倍
  buffer.writeUInt32LE(cursor * 2, 28);
  for (const slot of slots) {
    const position = 40 + ((slot.sequence - 1) % capacity) * 40;
    buffer.writeUInt32LE(slot.sequence * 2, position + 0);
    buffer.writeUInt32LE(slot.sequence, position + 4);
    buffer.writeUInt32LE(slot.tick, position + 8);
    buffer.writeUInt16LE(slot.port, position + 12);
    buffer.writeUInt16LE(slot.bits, position + 14);
    buffer.writeUInt16LE(slot.fault ?? 0, position + 16);
    buffer.writeUInt16LE(slot.availableAmps ?? 0, position + 18);
    buffer.writeUInt32LE(slot.session ?? 0, position + 20);
    buffer.writeInt32LE(slot.meterWatts ?? 0, position + 24);
    buffer.writeUInt32LE(0, position + 28);
    buffer.writeUInt32LE(crc32(buffer.subarray(position + 4, position + 32)), position + 32);
    buffer.writeUInt32LE(slot.sequence * 2, position + 36);
    if (slot.torn) {
      buffer.writeUInt32LE(slot.sequence * 2 - 1, position + 0);
    }
  }
  buffer.writeUInt32LE(crc32(buffer.subarray(0, 32)), 32);
  return buffer;
}

async function writePackage(directory, { ringFiles, gatewayRows, witnessRows }) {
  await mkdir(directory, { recursive: true });
  const snapshots = [];
  for (const { name, bytes } of ringFiles) {
    await writeFile(join(directory, name), bytes);
    snapshots.push({ file: name, sha256: sha256(bytes) });
  }
  const gatewayText = `${gatewayRows.map((row) => JSON.stringify(row)).join('\n')}\n`;
  await writeFile(join(directory, 'gateway.ndjson'), gatewayText);
  const manifest = {
    schema: 1,
    station: STORY.station,
    boot: STORY.boot,
    period: STORY.period,
    ports: STORY.ports,
    snapshots,
    gateway: { file: 'gateway.ndjson', sha256: sha256(Buffer.from(gatewayText)) },
    policy: STORY.policy,
  };
  if (witnessRows && witnessRows.length) {
    const witnessText = `${witnessRows.map((row) => JSON.stringify(row)).join('\n')}\n`;
    await writeFile(join(directory, 'witness.ndjson'), witnessText);
    manifest.observations = { file: 'witness.ndjson', sha256: sha256(Buffer.from(witnessText)) };
  }
  await writeFile(join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export async function buildStoryWorkspace(work) {
  await mkdir(work, { recursive: true });
  const intakeRing = encodeRing({ cursor: 7, captureTick: 120, slots: intakeSlots });
  const repairRing = encodeRing({ cursor: 7, captureTick: 121, slots: repairSlots });
  const copyA = encodeRing({ cursor: 7, captureTick: 120, slots: conflictCopyASlots });
  const copyB = encodeRing({ cursor: 7, captureTick: 120, slots: conflictCopyBSlots });
  const gatewayRows = storyGatewayRows();
  const witnessOne = [observationRow(5, 1, 30)];
  const witnessConflict = [observationRow(5, 1, 30), observationRow(5, 2, 30)];
  const directories = {
    intake: join(work, 'intake'),
    supplement: join(work, 'supplement'),
    conflictWitness: join(work, 'conflict-witness'),
    conflictCopies: join(work, 'conflict-copies'),
    conflictCopiesRev: join(work, 'conflict-copies-rev'),
  };
  await writePackage(directories.intake, {
    ringFiles: [{ name: 'ring.bin', bytes: intakeRing }],
    gatewayRows, witnessRows: witnessOne,
  });
  await writePackage(directories.supplement, {
    ringFiles: [
      { name: 'ring-torn.bin', bytes: intakeRing },
      { name: 'ring-repair.bin', bytes: repairRing },
    ],
    gatewayRows, witnessRows: witnessOne,
  });
  await writePackage(directories.conflictWitness, {
    ringFiles: [{ name: 'ring.bin', bytes: intakeRing }],
    gatewayRows, witnessRows: witnessConflict,
  });
  await writePackage(directories.conflictCopies, {
    ringFiles: [
      { name: 'copy-a.bin', bytes: copyA },
      { name: 'copy-b.bin', bytes: copyB },
    ],
    gatewayRows,
  });
  await writePackage(directories.conflictCopiesRev, {
    ringFiles: [
      { name: 'copy-b.bin', bytes: copyB },
      { name: 'copy-a.bin', bytes: copyA },
    ],
    gatewayRows,
  });
  return { work, directories };
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`复盘故事验收失败：${message}`);
  }
}

export async function runStoryAcceptance(work) {
  const workspace = work ?? await mkdtemp(join(tmpdir(), 'station-review-story-'));
  const bin = fileURLToPath(new URL('../bin/station-audit.js', import.meta.url));
  const spawn = (args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', timeout: 30000 });
  const cliJson = (args) => {
    const result = spawn(args);
    assert(result.status === 0, `CLI 应成功：${args.join(' ')}\n${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  const cliFails = (args, pattern) => {
    const result = spawn(args);
    assert(result.status !== 0, `CLI 应失败：${args.join(' ')}`);
    if (pattern) assert(pattern.test(result.stderr), `stderr 应匹配 ${pattern}：\n${result.stderr}`);
    return result.stderr;
  };

  const { directories: d } = await buildStoryWorkspace(workspace);
  const p = (name) => join(workspace, name);

  // 1) 正常接案入口：初始采集包复盘。
  const r1Path = p('report-r1.json');
  const r1Receipt = cliJson(['audit', d.intake, r1Path]);
  const r1 = (await readReport(r1Path)).report;

  const attribution = r1.observations.attributions;
  assert(attribution.length === 1 && attribution[0].sequence === 5
    && attribution[0].port === 1 && attribution[0].tick === 30
    && attribution[0].file === 'witness.ndjson', '5 号半写槽应由独立观测归属到 north-dc');
  const gap5 = r1.coverage.gaps.find((gap) => gap.first === 5);
  const gap7 = r1.coverage.gaps.find((gap) => gap.first === 7);
  assert(gap5.scope === 'ports' && JSON.stringify(gap5.ports) === '[1]', '5 号缺口作用域仅限 1 号枪');
  assert(!Object.hasOwn(gap7, 'scope'), '无归属的 7 号缺口维持全枪待核');
  assert(r1.ports[0].durations['false-free'] === 0, '补读前受影响枪不得计作已证实误导');
  const b = r1.ports.find((port) => port.id === 'south-ac');
  assert(b.durations['false-free'] === 10, '证据完整的 south-ac 误报必须保留（[24,34) 共 10 刻度）');

  const a31 = cliJson(['explain', r1Path, 'north-dc', '31']);
  assert(a31.classification === 'unconfirmed-free'
    && a31.site.evidence.firstMissing === 5
    && a31.site.evidence.attribution.port === 1, 'north-dc@31 只能是带归属的待核');
  const a25 = cliJson(['explain', r1Path, 'north-dc', '25']);
  assert(a25.classification === 'matched', '归属缺口起点之前的空闲结论仍可成立');
  const b30 = cliJson(['explain', r1Path, 'south-ac', '30']);
  assert(b30.classification === 'false-free' && b30.site.state === 'occupied'
    && b30.site.evidence.sequence === 4 && b30.site.evidence.offset === 160
    && b30.platform.receipt.id === 'b-free' && [b30.from, b30.to].join(',') === '24,34',
    'south-ac@30 凭争议前占用观测与有效 free 回执构成可派工误报');
  const b40 = cliJson(['explain', r1Path, 'south-ac', '40']);
  assert(b40.classification === 'unconfirmed-free' && b40.site.evidence.firstMissing === 7,
    'south-ac 因无归属槽位产生的待核段不得算作误报');
  const qualityAc = cliJson(['quality', r1Path, 'ac', '0', '120']);
  assert(qualityAc.tasks.some((task) => task.category === 'dispatch' && task.port === 'south-ac'
    && task.from === 24 && task.to === 34), '质检窗口应给出 south-ac 派工任务');

  // 2) 先发的单枪派工凭证 + 仅含该单材料的证据包。
  const voucherB = p('voucher-b.json');
  const bundleB = p('bundle-b');
  const issuedB = cliJson(['dispatch', r1Path, 'south-ac', voucherB, d.intake, bundleB]);
  assert(/^DV-[0-9a-f]{16}$/.test(issuedB.id), '派工凭证编号');
  assert(issuedB.windows.length === 1 && issuedB.windows[0].from === 24
    && issuedB.windows[0].to === 34 && issuedB.windows[0].receipt === 'b-free', '凭证冻结单枪派工窗口');
  assert((await readFile(join(bundleB, 'bundle-manifest.json'), 'utf8')).includes('dispatch-bundle'),
    '材料包清单存在');
  const bundleRing = await readFile(join(bundleB, 'materials', 'ring.bin'));
  assert(sha256(bundleRing) === r1.coverage.snapshots[0].sha256, '材料包环原件摘要一致');
  await rm(join(bundleB, 'materials', 'witness.ndjson'), { force: true }); // B 单不依赖归属侧车
  const bundleFiles = await readdir(join(bundleB, 'materials'));
  assert(bundleFiles.includes('ring.bin') && bundleFiles.includes('gateway.ndjson')
    && !bundleFiles.includes('witness.ndjson'), '材料包只含该单关联原件');

  const checkOriginal = cliJson(['voucher-check', voucherB, d.intake]);
  assert(checkOriginal.verified === true && checkOriginal.basis === 'original-package'
    && checkOriginal.citations.frameChecks >= 4 && checkOriginal.citations.receiptChecks >= 1,
    '凭证应按原采集包当时材料复查通过');
  const checkFrozen = cliJson(['voucher-check', voucherB]);
  assert(checkFrozen.verified === true && checkFrozen.basis === 'frozen-report', '无材料时仍可核验冻结依据');

  // 领取人只持材料包（复制到全新目录，脱离原采集包）即可判断派工依据。
  const heldBundle = p('held-bundle');
  await cp(bundleB, heldBundle, { recursive: true });
  const checkHeld = cliJson(['voucher-check', join(heldBundle, 'voucher.json'), heldBundle]);
  assert(checkHeld.verified === true && checkHeld.basis === 'order-bundle'
    && checkHeld.citations.files.some((file) => file.file === 'ring.bin')
    && checkHeld.citations.files.some((file) => file.file === 'gateway.ndjson'),
    '仅持该单材料包也必须完成凭证复查');

  // 无派工误报的枪不得开单。
  cliFails(['dispatch', r1Path, 'north-dc', p('voucher-a-early.json')], /没有证据完整的可派工误报/);

  // 3) 晚班可信补读到站：新包重新复盘，5 号槽坐实 north-dc 误报。
  const r2Path = p('report-r2.json');
  cliJson(['audit', d.supplement, r2Path]);
  const r2 = (await readReport(r2Path)).report;
  assert(r2.coverage.missing === 1 && r2.coverage.gaps.length === 1
    && r2.coverage.gaps[0].first === 7 && !Object.hasOwn(r2.coverage.gaps[0], 'scope'),
    '补读后 5 号槽闭合，仅剩无归属的 7 号缺口');
  assert(r2.observations.attributions.length === 0
    && r2.observations.corroborations.length === 1
    && r2.observations.corroborations[0].sequence === 5, '补读副本与独立观测归属一致时互为佐证');
  const a31r2 = cliJson(['explain', r2Path, 'north-dc', '31']);
  assert(a31r2.classification === 'false-free' && a31r2.site.fault === 44
    && a31r2.site.evidence.sequence === 5
    && a31r2.site.evidence.file === 'ring-repair.bin', '可信补读把 north-dc@31 坐实为误报');
  const b30r2 = cliJson(['explain', r2Path, 'south-ac', '30']);
  assert(b30r2.classification === 'false-free' && b30r2.site.evidence.sequence === 4,
    '补读不改变 south-ac 已有的完整依据');

  // 4) 补读到站后，先发凭证仍按当时材料核验；旧报告重放摘要不变。
  const checkOldAfter = cliJson(['voucher-check', voucherB, d.intake]);
  assert(checkOldAfter.verified === true && checkOldAfter.basis === 'original-package',
    '补读到站后旧派工凭证必须仍可按当时材料核验');
  const replay = cliJson(['verify', r1Path, d.intake, r1Receipt.sha256]);
  assert(replay.replayed === true, '旧报告与原采集包重放一致');
  const checkOldHeldAfter = cliJson(['voucher-check', join(heldBundle, 'voucher.json'), heldBundle]);
  assert(checkOldHeldAfter.verified === true, '领取人手中的材料包复查不受补读影响');

  // 补证后为新坐实的 north-dc 开第二张单并复查。
  const voucherA = p('voucher-a.json');
  const bundleA = p('bundle-a');
  const issuedA = cliJson(['dispatch', r2Path, 'north-dc', voucherA, d.supplement, bundleA]);
  assert(issuedA.windows.some((window) => window.from === 30 && window.to === 34
    && window.receipt === 'a-free'), '补证后应为 north-dc 开具 [30,34) 派工单');
  const checkA = cliJson(['voucher-check', voucherA, d.supplement]);
  assert(checkA.verified === true && checkA.basis === 'original-package', 'north-dc 凭证对补读包复查通过');
  const checkABundle = cliJson(['voucher-check', join(bundleA, 'voucher.json'), bundleA]);
  assert(checkABundle.verified === true && checkABundle.basis === 'order-bundle', 'north-dc 材料包复查通过');
  const bundleAMaterials = await readdir(join(bundleA, 'materials'));
  assert(bundleAMaterials.includes('ring-torn.bin') && bundleAMaterials.includes('ring-repair.bin'),
    '新单材料包同时保留半写原始副本与可信补读副本');

  // 5) 两个归属观测彼此冲突：不得按行序/到件顺序下结论，维持必要待核并记录冲突。
  const r3Path = p('report-r3.json');
  cliJson(['audit', d.conflictWitness, r3Path]);
  const r3 = (await readReport(r3Path)).report;
  assert(r3.observations.conflicts.length === 1
    && r3.observations.conflicts[0].sequence === 5
    && r3.observations.conflicts[0].candidates.length === 2, '归属冲突必须留痕');
  const gap5r3 = r3.coverage.gaps.find((gap) => gap.first === 5);
  assert(!Object.hasOwn(gap5r3, 'scope'), '冲突归属不能缩小作用域');
  const conflictA = cliJson(['explain', r3Path, 'north-dc', '31']);
  const conflictB = cliJson(['explain', r3Path, 'south-ac', '30']);
  assert(conflictA.classification === 'unconfirmed-free'
    && conflictA.site.evidence.firstMissing === 5 && !conflictA.site.evidence.attribution,
    '冲突时 north-dc 维持待核且不采用任一归属');
  assert(conflictB.classification === 'unconfirmed-free'
    && conflictB.site.evidence.firstMissing === 5, '冲突缺口按全枪必要待核处理');

  // 6) 两个看似合理的已提交副本冲突：整包拒绝；调换清单顺序结论不变。
  cliFails(['audit', d.conflictCopies, p('report-r4.json')], /内容不同的已提交环槽，序号 5/);
  cliFails(['audit', d.conflictCopiesRev, p('report-r5.json')], /内容不同的已提交环槽，序号 5/);

  return {
    work: workspace,
    r1Sha256: r1Receipt.sha256,
    voucherB: issuedB.id,
    voucherA: issuedA.id,
    highlights: {
      initialNorthAt31: a31.classification,
      initialSouthAt30: b30.classification,
      supplementNorthAt31: a31r2.classification,
      conflictSouthAt30: conflictB.classification,
      voucherBAfterSupplement: checkOldAfter.basis,
      heldBundle: checkHeld.basis,
    },
  };
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (invokedPath === import.meta.url) {
  runStoryAcceptance()
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((error) => {
      console.error(`复盘故事验收失败：${error.message}`);
      process.exitCode = 1;
    });
}
