import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.js';
import { TpLinkCloudClient } from './tplinkClient.js';
import { LocalSwitchManager } from './drivers/index.js';
import { PortScheduler } from './scheduler.js';
import { DeviceService } from './deviceService.js';
import { createNetwork } from './network.js';
import { createRequestHandler } from './http.js';
import { createServiceControl } from './serviceControl.js';
import { webAuth } from './routes/webAuth.js';
import { settings } from './routes/settings.js';
import { cloud } from './routes/cloud.js';
import { localSwitches } from './routes/localSwitches.js';
import { devices } from './routes/devices.js';
import { vlans } from './routes/vlans.js';
import { policies } from './routes/policies.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEGACY_LOCAL_STORE_PATH = path.resolve(__dirname, '../../tplink-local-port-scheduler/data/store.json');

function inspectLegacyLocalStore(store, legacyStorePath) {
  try {
    if (store.isLegacyImportCompleted()) {
      return { available: false, count: 0, unimportedCount: 0 };
    }
    if (!fs.existsSync(legacyStorePath)) return { available: false, count: 0, unimportedCount: 0 };
    const parsed = JSON.parse(fs.readFileSync(legacyStorePath, 'utf8'));
    const switches = Array.isArray(parsed?.switches) ? parsed.switches : [];
    const existing = store.listLocalSwitches();
    let unimported = 0;
    for (const item of switches) {
      if (!item?.host) continue;
      const hostNorm = String(item.host).trim().replace(/\/+$/, '').toLowerCase();
      const macNorm = String(item.mac || '').trim().toUpperCase().replace(/-/g, ':');
      const dup = existing.some((s) => {
        const sHost = String(s.host || '').trim().replace(/\/+$/, '').toLowerCase();
        const sMac = String(s.mac || '').trim().toUpperCase().replace(/-/g, ':');
        return s.id === item.id || sHost === hostNorm || (macNorm && sMac && sMac === macNorm);
      });
      if (!dup) unimported++;
    }
    return { available: switches.length > 0, count: switches.length, unimportedCount: unimported };
  } catch {
    return { available: false, count: 0, unimportedCount: 0 };
  }
}

export function createApp({
  store = new Store(),
  client = new TpLinkCloudClient(() => store.getConfig()),
  localSwitchManager = new LocalSwitchManager((id) => store.getLocalSwitch(id)),
  legacyStorePath = LEGACY_LOCAL_STORE_PATH,
  network = createNetwork(store),
  onRestart = null,
} = {}) {
  const deviceService = new DeviceService(store, client, localSwitchManager);
  const scheduler = new PortScheduler(store, deviceService);
  const service = createServiceControl(onRestart);
  const services = {
    store, client, localSwitchManager, scheduler, deviceService, network, service,
    loginAttemptMap: new Map(), legacyStorePath,
    inspectLegacyLocalStore: () => inspectLegacyLocalStore(store, legacyStorePath),
  };
  // The first handler enforces the access gate before any management route.
  const routes = [webAuth, service.route, settings, cloud, localSwitches, devices, vlans, policies];
  const handleHttpRequest = createRequestHandler(routes, services);
  return { handleHttpRequest, scheduler, deviceService, network, store };
}
