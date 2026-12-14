import { bitmaskToPortList, formatPortArrToStr, normalizeVlanEntry, applyVlanSnapshot } from '../vlanUtils.js';
import { normalizePortIds } from '../policy.js';
import { normalizeRateConfig } from '../../public/rateLimits.js';
import { readSlpTable, mbpsToHexKbps } from './slpTables.js';

function targetRate(port, config, direction, previous) {
  const { mode, mbps } = normalizeRateConfig(config);
  if (mode === 'keep') return previous;
  if (mbps > port.maxMbps) {
    throw new Error(`端口 ${port.id} ${direction}限速 ${mbps} Mbps 超过端口最大速率 ${port.maxMbps} Mbps`);
  }
  return mbps;
}

function portParameters(current, ingress, egress) {
  const para = {
    enable: current.enable,
    sp_dp: current.spDp,
    ingress_bandwidth: mbpsToHexKbps(ingress),
    egress_bandwidth: mbpsToHexKbps(egress),
  };
  if (current.poeState && current.poeState !== 'nonsupport') {
    para.poe_state = current.poeState;
    para.poe_limit = Math.round((current.poeLimit || 0) * 10);
  }
  return para;
}

// Cloud passthrough and local SLP have different transports but identical switch commands.
export class SlpOperations {
  constructor(protocol, send, readPorts) {
    this.protocol = protocol;
    this.send = send;
    this.readPorts = readPorts;
  }

  async setPortRateLimits({ portIds, ingressConfig, egressConfig }) {
    const normalizedIds = normalizePortIds(portIds);

    const currentPorts = await this.readPorts();
    const portMap = new Map(currentPorts.map((p) => [p.id, p]));
    const changes = [];
    const groups = new Map();

    for (const portId of normalizedIds) {
      const current = portMap.get(portId);
      if (!current) throw new Error(`设备上不存在端口 ${portId}`);

      const nextIngress = targetRate(current, ingressConfig, '入口', current.ingressMbps);
      const nextEgress = targetRate(current, egressConfig, '出口', current.egressMbps);
      const para = portParameters(current, nextIngress, nextEgress);

      const key = JSON.stringify(para);
      if (!groups.has(key)) groups.set(key, { para, portIds: [] });
      groups.get(key).portIds.push(portId);

      changes.push({
        portId,
        previousIngressMbps: current.ingressMbps,
        previousEgressMbps: current.egressMbps,
        targetIngressMbps: nextIngress,
        targetEgressMbps: nextEgress,
        ingressHex: para.ingress_bandwidth,
        egressHex: para.egress_bandwidth,
      });
    }

    const responses = await this.writePortGroups(groups);
    return { appliedCount: changes.length, changes, responses };
  }

  async writePortGroups(groups) {
    const responses = [];
    for (const { para, portIds } of groups.values()) {
      const ports = formatPortArrToStr(portIds);
      const response = await this.send({
        method: 'set', port: { table: 'pl', filter: [{ id: ports }], para },
      });
      responses.push({ ports, para, response });
    }
    return responses;
  }

  // ---------- 802.1Q VLAN & PVID Support (SLP) ----------

  async getVlanConfig() {
    const [ports, modeRes] = await Promise.all([
      this.readPorts(),
      this.send({ method: 'get', vlan: { name: 'vlan_mode' } }),
    ]);

    const mode = modeRes?.vlan?.vlan_mode?.mode || 'port_vlan';
    const enabled = mode === '802.1q_vlan';
    const portCount = ports.length || 24;
    const pvids = {};
    for (const p of ports) {
      pvids[String(p.portNumber)] = Number(p.pvid || 1) || 1;
    }

    const vlans = [];
    if (enabled) {
      const entries = await readSlpTable(this.send, 'vlan', 'q', 100);

      const seen = new Set();
      for (const raw of entries) {
        if (typeof raw !== 'string' || !raw.includes(';')) continue;
        const [vname, vidStr, untagMask, tagMask] = raw.split(';');
        const vid = Number(vidStr);
        if (!Number.isInteger(vid) || seen.has(vid)) continue;
        seen.add(vid);
        const untaggedPorts = bitmaskToPortList(untagMask, portCount);
        const taggedPorts = bitmaskToPortList(tagMask, portCount);
        const memberPorts = [...new Set([...untaggedPorts, ...taggedPorts])].sort((a, b) => a - b);
        vlans.push({
          vid,
          name: vname || (vid === 1 ? 'Default' : ''),
          untaggedPorts,
          taggedPorts,
          memberPorts,
          untaggedStr: formatPortArrToStr(untaggedPorts),
          taggedStr: formatPortArrToStr(taggedPorts),
          memberStr: formatPortArrToStr(memberPorts),
        });
      }
      vlans.sort((a, b) => a.vid - b.vid);
    }

    return {
      protocol: this.protocol,
      mode,
      enabled,
      portCount,
      maxVlans: 32,
      vlans,
      pvids,
    };
  }

