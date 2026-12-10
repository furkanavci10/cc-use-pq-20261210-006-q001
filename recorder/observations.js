import { MAX_GATEWAY, MAX_PORTS, MAX_TICK, json, readDeclared, uint, utf8 } from './contract.js';

// 独立观测是取证设备在环槽提交之外保留的第二渠道记录。
// 它只能为“无可信已提交副本”的槽序证明枪口归属；半写槽自身的字段永远不是独立观测。
const MAX_LINES = 8192;
const KINDS = new Set([
  'independent-observation',
  'observation',
  'attribution',
  'gun-observation',
  'witness',
]);

const SEQUENCE_KEYS = ['sequence', 'seq', 'slotSequence'];
const PORT_KEYS = ['port', 'portIndex', 'hardwarePort', 'gun'];
const TICK_KEYS = ['tick', 'observedTick', 'at'];

function pick(row, keys) {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) {
      return row[key];
    }
  }
  return undefined;
}

function normalizeLine(line, number, portIndices, cursor, file) {
  const row = json(line, `独立观测第 ${number} 行`);
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error(`独立观测第 ${number} 行必须是对象`);
  }
  const kind = row.kind ?? 'independent-observation';
  if (!KINDS.has(kind)) {
    throw new Error(`独立观测第 ${number} 行类别不支持`);
  }
  const sequence = pick(row, SEQUENCE_KEYS);
  const port = pick(row, PORT_KEYS);
  const tick = pick(row, TICK_KEYS);
  uint(sequence, 1, cursor, `独立观测第 ${number} 行槽序号`);
  uint(port, 1, MAX_PORTS, `独立观测第 ${number} 行枪口编号`);
  uint(tick, 0, MAX_TICK, `独立观测第 ${number} 行观测时刻`);
  if (!portIndices.has(port)) {
    throw new Error(`独立观测第 ${number} 行引用了未登记枪口 ${port}`);
  }
  return { sequence, port, tick, file, line: number };
}

function ref(record) {
  return {
    sequence: record.sequence,
    port: record.port,
    tick: record.tick,
    file: record.file,
    line: record.line,
  };
}

// 读取并仲裁独立观测。
// committed: Map<sequence, event> 已通过 CRC/代际/域校验的已提交环槽。
// 返回的 attributions 只包含“无冲突、可用于缩小缺口范围”的归属；
// 同一槽序存在两个合理但不一致的归属时进入 conflicts，绝不由行序/到件顺序择一。
export async function readObservations(root, manifest, cursor, portIndices, committed) {
  const key = ['observations', 'witnesses', 'independent'].find((name) => manifest[name] !== undefined);
  if (!key) {
    return {
      present: false, file: null, sha256: null, rawLines: 0, retries: 0,
      records: [], attributions: new Map(), corroborations: [], conflicts: [],
    };
  }
  const descriptor = manifest[key];
  const bytes = await readDeclared(root, descriptor, MAX_GATEWAY);
  const text = utf8(bytes, '独立观测');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length > MAX_LINES) {
    throw new Error('独立观测记录数量超过单次复盘上限');
  }
  const unique = new Map();
  let retries = 0;
  for (const [index, line] of lines.entries()) {
    const record = normalizeLine(line, index + 1, portIndices, cursor, descriptor.file);
    const identity = `${record.sequence}:${record.port}:${record.tick}`;
    if (unique.has(identity)) {
      retries += 1;
      continue;
    }
    unique.set(identity, record);
  }
  const bySequence = new Map();
  for (const record of unique.values()) {
    const list = bySequence.get(record.sequence) ?? [];
    list.push(record);
    bySequence.set(record.sequence, list);
  }
  const attributions = new Map();
  const corroborations = [];
  const conflicts = [];
  for (const [sequence, list] of [...bySequence].sort((a, b) => a[0] - b[0])) {
    const distinct = new Map();
    for (const record of list) {
      const signature = `${record.port}@${record.tick}`;
      if (!distinct.has(signature)) distinct.set(signature, record);
    }
    if (distinct.size > 1) {
      conflicts.push({
        sequence,
        reason: 'attribution-conflict',
        candidates: [...distinct.values()].map(ref),
      });
      continue;
    }
    const witness = [...distinct.values()][0];
    const committedEvent = committed.get(sequence);
    if (committedEvent) {
      if (committedEvent.port !== witness.port) {
        throw new Error(`独立观测对序号 ${sequence} 的枪口归属与已提交环槽互相冲突`);
      }
      corroborations.push(ref(witness));
    } else {
      attributions.set(sequence, ref(witness));
    }
  }
  return {
    present: true,
    file: descriptor.file,
    sha256: descriptor.sha256,
    rawLines: lines.length,
    retries,
    records: [...unique.values()].map(ref).sort((a, b) => a.sequence - b.sequence || a.line - b.line),
    attributions,
    corroborations: corroborations.sort((a, b) => a.sequence - b.sequence),
    conflicts,
  };
}

export function observationsSummary(observations) {
  return {
    file: observations.file,
    sha256: observations.sha256,
    records: observations.records.length,
    retries: observations.retries,
    attributions: [...observations.attributions.values()].sort((a, b) => a.sequence - b.sequence),
    corroborations: observations.corroborations,
    conflicts: observations.conflicts,
  };
}
