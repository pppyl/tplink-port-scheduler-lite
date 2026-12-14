import { kbpsToMbps, mbpsToKbps } from '../../public/rateLimits.js';
import { checkPortCapacity, normalizeRateRequest, ratesForPort } from '../../public/policyRates.js';
import { formatPortArrToStr } from '../../public/ports.js';

// Keep compatibility with callers of the original single-rate driver API.
export function normalizeDriverRates({ portIds, ingressConfig, egressConfig, portRates }) {
  return normalizeRateRequest({ ports: portIds, ingress: ingressConfig, egress: egressConfig, portRates });
}

// Resolve "keep" against each port's own snapshot and validate the entire
// selection before either transport sends the first batch.
export function buildRatePlan(request, currentPorts) {
  const byId = new Map(currentPorts.map((port) => [String(port.id), port]));
  return request.ports.map((portId) => {
    const current = byId.get(portId);
    if (!current) throw new Error(`设备上不存在端口 ${portId}`);
    const pair = ratesForPort(request, portId);
    checkPortCapacity(portId, pair, current.maxMbps || 1000);
    const target = (direction) => {
      const rate = pair[direction];
      if (rate.mode !== 'keep') return mbpsToKbps(rate.mbps);
      const value = current[direction + 'Kbps'] ?? mbpsToKbps(current[direction + 'Mbps']);
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(`无法读取端口 ${portId} 的原有限速`);
      return value;
    };
    const targetIngressKbps = target('ingress');
    const targetEgressKbps = target('egress');
    return {
      current,
      change: {
        portId,
        previousIngressMbps: current.ingressMbps,
        previousEgressMbps: current.egressMbps,
        targetIngressMbps: kbpsToMbps(targetIngressKbps),
        targetEgressMbps: kbpsToMbps(targetEgressKbps),
        targetIngressKbps,
        targetEgressKbps,
      },
    };
  });
}

// A switch cannot roll back earlier writes if a later batch fails. Distinguish
// submitted commands from verified results and stop at the first error.
export async function submitPortGroups(groups, submit) {
  const batches = [...groups.values()];
  const responses = [];
  for (const [index, batch] of batches.entries()) {
    try {
      responses.push(await submit(batch));
    } catch (cause) {
      const ports = (items) => formatPortArrToStr(items.flatMap((item) => item.portIds), '、');
      const details = [`第 ${index + 1}/${batches.length} 批端口 ${ports([batch])} 下发失败，${cause.message}`];
      if (index) details.push(`本次已提交端口 ${ports(batches.slice(0, index))}，请核对实际状态`);
      if (index + 1 < batches.length) details.push(`本次尚未提交端口 ${ports(batches.slice(index + 1))}`);
      throw new Error(details.join('。'), { cause });
    }
  }
  return responses;
}