  async setVlanEnabled(enabled) {
    const mode = enabled ? '802.1q_vlan' : 'port_vlan';
    await this.send({ method: 'set', vlan: { vlan_mode: { mode } } });
    return this.getVlanConfig();
  }

  async upsertVlan({
    vid,
    name = '',
    untaggedPorts = [],
    taggedPorts = [],
    setPvidForUntagged = false,
    removeFromVlan1 = false,
  }) {
    const current = await this.getVlanConfig();
    if (!current.enabled) {
      throw new Error('请先启用 802.1Q VLAN 后再配置 VLAN 条目');
    }
    const entry = normalizeVlanEntry({ vid, name, untaggedPorts, taggedPorts }, current.portCount);
    if (entry.vid !== 1 && entry.memberPorts.length === 0) {
      throw new Error('请至少选择一个 Untagged 或 Tagged 端口');
    }

    const exists = current.vlans.some((v) => v.vid === entry.vid);
    const body = {
      na: entry.name,
      vid: String(entry.vid),
      up: formatPortArrToStr(entry.untaggedPorts),
      tp: formatPortArrToStr(entry.taggedPorts),
    };

    if (exists) {
      await this.send({ method: 'set', vlan: { [`q_${entry.vid}`]: body } });
    } else {
      await this.send({ method: 'add', vlan: { table: 'q', para: body } });
    }

    const pvidMap = {};
    if (entry.vid !== 1 && entry.untaggedPorts.length > 0) {
      for (const p of entry.untaggedPorts) {
        const curPvid = Number(current.pvids?.[String(p)] ?? 1);
        if (setPvidForUntagged || (removeFromVlan1 && curPvid === 1)) {
          pvidMap[String(p)] = entry.vid;
        }
      }
    } else if (setPvidForUntagged && entry.untaggedPorts.length > 0) {
      for (const p of entry.untaggedPorts) pvidMap[String(p)] = entry.vid;
    }

    if (Object.keys(pvidMap).length > 0) {
      await this.setPortPvids(pvidMap);
    }

    if (removeFromVlan1 && entry.vid !== 1 && entry.untaggedPorts.length > 0) {
      const vlan1 = current.vlans.find((v) => v.vid === 1);
      if (vlan1) {
        const removeSet = new Set(entry.untaggedPorts);
        const nextV1Untag = (vlan1.untaggedPorts || []).filter((p) => !removeSet.has(p));
        const nextV1Tag = (vlan1.taggedPorts || []).filter((p) => !removeSet.has(p));
        const changed =
          nextV1Untag.length !== (vlan1.untaggedPorts || []).length ||
          nextV1Tag.length !== (vlan1.taggedPorts || []).length;
        if (changed) {
          await this.send({
            method: 'set',
            vlan: {
              q_1: {
                na: vlan1.name || 'Default',
                vid: '1',
                up: formatPortArrToStr(nextV1Untag),
                tp: formatPortArrToStr(nextV1Tag),
              },
            },
          });
        }
      }
    }

    return this.getVlanConfig();
  }

  async deleteVlans(vids) {
    const filter = [
      ...new Set(
        (vids || [])
          .map((v) => Number(v))
          .filter((v) => Number.isInteger(v) && v >= 2 && v <= 4094)
      ),
    ].map((v) => ({ vid: String(v) }));
    if (filter.length === 0) {
      throw new Error('请选择要删除的 VLAN（默认 VLAN 1 不能删除）');
    }
    await this.send({ method: 'delete', vlan: { table: 'q', filter } });
    return this.getVlanConfig();
  }

  async setPortPvids(pvidMap) {
    const currentPorts = await this.readPorts();
    const portMap = new Map(currentPorts.map((p) => [p.id, p]));
    const groups = new Map();

    for (const [portKey, vidVal] of Object.entries(pvidMap || {})) {
      const portId = String(portKey).trim();
      const current = portMap.get(portId);
      if (!current) throw new Error(`设备上不存在端口 ${portId}`);
      const vid = Number(vidVal);
      if (!Number.isInteger(vid) || vid < 1 || vid > 4094) {
        throw new Error(`端口 ${portId} 的 PVID 无效: ${vidVal}`);
      }
      const para = { ...portParameters(current, current.ingressMbps, current.egressMbps), pvid: String(vid) };
      const key = JSON.stringify(para);
      if (!groups.has(key)) groups.set(key, { para, portIds: [] });
      groups.get(key).portIds.push(portId);
    }

    if (!groups.size) throw new Error('未指定需要修改的端口 PVID');
    await this.writePortGroups(groups);
    return this.getVlanConfig();
  }

  applyVlanSnapshot(snapshot, options) {
    return applyVlanSnapshot(this, snapshot, options);
  }
}
