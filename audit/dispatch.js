import { copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { sha256, json, loadManifest, readLocal, record, utf8 } from '../recorder/contract.js';
import { validateReport } from './report-validation.js';
import { writeOnce } from './report-file.js';
import { taskCategory } from './quality.js';
import { CitationMaterials } from './citations.js';

const MAX_VOUCHER_BYTES = 32 * 1024 * 1024;
const MAX_BUNDLE_MANIFEST = 256 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const VOUCHER_ID = /^DV-[0-9a-f]{16}$/;
const HASH = /^[a-f0-9]{64}$/;

function check(condition, message) {
  if (!condition) {
    throw new Error(`派工凭证校验失败：${message}`);
  }
}

// 从冻结报告中选出某枪所有“已证实误报 → 派工”的时段。
// 判定与 quality 命令使用同一套 taskCategory，避免开单口径与质检口径分叉。
export function selectDispatch(report, portId) {
  const port = report.ports.find((candidate) => candidate.id === portId);
  if (!port) {
    throw new Error('派工枪口不属于这份报告');
  }
  const windows = [];
  for (const row of port.timeline) {
    if (taskCategory(row) !== 'dispatch') {
      continue;
    }
    check(row.classification === 'false-free', '派工时段必须是已坐实的对外误报');
    windows.push({
      from: row.from,
      to: row.to,
      classification: row.classification,
      effect: row.effect,
      reason: row.site.reason,
      receipt: row.platform.receipt ? { ...row.platform.receipt } : null,
      site: {
        state: row.site.state,
        reason: row.site.reason,
        evidence: row.site.evidence,
        ...(row.site.fault !== undefined ? { fault: row.site.fault } : {}),
      },
    });
  }
  windows.sort((a, b) => a.from - b.from || a.to - b.to);
  if (!windows.length) {
    throw new Error(`枪口 ${portId} 在这份报告中没有证据完整的可派工误报时段`);
  }
  return { port, windows };
}

function collectMaterials(report, port) {
  const snapshots = new Map(report.coverage.snapshots.map((snapshot) => [snapshot.file, snapshot.sha256]));
  const materials = new Map();
  const add = (role, file, hash) => {
    if (!file || !hash) return;
    const key = `${role}:${file}`;
    if (!materials.has(key)) {
      materials.set(key, { role, file, sha256: hash });
    }
  };
  add('gateway', report.gateway.file, report.gateway.sha256);
  for (const row of port.timeline) {
    for (const reference of [row.site.evidence, row.site.sinceEvidence]) {
      if (reference?.file) {
        add('ring', reference.file, snapshots.get(reference.file));
      }
      if (reference?.attribution?.file) {
        add('observations', reference.attribution.file, report.observations?.sha256);
      }
    }
    const sourceSequence = row.platform.receipt?.sourceSequence;
    if (sourceSequence) {
      const source = port.timeline
        .flatMap((candidate) => [candidate.site.evidence, candidate.site.sinceEvidence])
        .find((reference) => reference?.sequence === sourceSequence && reference.file);
      if (source) {
        add('ring', source.file, snapshots.get(source.file));
      }
    }
  }
  return [...materials.values()].sort((left, right) =>
    left.role.localeCompare(right.role, 'en') || left.file.localeCompare(right.file));
}

export function validateDispatchVoucher(voucher) {
  record(voucher, ['schema', 'kind', 'id', 'station', 'boot', 'period', 'policy',
    'reportSha256', 'manifestSha256', 'port', 'decision', 'report', 'materials'], '派工凭证');
  check(voucher.schema === 1 && voucher.kind === 'dispatch-voucher', '凭证版本或类别');
  check(VOUCHER_ID.test(voucher.id), '凭证编号');
  check(typeof voucher.station === 'string' && voucher.station.length > 0, '场站标识');
  check(Number.isSafeInteger(voucher.boot) && voucher.boot >= 1, '启动代际');
  check(voucher.period && Number.isSafeInteger(voucher.period.from)
    && Number.isSafeInteger(voucher.period.to) && voucher.period.from < voucher.period.to, '复盘时段');
  check(HASH.test(voucher.reportSha256) && HASH.test(voucher.manifestSha256), '冻结摘要');
  record(voucher.port, ['index', 'id', 'connector', 'minimumAmps'], '凭证枪口');
  check(['ac', 'dc'].includes(voucher.port.connector), '接口类型');
  record(voucher.decision, ['category', 'basis', 'windows'], '派工决定');
  check(voucher.decision.category === 'dispatch' && voucher.decision.basis === 'confirmed-false-free',
    '派工决定类别');
  check(Array.isArray(voucher.decision.windows) && voucher.decision.windows.length > 0, '派工时段');
  for (const window of voucher.decision.windows) {
    check(Number.isSafeInteger(window.from) && Number.isSafeInteger(window.to)
      && window.from >= voucher.period.from && window.to <= voucher.period.to
      && window.from < window.to && window.classification === 'false-free', '派工时段范围');
  }
  check(Array.isArray(voucher.materials), '关联材料清单');
  for (const material of voucher.materials) {
    record(material, ['role', 'file', 'sha256'], '凭证关联材料');
    check(['ring', 'gateway', 'observations'].includes(material.role) && HASH.test(material.sha256),
      '关联材料身份');
  }
  // 内嵌的冻结报告必须自身通过全部复盘校验，且其规范摘要与凭证登记一致。
  validateReport(voucher.report);
  check(sha256(Buffer.from(JSON.stringify(voucher.report))) === voucher.reportSha256,
    '凭证内嵌报告与冻结摘要不符');
  const port = voucher.report.ports.find((candidate) => candidate.id === voucher.port.id);
  check(port && port.index === voucher.port.index
    && port.connector === voucher.port.connector
    && port.minimumAmps === voucher.port.minimumAmps, '凭证枪口与冻结报告不一致');
  const { windows } = selectDispatch(voucher.report, voucher.port.id);
  check(JSON.stringify(windows) === JSON.stringify(voucher.decision.windows),
    '凭证派工时段不能由冻结报告复现');
}

export function issueDispatchVoucher(savedReport, portId) {
  const report = savedReport.report;
  const { port, windows } = selectDispatch(report, portId);
  const materials = collectMaterials(report, port);
  const reportSha256 = savedReport.sha256 ?? sha256(Buffer.from(JSON.stringify(report)));
  const seed = sha256(Buffer.from(JSON.stringify([
    reportSha256, port.index, windows.map((window) => [window.from, window.to, window.classification]),
  ])));
  const voucher = {
    schema: 1,
    kind: 'dispatch-voucher',
    id: `DV-${seed.slice(0, 16)}`,
    station: report.station,
    boot: report.boot,
    period: report.period,
    policy: report.policy,
    reportSha256,
    manifestSha256: report.manifestSha256,
    port: {
      index: port.index,
      id: port.id,
      connector: port.connector,
      minimumAmps: port.minimumAmps,
    },
    decision: {
      category: 'dispatch',
      basis: 'confirmed-false-free',
      windows,
    },
    report,
    materials,
  };
  validateDispatchVoucher(voucher);
  return { voucher, sha256: sha256(Buffer.from(JSON.stringify(voucher))) };
}

export async function readVoucherFile(filename, expectedSha) {
  const data = await readLocal(resolve(filename), MAX_VOUCHER_BYTES);
  const envelope = json(utf8(data, '派工凭证'), '派工凭证');
  record(envelope, ['voucher', 'sha256'], '派工凭证封套');
  validateDispatchVoucher(envelope.voucher);
  const actual = sha256(Buffer.from(JSON.stringify(envelope.voucher)));
  if (actual !== envelope.sha256) {
    throw new Error('派工凭证内容摘要不符');
  }
  if (expectedSha !== undefined && expectedSha !== envelope.sha256) {
    throw new Error('派工凭证不匹配接收方的已知摘要');
  }
  return { voucher: envelope.voucher, sha256: envelope.sha256 };
}

function defaultBundleDir(voucherPath) {
  const resolved = resolve(voucherPath);
  const stem = resolved.replace(/\.json$/i, '');
  return `${stem}-bundle`;
}

async function buildVoucherBundle(packageDir, sealed, voucherPath, explicitBundleDir) {
  const manifestInfo = await loadManifest(packageDir);
  if (manifestInfo.manifestHash !== sealed.voucher.manifestSha256) {
    throw new Error('关联材料目录的采集声明与凭证冻结报告不匹配');
  }
  const bundleDir = resolve(explicitBundleDir ?? defaultBundleDir(voucherPath));
  const materialsDir = join(bundleDir, 'materials');
  await mkdir(materialsDir, { recursive: true });
  const files = [];
  for (const material of sealed.voucher.materials) {
    const source = join(manifestInfo.root, material.file);
    const destination = join(materialsDir, material.file);
    await copyFile(source, destination);
    const bytes = await readFile(destination);
    if (sha256(bytes) !== material.sha256) {
      throw new Error(`凭证关联材料 ${material.file} 复制后摘要不符`);
    }
    files.push({ ...material });
  }
  await copyFile(join(manifestInfo.root, 'manifest.json'), join(bundleDir, 'package-manifest.json'));
  const bundleManifest = {
    schema: 1,
    kind: 'dispatch-bundle',
    voucherSha256: sealed.sha256,
    station: sealed.voucher.station,
    port: sealed.voucher.port,
    files,
  };
  await writeFile(join(bundleDir, 'bundle-manifest.json'),
    `${JSON.stringify(bundleManifest, null, 2)}\n`);
  await writeFile(join(bundleDir, 'voucher.json'),
    `${JSON.stringify({ voucher: sealed.voucher, sha256: sealed.sha256 })}\n`);
  return { directory: bundleDir, files: files.map(({ role, file }) => ({ role, file })) };
}

export async function publishDispatchVoucher(voucherPath, savedReport, portId, packageDir, bundleDir) {
  const sealed = issueDispatchVoucher(savedReport, portId);
  const destination = resolve(voucherPath);
  const data = Buffer.from(`${JSON.stringify({ voucher: sealed.voucher, sha256: sealed.sha256 })}\n`);
  if (data.length > MAX_VOUCHER_BYTES) {
    throw new Error('派工凭证超过可交接大小');
  }
  try {
    await writeOnce(destination, data);
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
    await readVoucherFile(destination, sealed.sha256);
  }
  let bundle = null;
  if (packageDir) {
    bundle = await buildVoucherBundle(packageDir, sealed, destination, bundleDir);
  }
  return {
    sha256: sealed.sha256,
    id: sealed.voucher.id,
    station: sealed.voucher.station,
    port: sealed.voucher.port,
    windows: sealed.voucher.decision.windows.map(({ from, to, classification, receipt }) =>
      ({ from, to, classification, receipt: receipt?.id ?? null })),
    ...(bundle ? { bundle } : {}),
  };
}

async function readBundleManifest(root) {
  const path = join(root, 'bundle-manifest.json');
  const bytes = await readLocal(path, MAX_BUNDLE_MANIFEST);
  const manifest = json(utf8(bytes, '派工材料包清单'), '派工材料包清单');
  record(manifest, ['schema', 'kind', 'voucherSha256', 'station', 'port', 'files'], '派工材料包清单');
  if (manifest.schema !== 1 || manifest.kind !== 'dispatch-bundle') {
    throw new Error('派工材料包清单版本或类别无效');
  }
  check(Array.isArray(manifest.files) && manifest.files.length > 0, '派工材料包没有关联原件');
  return manifest;
}

async function existsFile(path) {
  try {
    const info = await lstat(path);
    return info.isFile();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function citationsAgainstMaterials(voucher, savedSha, materialsRoot) {
  const root = resolve(materialsRoot);
  let mode;
  let checkerRoot;
  let manifest;
  let checkedFiles = [];
  if (await existsFile(join(root, 'bundle-manifest.json'))) {
    const bundleManifest = await readBundleManifest(root);
    check(bundleManifest.voucherSha256 === savedSha, '材料包对应的凭证摘要不一致');
    const pinned = new Map(voucher.materials.map((material) =>
      [`${material.role}:${material.file}`, material]));
    for (const file of bundleManifest.files) {
      record(file, ['role', 'file', 'sha256'], '材料包文件');
      const pinnedMaterial = pinned.get(`${file.role}:${file.file}`);
      check(pinnedMaterial && pinnedMaterial.sha256 === file.sha256,
        `材料包文件 ${file.file} 与凭证冻结清单不符`);
      const bytes = await readLocal(join(root, 'materials', file.file), MAX_FILE_BYTES);
      check(sha256(bytes) === file.sha256, `材料包原件 ${file.file} 摘要不符`);
      checkedFiles.push({ role: file.role, file: file.file });
    }
    mode = 'order-bundle';
    checkerRoot = join(root, 'materials');
    manifest = {
      boot: voucher.boot,
      ports: voucher.report.ports.map((port) => ({ index: port.index })),
      snapshots: bundleManifest.files.filter((file) => file.role === 'ring')
        .map(({ file, sha256 }) => ({ file, sha256 })),
      gateway: bundleManifest.files.find((file) => file.role === 'gateway'),
    };
    check(Boolean(manifest.gateway), '材料包缺少发布回执原件');
  } else {
    const manifestInfo = await loadManifest(root);
    check(manifestInfo.manifestHash === voucher.manifestSha256,
      '材料目录的采集声明与凭证冻结的当时材料不匹配');
    mode = 'original-package';
    checkerRoot = manifestInfo.root;
    manifest = manifestInfo.manifest;
    checkedFiles = voucher.materials.map(({ role, file }) => ({ role, file }));
  }
  const checker = new CitationMaterials(checkerRoot, manifest, voucher.report);
  const port = voucher.report.ports.find((candidate) => candidate.id === voucher.port.id);
  let frameChecks = 0;
  let receiptChecks = 0;
  for (const row of port.timeline) {
    if (row.site.evidence) {
      await checker.frame(row.site.evidence, port.index);
      frameChecks += 1;
    }
    if (row.site.sinceEvidence) {
      await checker.frame(row.site.sinceEvidence, port.index);
      frameChecks += 1;
    }
    if (row.platform.receipt) {
      await checker.receipt(row.platform.receipt, port.index);
      receiptChecks += 1;
    }
  }
  return { mode, frameChecks, receiptChecks, files: checkedFiles };
}

export async function verifyDispatchVoucher(voucherPath, materialsRoot) {
  const saved = await readVoucherFile(resolve(voucherPath));
  const voucher = saved.voucher;
  const { windows } = selectDispatch(voucher.report, voucher.port.id);
  check(JSON.stringify(windows) === JSON.stringify(voucher.decision.windows),
    '凭证记录的派工时段与冻结报告不一致');
  let citations = null;
  let basis = 'frozen-report';
  if (materialsRoot !== undefined) {
    citations = await citationsAgainstMaterials(voucher, saved.sha256, materialsRoot);
    basis = citations.mode;
  }
  return {
    verified: true,
    basis,
    voucher: {
      id: voucher.id,
      sha256: saved.sha256,
      station: voucher.station,
      port: voucher.port,
      decision: voucher.decision.category,
      windows: voucher.decision.windows.map((window) => ({
        from: window.from,
        to: window.to,
        classification: window.classification,
        reason: window.reason,
        receipt: window.receipt?.id ?? null,
      })),
    },
    reportSha256: voucher.reportSha256,
    manifestSha256: voucher.manifestSha256,
    citations,
  };
}
