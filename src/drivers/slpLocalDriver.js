/**
 * TP-LINK Newer Local SLP JSON-RPC Switch Driver
 * Supports newer TP-LINK switches whose local web admin uses /stok=<token>/ds JSON API
 * (e.g. TL-SH1xxx / TL-ST1xxx / TL-SE2xxx / newer TL-SG2xxx local SLP web).
 * Includes full port rate-limit and 802.1Q VLAN / PVID management.
 */
import {
  bitmaskToPortList,
  formatPortArrToStr,
  normalizeVlanEntry,
  buildSafeVlanCopyPlan,
} from '../vlanUtils.js';

const SLP_SHORT_KEY = 'RDpbLfCPsJZ7fiv';
const SLP_DICT =
  'yLwVl0zKqws7LgKPRQ84Mdt708T1qQ3Ha7xv3H7NyU84p21BriUWBU43odz3iP4rBL3cD02KZciXTysVXiV8ngg6vL48rPJyAUw0HurW20xqxv9aYb4M9wK1Ae0wlro510qXeU07kV57fQMc8L6aLgMLwygtc0F10a0Dg70TOoouyFhdysuRMO51yY5ZlOZZLEal1h0t9YQW0Ko7oBwmCAHoic4HYbUyVeU3sfQ1xtXcPcf1aT303wAQhv66qzW';

const SP_MAX_TO_MBPS = {
  '10M': 10,
  '100M': 100,
  '1000M': 1000,
  '2500M': 2500,
  '5000M': 5000,
  '10G': 10000,
};

