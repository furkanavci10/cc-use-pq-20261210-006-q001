import { id, MAX_TICK, record, uint } from '../recorder/contract.js';
import { classifications, compare, connectorTotals, durations, handsetImpact, mismatchEpisodes } from './reconcile.js';

const SHA = /^[a-f0-9]{64}$/;
const REASONS = new Set([
  'port-absent', 'controller-fault', 'hardware-disabled', 'inconsistent-energy',
  'physical-use', 'self-test-pending', 'capacity-below-contract', 'confirmed-idle',
  'idle-not-yet-confirmed', 'before-first-observation', 'observation-expired', 'controller-gap',
]);

function assert(value, description) {
  if (!value) {
    throw new Error(`复盘报告校验失败：${description}`);
  }
}

function equal(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function hash(value) {
  return typeof value === 'string' && SHA.test(value);
}

function validateOrigin(origin, cursor) {
  if (origin === null) {
    return;
  }
  if (Object.hasOwn(origin, 'firstMissing')) {
    assert(Number.isSafeInteger(origin.firstMissing) && Number.isSafeInteger(origin.lastMissing),
      '缺采证据');
    uint(origin.firstMissing, 1, cursor, '缺采起始序号');
    uint(origin.lastMissing, origin.firstMissing, cursor, '缺采终止序号');
    if (Object.hasOwn(origin, 'attribution')) {
      const attribution = origin.attribution;
      assert(attribution && typeof attribution === 'object' && !Array.isArray(attribution),
        '半写槽归属证据');
      record(attribution, ['sequence', 'port', 'tick', 'file', 'line'], '独立观测归属');
      uint(attribution.sequence, 1, cursor, '归属槽序号');
      uint(attribution.port, 1, 32, '归属枪口编号');
      uint(attribution.tick, 0, MAX_TICK, '归属观测时刻');
      assert(typeof attribution.file === 'string' && attribution.file.length <= 80
        && Number.isSafeInteger(attribution.line) && attribution.line >= 1, '归属来件引用');
    }
  } else {
    record(origin, ['sequence', 'file', 'offset', 'tick'], '控制器帧证据');
    uint(origin.sequence, 1, cursor, '帧序号');
    uint(origin.offset, 40, 2 * 1024 * 1024, '采集帧文件位置');
    uint(origin.tick, 0, MAX_TICK, '采集帧时钟');
    assert(typeof origin.file === 'string' && origin.file.length <= 80, '采集来件名称');
  }
}

function validateSite(site, coverage, from) {
  assert(site && ['available', 'occupied', 'blocked', 'unknown'].includes(site.state)
    && REASONS.has(site.reason), '枪口物理状态');
  validateOrigin(site.evidence, coverage.cursor);
  if (site.evidence?.file) {
    assert(site.evidence.tick <= from
      && coverage.snapshots.some(({ file }) => file === site.evidence.file), '状态生效前存在采集证据');
  }
  if (site.state === 'available') {
    assert(site.reason === 'confirmed-idle' && site.evidence && site.sinceEvidence, '空闲确认依据');
    validateOrigin(site.sinceEvidence, coverage.cursor);
    assert(site.sinceEvidence.tick <= site.evidence.tick, '空闲时段起点');
  }
}

function validateReceipt(platform, row, policy) {
  const { status, receipt } = platform;
  if (status === 'unknown') {
    assert(receipt === null, '无公开状态时有有效回执');
    return;
  }
  assert(['free', 'busy', 'offline'].includes(status) && receipt, '公开状态未知');
  id(receipt.id, '实际回执');
  uint(receipt.version, 1, MAX_TICK, '生效版本');
  uint(receipt.issued, 0, receipt.applied, '发布请求时刻');
  uint(receipt.applied, receipt.issued, row.from, '回执生效时刻');
  assert(receipt.expires === receipt.issued + policy.publicLifetime && receipt.expires >= row.to,
    '已过期的回执不能覆盖较晚区间');
  uint(receipt.sourceSequence, 1, 0x7ffffffe, '发布依据序号');
}

function validatePort(port, report) {
  record(port, ['index', 'id', 'connector', 'minimumAmps', 'durations', 'episodes', 'timeline'], '报告枪口');
  id(port.id, '报告枪口');
  uint(port.index, 1, 32, '枪口编号');
  uint(port.minimumAmps, 1, 1000, '最低服务电流');
  assert(['ac', 'dc'].includes(port.connector) && Array.isArray(port.timeline), '枪类或时间明细');
  let cursor = report.period.from;
  for (const row of port.timeline) {
    record(row, ['from', 'to', 'classification', 'effect', 'site', 'platform'], '复盘区间');
    assert(row.from === cursor && classifications.includes(row.classification), '区间连续性或结果类别');
    cursor = uint(row.to, cursor + 1, report.period.to, '区间结束');
    validateSite(row.site, report.coverage, row.from);
    validateReceipt(row.platform, row, report.policy);
    const classification = compare(row.site.state, row.platform.status);
    assert(row.classification === classification && row.effect === handsetImpact(classification),
      '现场、平台和影响分类互相矛盾');
  }
  assert(cursor === report.period.to, '报告中存在复盘空洞');
  assert(equal(port.durations, durations(port.timeline))
    && equal(port.episodes, mismatchEpisodes(port.timeline)), '汇总数值与明细不一致');
}

function validateCoverage(coverage, end) {
  record(coverage, ['cursor', 'captureTick', 'committed', 'duplicates', 'missing', 'gaps',
    'snapshots', 'unusableCopies'], '报告中的控制器覆盖');
  uint(coverage.cursor, 0, 0x7ffffffe, '覆盖游标');
  uint(coverage.captureTick, end, MAX_TICK, '截止快照时间');
  uint(coverage.committed, 0, coverage.cursor, '已提交帧数');
  uint(coverage.duplicates, 0, 32 * 4096, '重复帧数');
  assert(coverage.missing === coverage.cursor - coverage.committed
    && Array.isArray(coverage.gaps) && Array.isArray(coverage.unusableCopies)
    && Array.isArray(coverage.snapshots) && coverage.snapshots.length > 0
    && coverage.snapshots.length <= 32, '控制器覆盖不一致');
  let lastGap = 0;
  let lastUpper = 0;
  let missing = 0;
  for (const gap of coverage.gaps) {
    assert(gap && typeof gap === 'object' && !Array.isArray(gap)
      && ['first', 'last', 'from', 'until', 'previous'].every((key) => Object.hasOwn(gap, key)),
      '覆盖缺口字段');
    uint(gap.first, lastGap ? lastGap + 2 : 1, coverage.cursor, '缺采起序');
    uint(gap.last, gap.first, coverage.cursor, '缺采终序');
    uint(gap.from, lastUpper, coverage.captureTick, '缺采时间下界');
    assert(gap.previous === (gap.first > 1 ? gap.first - 1 : null), '缺采参考序号');
    if (gap.until === null) {
      assert(gap.last === coverage.cursor, '仅尾部缺采可缺少时间上界');
    } else {
      uint(gap.until, gap.from, coverage.captureTick, '缺采时间上界');
      assert(gap.last < coverage.cursor, '缺采后应有可见帧');
    }
    if (Object.hasOwn(gap, 'scope')) {
      assert(gap.scope === 'ports' && Array.isArray(gap.ports) && gap.ports.length > 0
        && Array.isArray(gap.witnesses)
        && gap.witnesses.length === gap.last - gap.first + 1, '缺口作用域与归属观测');
      for (const witness of gap.witnesses) {
        record(witness, ['sequence', 'port', 'tick', 'file', 'line'], '缺口归属观测');
        uint(witness.sequence, gap.first, gap.last, '归属槽序号');
        uint(witness.port, 1, 32, '归属枪口编号');
        uint(witness.tick, gap.from, gap.until ?? coverage.captureTick, '归属观测时刻');
        assert(typeof witness.file === 'string' && witness.file.length <= 80
          && Number.isSafeInteger(witness.line) && witness.line >= 1, '归属观测来件');
      }
      const scopePort = gap.ports[0];
      assert(gap.ports.every((port) => port === scopePort)
        && gap.witnesses.every((witness) => witness.port === scopePort), '缺口作用域枪口不一致');
    }
    lastUpper = gap.until ?? gap.from;
    lastGap = gap.last;
    missing += gap.last - gap.first + 1;
  }
  assert(missing === coverage.missing, '缺采数与覆盖区间不一致');
  const files = new Set();
  let clock = 0;
  let sequence = 0;
  for (const snap of coverage.snapshots) {
    record(snap, ['file', 'cursor', 'captureTick', 'sha256'], '环快照标识');
    assert(hash(snap.sha256) && typeof snap.file === 'string' && !files.has(snap.file), '快照身份重复');
    files.add(snap.file);
    clock = uint(snap.captureTick, clock, coverage.captureTick, '快照时刻');
    sequence = uint(snap.cursor, sequence, coverage.cursor, '快照游标');
  }
  assert(clock === coverage.captureTick && sequence === coverage.cursor, '末次快照与覆盖不一致');
  for (const copy of coverage.unusableCopies) {
    record(copy, ['sequence', 'position', 'reason', 'file'], '不可采信的环槽副本');
    uint(copy.sequence, 1, coverage.cursor, '环槽序号');
    uint(copy.position, 40, 40 * 4096, '副本位置');
    assert(files.has(copy.file) && ['torn-slot', 'wrong-generation', 'slot-checksum', 'slot-domain']
      .includes(copy.reason), '环槽诊断与快照不符');
  }
}

function validateObservations(observations, cursor) {
  record(observations, ['file', 'sha256', 'records', 'retries', 'attributions',
    'corroborations', 'conflicts'], '独立观测汇总');
  assert(observations.file === null || (typeof observations.file === 'string'
    && observations.file.length <= 80), '独立观测来件名');
  assert(observations.sha256 === null || hash(observations.sha256), '独立观测摘要');
  uint(observations.records, 0, 8192, '独立观测条数');
  uint(observations.retries, 0, 8192, '独立观测重复条数');
  for (const witness of observations.attributions) {
    record(witness, ['sequence', 'port', 'tick', 'file', 'line'], '生效归属');
    uint(witness.sequence, 1, cursor, '归属槽序号');
    uint(witness.port, 1, 32, '归属枪口编号');
    uint(witness.tick, 0, MAX_TICK, '归属观测时刻');
    assert(typeof witness.file === 'string' && witness.file.length <= 80
      && Number.isSafeInteger(witness.line) && witness.line >= 1, '归属观测引用');
  }
  for (const conflict of observations.conflicts) {
    record(conflict, ['sequence', 'reason', 'candidates'], '归属冲突');
    uint(conflict.sequence, 1, cursor, '冲突槽序号');
    assert(conflict.reason === 'attribution-conflict' && Array.isArray(conflict.candidates)
      && conflict.candidates.length > 1, '归属冲突候选');
  }
}

function validateGateway(gateway) {
  record(gateway, ['file', 'sha256', 'requests', 'received', 'retries', 'rejected', 'ignored', 'pending'],
    '报告中的发布渠道');
  assert(typeof gateway.file === 'string' && gateway.file.length <= 80, '发布回执文件名');
  uint(gateway.requests, 0, 8192, '发布请求数');
  uint(gateway.received, 0, gateway.requests, '回执数');
  uint(gateway.retries, 0, 8192 - gateway.received - gateway.requests, '重试数');
  uint(gateway.rejected, 0, gateway.received, '拒绝回执数');
  uint(gateway.ignored, 0, gateway.received - gateway.rejected, '忽略回执数');
  assert(hash(gateway.sha256) && gateway.requests === gateway.received + gateway.pending,
    '发布回执数量不一致');
}

export function validateReport(report) {
  record(report, ['schema', 'station', 'boot', 'period', 'policy', 'manifestSha256', 'coverage',
    'observations', 'gateway', 'connectorSummary', 'ports'], '复盘内容');
  assert(report.schema === 1 && hash(report.manifestSha256), '报告版本或来件摘要');
  id(report.station, '场站');
  uint(report.boot, 1, MAX_TICK, '报告启动代际');
  const { from, to } = report.period;
  uint(from, 0, MAX_TICK - 1, '报告起点');
  uint(to, from + 1, MAX_TICK, '报告终点');
  const { coverage, observations, gateway, ports } = report;
  validateCoverage(coverage, to);
  validateObservations(observations, coverage.cursor);
  validateGateway(gateway);
  assert(Array.isArray(ports) && ports.length > 0 && ports.length <= 32, '报告枪口数量');
  let index = 0;
  const identities = new Set();
  for (const port of ports) {
    validatePort(port, report);
    assert(port.index > index && !identities.has(port.id), '报告枪口身份重复');
    index = port.index;
    identities.add(port.id);
  }
  assert(equal(report.connectorSummary, connectorTotals(ports)), '接口类型归类汇总不一致');
}
