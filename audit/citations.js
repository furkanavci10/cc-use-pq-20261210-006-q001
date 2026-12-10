import { MAX_FILE, MAX_GATEWAY, readDeclared, utf8 } from '../recorder/contract.js';
import { readSnapshot } from '../recorder/ring.js';
import { captureReceipt } from '../gateway/receipts.js';

export function physicalRow(record, reference, index) {
  if (!record || record.shaPosition !== reference.offset || record.tick !== reference.tick
      || record.port !== index) {
    throw new Error('报告中的控制器帧与声明来件的实际槽不符');
  }
  return {
    sequence: record.sequence,
    tick: record.tick,
    port: record.port,
    slotOffset: record.shaPosition,
    flags: record.bits,
    fault: record.fault,
    availableAmps: record.availableAmps,
    session: record.session,
    meterWatts: record.meterWatts,
  };
}

// 按报告中的证据引用，回到持有的原始快照与发布回执逐字节核验。
// root 可以是采集包目录，也可以是派工材料包的 materials 目录（manifest 描述相应来件）。
export class CitationMaterials {
  constructor(root, manifest, expected) {
    this.root = root;
    this.manifest = manifest;
    this.expected = expected;
    this.native = new Map();
    this.gatewayBytes = null;
    this.allowed = new Set(manifest.ports.map(({ index }) => index));
  }

  async frame(reference, index) {
    if (!reference) return null;
    if (reference.firstMissing !== undefined) {
      const matching = this.expected.coverage.gaps.some((gap) =>
        gap.first === reference.firstMissing && gap.last === reference.lastMissing);
      if (!matching) {
        throw new Error('报告中的缺采证据与覆盖声明不符');
      }
      return { missing: { first: reference.firstMissing, last: reference.lastMissing } };
    }
    let snapshot = this.native.get(reference.file);
    if (!snapshot) {
      const descriptor = this.manifest.snapshots.find((row) => row.file === reference.file);
      if (!descriptor) {
        throw new Error('报告中的控制器帧引用未声明快照');
      }
      const bytes = await readDeclared(this.root, descriptor, MAX_FILE);
      snapshot = readSnapshot(bytes, descriptor.file, this.manifest.boot, this.allowed);
      this.native.set(reference.file, snapshot);
    }
    return physicalRow(snapshot.records.get(reference.sequence), reference, index);
  }

  async gatewayText() {
    if (this.gatewayBytes === null) {
      this.gatewayBytes = await readDeclared(this.root, this.manifest.gateway, MAX_GATEWAY);
    }
    return utf8(this.gatewayBytes, '发布回执');
  }

  async receipt(reference, port) {
    if (!reference) return null;
    const text = await this.gatewayText();
    const records = captureReceipt(text, this.allowed, reference.id);
    const { offer, ack } = records;
    if (!offer || !ack || ack.message.outcome !== 'applied' || offer.message.port !== port
        || offer.message.tick !== reference.issued || ack.message.tick !== reference.applied
        || offer.message.version !== reference.version
        || offer.message.sourceSequence !== reference.sourceSequence) {
      throw new Error('报告中的回执引用与原始发布记录不符');
    }
    return records;
  }
}