function normalizeBaseUrl(host) {
  let h = String(host || '').trim().replace(/\/+$/, '');
  if (!h) throw new Error('交换机地址不能为空');
  if (!/^https?:\/\//i.test(h)) h = `http://${h}`;
  return h;
}

export function slpEncryptPassword(password, shortKey = SLP_SHORT_KEY, dict = SLP_DICT) {
  const pwd = String(password || '');
  const len = Math.max(shortKey.length, pwd.length);
  const dictLen = dict.length;
  let out = '';
  for (let i = 0; i < len; i++) {
    const a = i < shortKey.length ? shortKey.charCodeAt(i) : 187;
    const b = i < pwd.length ? pwd.charCodeAt(i) : 187;
    out += dict.charAt((a ^ b) % dictLen);
  }
  return out;
}

function flattenTable(tableData) {
  if (!tableData) return [];
  const nonEmpty = (v) => v != null && (typeof v !== 'string' || v.trim().length > 0);
  if (Array.isArray(tableData)) {
    return tableData
      .map((item) => {
        if (item && typeof item === 'object') {
          const keys = Object.keys(item);
          return keys.length > 0 ? item[keys[0]] : null;
        }
        return item;
      })
      .filter(nonEmpty);
  }
  if (typeof tableData === 'object') {
    return Object.values(tableData).filter(nonEmpty);
  }
  return [];
}

function decodePortPl(plData) {
  const entries = flattenTable(plData);
  const ports = [];
  entries.forEach((raw, idx) => {
    if (typeof raw !== 'string' || !raw.includes(';')) return;
    const s = raw.split(';');
    let o = Number(s[7] || 0).toString(2);
    while (o.length < 19) o = '0' + o;
    const enable = { '1': 'on', '0': 'off' }[o.slice(0, 1)] || 'on';
    const status = { '10': 'on', '00': 'off', '01': 'off', '11': 'down' }[o.slice(1, 3)] || 'off';
    const poeState = { '11': 'on', '00': 'nonsupport', '10': 'off' }[o.slice(3, 5)] || 'nonsupport';
    const spMax = { '001': '10M', '010': '100M', '011': '1000M', '100': '2500M', '101': '5000M', '110': '10G' }[o.slice(5, 8)] || '1000M';
    const speed = { '000': 'none', '001': '10M', '010': '100M', '011': '1000M', '100': '2500M', '101': '5000M', '110': '10G' }[o.slice(8, 11)] || 'none';
    const duplex = { '1': 'full', '0': 'half' }[o.slice(11, 12)] || 'half';
    const spDp = {
      '0000': 'auto', '0001': '10MH', '0010': '10MF', '0011': '100MH', '0100': '100MF',
      '0101': '1000MH', '0110': '1000MF', '0111': '2500MH', '1000': '2500MF',
      '1001': '5000MH', '1010': '5000MF', '1011': '10GH', '1100': '10GF',
    }[o.slice(12, 16)] || 'auto';

    const ingressKbps = parseInt(s[5] || '0', 16) || 0;
    const egressKbps = parseInt(s[6] || '0', 16) || 0;
    ports.push({
      portIndex: idx,
      id: String(s[0]),
      portNumber: Number(s[0]),
      pvid: s[1] || '1',
      enable,
      status,
      speed,
      duplex,
      spDp,
      spMax,
      maxMbps: SP_MAX_TO_MBPS[spMax] || 1000,
      poeState,
      poeLimit: Number(s[3] || 0) / 10,
      lagId: s[2] || '0',
      ingressKbps,
      egressKbps,
      ingressMbps: Number((ingressKbps / 1000).toFixed(3)),
      egressMbps: Number((egressKbps / 1000).toFixed(3)),
      liveUpBps: null,
      liveDownBps: null,
      comment: '',
    });
  });
  ports.sort((a, b) => a.portNumber - b.portNumber);
  return ports;
}

function mbpsToHexKbps(mbps) {
  if (!mbps || Number(mbps) <= 0) return '0';
  return Math.round(Number(mbps) * 1000).toString(16);
}

export class SlpLocalSwitchClient {
  constructor(switchConfig) {
    this.baseUrl = normalizeBaseUrl(switchConfig.host);
    this.username = String(switchConfig.username || 'admin');
    this.password = String(switchConfig.password || '');
    this.stok = null;
  }

  async postJson(path, body, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'Origin': this.baseUrl,
          'Referer': `${this.baseUrl}/`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`SLP 接口返回非 JSON 内容 (HTTP ${res.status})`);
      }
      return { status: res.status, data };
    } catch (err) {
      if (err.name === 'AbortError') throw new Error(`连接本地交换机 ${this.baseUrl} 超时`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async login() {
    this.stok = null;
    const encrypted = slpEncryptPassword(this.password);
    let { status, data } = await this.postJson('/', {
      method: 'do',
      login: { username: this.username, password: encrypted },
    });

    if (data?.error_code !== 0) {
      const retry = await this.postJson('/', {
        method: 'do',
        login: { password: encrypted },
      });
      status = retry.status;
      data = retry.data;
    }

    if (status !== 200 || data?.error_code !== 0 || !data?.stok) {
      throw new Error(`SLP 本地登录失败 (error_code: ${data?.error_code ?? status})`);
    }
    this.stok = data.stok;
    return true;
  }

  async ds(param) {
    if (!this.stok) await this.login();
    let { status, data } = await this.postJson(`/stok=${encodeURIComponent(this.stok)}/ds`, param);
    if (status === 401 || data?.error_code === -40401) {
      await this.login();
      ({ status, data } = await this.postJson(`/stok=${encodeURIComponent(this.stok)}/ds`, param));
    }
    if (status !== 200 || (typeof data?.error_code === 'number' && data.error_code !== 0)) {
      throw new Error(`SLP 设备返回错误 (error_code: ${data?.error_code ?? status})`);
    }
    return data;
  }

  async getDeviceInfo() {
    const info = await this.ds({ method: 'get', device_info: { name: 'info' } }).catch(() => ({}));
    const d = info?.device_info?.info || {};
    const { ports } = await this.getPorts();
    return {
      protocol: 'slpLocal',
      deviceModel: d.device_model || d.model || 'TP-LINK SLP Switch',
      deviceDescription: d.device_name || d.alias || '',
      mac: d.mac || '',
      ip: this.baseUrl.replace(/^https?:\/\//, '').split(':')[0],
      firmwareVer: d.sw_version || d.firmware_ver || '',
      hardwareVer: d.hw_version || d.hardware_ver || '',
      portCount: ports.length || 24,
    };
  }

  async getPorts() {
    const first = await this.ds({ method: 'get', port: { table: 'pl', para: { start: 0, end: 10 } } });
    const totalCount = Number(first?.port?.count?.pl || 0);
    const all = flattenTable(first?.port?.pl);

    let start = all.length;
    while (start < totalCount) {
      const end = Math.min(start + 10, totalCount);
      const page = await this.ds({ method: 'get', port: { table: 'pl', para: { start, end } } });
      const entries = flattenTable(page?.port?.pl);
      if (entries.length === 0) break;
      all.push(...entries);
      start += Math.max(entries.length, 10);
    }

    const seen = new Set();
    const dedup = [];
    for (const raw of all) {
      if (typeof raw !== 'string') continue;
      const id = raw.split(';')[0];
      if (!seen.has(id)) {
        seen.add(id);
        dedup.push(raw);
      }
    }
    return { ports: decodePortPl(dedup) };
  }

  async setPortRateLimits({ portIds, ingressConfig, egressConfig }) {
    const normalizedIds = [...new Set(portIds.map((p) => String(p).trim()).filter((p) => /^\d+$/.test(p)))];
    if (normalizedIds.length === 0) throw new Error('未指定目标端口');

    const { ports: currentPorts } = await this.getPorts();
    const portMap = new Map(currentPorts.map((p) => [p.id, p]));
    const changes = [];
    const groups = new Map();

    for (const portId of normalizedIds) {
      const current = portMap.get(portId);
      if (!current) throw new Error(`设备上不存在端口 ${portId}`);

      let nextIngress = current.ingressMbps;
      if (ingressConfig?.mode === 'unlimited') nextIngress = 0;
      else if (ingressConfig?.mode === 'limit') {
        const val = Number(ingressConfig.mbps);
        if (!Number.isFinite(val) || val < 0 || val > current.maxMbps) {
          throw new Error(`端口 ${portId} 入口限速值无效 (0-${current.maxMbps} Mb/s)`);
        }
        nextIngress = Number(val.toFixed(3));
      }

      let nextEgress = current.egressMbps;
      if (egressConfig?.mode === 'unlimited') nextEgress = 0;
      else if (egressConfig?.mode === 'limit') {
        const val = Number(egressConfig.mbps);
        if (!Number.isFinite(val) || val < 0 || val > current.maxMbps) {
          throw new Error(`端口 ${portId} 出口限速值无效 (0-${current.maxMbps} Mb/s)`);
        }
        nextEgress = Number(val.toFixed(3));
      }

      const para = {
        enable: current.enable,
        sp_dp: current.spDp,
        ingress_bandwidth: mbpsToHexKbps(nextIngress),
        egress_bandwidth: mbpsToHexKbps(nextEgress),
      };
      if (current.poeState && current.poeState !== 'nonsupport') {
        para.poe_state = current.poeState;
        para.poe_limit = Math.round((current.poeLimit || 0) * 10);
      }

      const key = JSON.stringify(para);
      if (!groups.has(key)) groups.set(key, { para, portIds: [] });
      groups.get(key).portIds.push(portId);

      changes.push({
        portId,
        previousIngressMbps: current.ingressMbps,
        previousEgressMbps: current.egressMbps,
        targetIngressMbps: nextIngress,
        targetEgressMbps: nextEgress,
      });
    }

    for (const { para, portIds: groupIds } of groups.values()) {
      await this.ds({
        method: 'set',
        port: {
          table: 'pl',
          filter: [{ id: formatPortArrToStr(groupIds) }],
          para,
        },
      });
    }

    return { appliedCount: changes.length, changes };
  }

  // ---------- 802.1Q VLAN & PVID Support (SLP) ----------

  async getVlanConfig() {
    const [{ ports }, modeRes] = await Promise.all([
      this.getPorts(),
      this.ds({ method: 'get', vlan: { name: 'vlan_mode' } }),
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
      const qRes = await this.ds({ method: 'get', vlan: { table: 'q', para: { start: 0, end: 100 } } });
      const total = Number(qRes?.vlan?.count?.q || 0);
      const entries = flattenTable(qRes?.vlan?.q);
      let cursor = entries.length;
      while (cursor < total) {
        const page = await this.ds({
          method: 'get',
          vlan: { table: 'q', para: { start: cursor, end: Math.min(cursor + 100, total) } },
        });
        const more = flattenTable(page?.vlan?.q);
        if (more.length === 0) break;
        entries.push(...more);
        cursor += more.length;
      }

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
      protocol: 'slpLocal',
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
    await this.ds({ method: 'set', vlan: { vlan_mode: { mode } } });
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
      await this.ds({ method: 'set', vlan: { [`q_${entry.vid}`]: body } });
    } else {
      await this.ds({ method: 'add', vlan: { table: 'q', para: body } });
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
          await this.ds({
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
    await this.ds({ method: 'delete', vlan: { table: 'q', filter } });
    return this.getVlanConfig();
  }

  async setPortPvids(pvidMap) {
    const { ports: currentPorts } = await this.getPorts();
    const portMap = new Map(currentPorts.map((p) => [p.id, p]));
    const groups = new Map();

    for (const [portKey, vidVal] of Object.entries(pvidMap || {})) {
      const portId = String(portKey).trim();
      const current = portMap.get(portId);
      if (!current) continue;
      const vid = Number(vidVal);
      if (!Number.isInteger(vid) || vid < 1 || vid > 4094) {
        throw new Error(`端口 ${portId} 的 PVID 无效: ${vidVal}`);
      }
      const para = {
        enable: current.enable,
        sp_dp: current.spDp,
        ingress_bandwidth: mbpsToHexKbps(current.ingressMbps),
        egress_bandwidth: mbpsToHexKbps(current.egressMbps),
        pvid: String(vid),
      };
      if (current.poeState && current.poeState !== 'nonsupport') {
        para.poe_state = current.poeState;
        para.poe_limit = Math.round((current.poeLimit || 0) * 10);
      }
      const key = JSON.stringify(para);
      if (!groups.has(key)) groups.set(key, { para, portIds: [] });
      groups.get(key).portIds.push(portId);
    }

    for (const { para, portIds } of groups.values()) {
      await this.ds({
        method: 'set',
        port: {
          table: 'pl',
          filter: [{ id: formatPortArrToStr(portIds) }],
          para,
        },
      });
    }
    return this.getVlanConfig();
  }

  async applyVlanSnapshot(snapshot, { overwriteExtra = true } = {}) {
    let current = await this.getVlanConfig();
    const plan = buildSafeVlanCopyPlan(snapshot, current.portCount);
    const steps = [];

    if (!plan.enabled) {
      if (current.enabled) {
        current = await this.setVlanEnabled(false);
        steps.push('已关闭 802.1Q VLAN');
      } else {
        steps.push('802.1Q VLAN 已处于关闭状态');
      }
      return { vlan: current, warnings: plan.warnings, steps };
    }

    if (!current.enabled) {
      current = await this.setVlanEnabled(true);
      steps.push('已开启 802.1Q VLAN');
    }

    for (const v of plan.nonDefaultVlans) {
      await this.upsertVlan(v);
    }
    if (plan.nonDefaultVlans.length > 0) {
      steps.push(`已写入 ${plan.nonDefaultVlans.length} 个自定义 VLAN`);
    }

    if (Object.keys(plan.pvids).length > 0) {
      await this.setPortPvids(plan.pvids);
      steps.push(`已同步 ${Object.keys(plan.pvids).length} 个端口的 PVID`);
    }

    if (plan.defaultVlan) {
      await this.upsertVlan(plan.defaultVlan);
      steps.push('已更新默认 VLAN 1 成员端口');
    }

    if (overwriteExtra) {
      const targetVids = new Set([1, ...plan.nonDefaultVlans.map((v) => v.vid)]);
      const afterState = await this.getVlanConfig();
      const extraVids = afterState.vlans
        .map((v) => v.vid)
        .filter((vid) => vid !== 1 && !targetVids.has(vid));
      if (extraVids.length > 0) {
        await this.deleteVlans(extraVids);
        steps.push(`已清理多余 VLAN: ${extraVids.join(', ')}`);
      }
    }

    const finalVlan = await this.getVlanConfig();
    return { vlan: finalVlan, warnings: plan.warnings, steps };
  }
}
