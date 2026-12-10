import { loadManifest } from '../recorder/contract.js';
import { explain } from './inspection.js';
import { CitationMaterials } from './citations.js';

export async function tracePoint(report, directory, portId, tick) {
  const point = explain(report, portId, tick);
  const { root, manifest, manifestHash } = await loadManifest(directory);
  if (manifestHash !== report.manifestSha256) {
    throw new Error('报告与选择的采集声明不匹配');
  }
  const port = manifest.ports.find(({ id }) => id === portId);
  if (!port) {
    throw new Error('报告中的枪口未在采集声明中登记');
  }
  const sources = new CitationMaterials(root, manifest, report);
  const [frame, prior, publication] = await Promise.all([
    sources.frame(point.site.evidence, port.index),
    sources.frame(point.site.sinceEvidence, port.index),
    sources.receipt(point.platform.receipt, port.index),
  ]);
  if (publication && publication.offer.message.status !== point.platform.status) {
    throw new Error('报告的公开状态与发布请求不符');
  }
  return {
    ...point,
    sources: {
      frame,
      idleSince: prior,
      publication,
    },
  };
}
