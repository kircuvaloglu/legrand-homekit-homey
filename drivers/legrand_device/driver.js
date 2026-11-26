'use strict';

const Homey = require('homey');
// IP-only deep import — see note in app.js (avoids loading BLE/noble at require time)
const HttpClient = require('hap-controller/lib/transport/ip/http-client').default;
const { Bonjour } = require('bonjour-service');

/**
 * Scans the local network for _hap._tcp services (HomeKit devices)
 * and returns an array of { name, host, port, txt } objects.
 */
function discoverHapServices(timeoutMs = 5000) {
  return new Promise((resolve) => {
    const bonjour = new Bonjour();
    const found = [];

    const browser = bonjour.find({ type: 'hap' }, (service) => {
      // Prefer actual IP from addresses array over mDNS hostname
      const addresses = service.addresses || [];
      const ipv4 = addresses.find(a => /^\d+\.\d+\.\d+\.\d+$/.test(a));
      found.push({
        name: service.name,
        host: service.host,
        ip: ipv4 || null,  // actual IPv4 address
        port: service.port,
        txt: service.txt || {}
      });
    });

    setTimeout(() => {
      browser.stop();
      bonjour.destroy();
      resolve(found);
    }, timeoutMs);
  });
}

/**
 * Normalize a HomeKit PIN to XXX-XX-XXX format.
 * Accepts: "12345678", "123-45-678", "123 45 678"
 */
function normalizePIN(raw) {
  const digits = (raw || '').replace(/[^0-9]/g, '');
  if (digits.length !== 8) {
    throw new Error('Invalid PIN format. Please enter 8 digits (e.g. 123-45-678)');
  }
  return `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5, 8)}`;
}

/**
 * HAP device id (TXT record "id", e.g. "aa:bb:cc:dd:ee:ff") of an already-paired accessory.
 * Taken from the device store when present, otherwise derived from the pairing keys
 * (AccessoryPairingID is the hex-encoded device id) — this also covers devices paired
 * before the store had a hapId field.
 */
function hapIdOf(storeHapId, pairingData) {
  if (storeHapId) return String(storeHapId).toLowerCase();
  if (pairingData && pairingData.AccessoryPairingID) {
    try {
      return Buffer.from(pairingData.AccessoryPairingID, 'hex').toString('utf8').toLowerCase();
    } catch (e) { /* best effort */ }
  }
  return null;
}

/**
 * Translate HAP pair-setup TLV errors ("M2: Error: 6", "M4: Error: 2", ...) into actionable text.
 */
function describePairSetupError(err) {
  const msg = (err && err.message) || String(err || '');
  const tlv = msg.match(/\bM(\d): Error: (\d+)/);
  const code = tlv ? Number(tlv[2]) : null;

  const resetHint = 'Reset HomeKit on the gateway: press and hold its button for about 10 seconds and release it '
    + 'as soon as the LED flashes for the first time (holding longer may factory-reset the gateway). '
    + 'Wait about a minute, then try again.';

  if (code === 6) {
    return 'This gateway is already paired with another HomeKit controller (Apple Home, another Homey app or '
      + 'an earlier pairing). ' + resetHint;
  }
  if (code === 2 || /Proof verification failed/.test(msg)) {
    return 'The gateway rejected the HomeKit code. Please check the 8-digit HomeKit code on the gateway label '
      + 'or its box (it is not the Wi-Fi or Netatmo code). If you are sure the code is correct, the gateway may '
      + 'still hold an old pairing. ' + resetHint;
  }
  if (code === 3 || code === 5) {
    return 'The gateway blocked pairing after too many failed attempts. Power-cycle the gateway '
      + '(unplug it for 10 seconds), wait a minute and try again with the correct HomeKit code.';
  }
  if (code === 4) {
    return 'The gateway has reached its maximum number of HomeKit controllers. Remove a controller '
      + '(e.g. in Apple Home) or reset HomeKit on the gateway. ' + resetHint;
  }
  if (code === 7) {
    return 'The gateway is busy with another pairing attempt. Close other HomeKit apps, wait a minute and try again.';
  }
  return msg || 'Pairing failed. Please check your PIN code and try again.';
}

function txtIdOf(svc) {
  const t = svc && svc.txt;
  return t && t.id ? String(t.id).toLowerCase() : null;
}

function hasType(obj, uuidPrefix) {
  return !!(obj && obj.type && String(obj.type).toUpperCase().includes(uuidPrefix));
}

function shortTypeOf(c) {
  return String(c.type).split('-')[0].replace(/^0+/, '').toLowerCase();
}

function isButtonService(s) {
  return hasType(s, '00000089'); // Stateless Programmable Switch
}

/** Kind of a controllable ("primary") HAP service, or null. */
function primaryKindOf(s) {
  if (hasType(s, '00000043')) return 'light';      // Lightbulb
  if (hasType(s, '00000047')) return 'socket';     // Outlet
  if (hasType(s, '00000049')) return 'switch';     // Switch
  if (hasType(s, '0000008C')) return 'blinds';     // Window Covering
  if (hasType(s, '0000004A')) return 'thermostat'; // Thermostat
  if (hasType(s, '000000BC')) return 'thermostat'; // HeaterCooler
  return null;
}

/** Homey class + capabilities for one channel service. */
function describeService(s, allServices) {
  const chars = s.characteristics || [];
  const has = (prefix) => chars.some(c => hasType(c, prefix));
  switch (primaryKindOf(s)) {
    case 'light': {
      const capabilities = ['onoff'];
      if (has('00000008')) capabilities.push('dim');
      if (has('00000013') && has('0000002F')) capabilities.push('light_hue', 'light_saturation');
      if (has('000000CE')) capabilities.push('light_temperature');
      // Lights with both color and white temperature need light_mode so Homey's UI can switch
      if (capabilities.includes('light_hue') && capabilities.includes('light_temperature')) capabilities.push('light_mode');
      return { deviceClass: 'light', capabilities };
    }
    case 'socket': return { deviceClass: 'socket', capabilities: ['onoff'] };
    case 'switch': return { deviceClass: 'switch', capabilities: ['onoff'] };
    case 'blinds': return { deviceClass: 'blinds', capabilities: ['windowcoverings_set', 'windowcoverings_state'] };
    case 'thermostat': {
      const capabilities = ['measure_temperature', 'target_temperature', 'thermostat_mode'];
      if (allServices.some(srv => hasType(srv, '00000082'))) capabilities.push('measure_humidity');
      return { deviceClass: 'thermostat', capabilities };
    }
    default: return { deviceClass: 'sensor', capabilities: [] }; // Stateless Programmable Switch
  }
}

class LegrandDeviceDriver extends Homey.Driver {
  async onInit() {
    this.log('Legrand Device Driver initialized.');
  }

  onPair(session) {
    let selectedGateway = null;
    let pairingData = null;

    // STEP 1: login_credentials template — username = IP (optional), password = HomeKit PIN
    session.setHandler('login', async ({ username, password }) => {
      const existingDevices = this.getDevices();

      // Collect EVERY already-paired accessory (one entry per gateway). Previously only the
      // first device's pairing was looked at, so a second gateway/thermostat was never found.
      const pairedGateways = [];
      for (const d of existingDevices) {
        const store = d.getStore();
        if (!store || !store.pairingData || !store.gatewayId) continue;
        if (pairedGateways.some(g => g.gatewayId === store.gatewayId)) continue;
        let pd = store.pairingData;
        if (typeof pd === 'string') {
          try { pd = JSON.parse(pd); } catch (e) { continue; }
        }
        pairedGateways.push({
          gatewayId: store.gatewayId,
          ip: store.ip,
          port: store.port,
          pairingData: pd,
          hapId: hapIdOf(store.hapId, pd),
          source: 'device',
        });
      }
      // Pairings kept in the app's backup — e.g. all devices of a gateway were deleted but the
      // accessory is still paired to Homey. Device stores win when both exist.
      const saved = this.homey.app.getSavedPairings();
      for (const id of Object.keys(saved)) {
        const s = saved[id];
        if (!s || !s.pairingData || pairedGateways.some(g => g.gatewayId === id)) continue;
        pairedGateways.push({
          gatewayId: id,
          ip: s.ip,
          port: s.port,
          pairingData: s.pairingData,
          hapId: hapIdOf(s.hapId, s.pairingData),
          source: 'settings',
        });
      }

      const findPaired = ({ gatewayId, hapId }) => pairedGateways.find(g =>
        (gatewayId && g.gatewayId === gatewayId) || (hapId && g.hapId && g.hapId === hapId));

      // Reuse an existing pairing (no pairSetup). When the accessory was found at a new
      // address (DHCP change), keep its original gatewayId so device ids stay stable,
      // but connect to the new address.
      const reuse = (g, reason, addr) => {
        const ip = (addr && addr.ip) || g.ip;
        const port = (addr && addr.port) || g.port;
        selectedGateway = { id: g.gatewayId, ip, port, hapId: g.hapId || null, source: g.source };
        pairingData = g.pairingData;
        this.log(`Reusing existing pairing for ${g.gatewayId} (${reason}). Bypassing pairSetup.`);
        const conn = this.homey.app.getGatewayConnection(g.gatewayId, ip, port, g.pairingData);
        if (conn && (conn.ip !== ip || conn.port !== port)) {
          conn.updateAddress(ip, port);
        }
        return true;
      };

      // Always parse the PIN when the user provides one, so a SECOND independent
      // accessory (e.g. a Smarther next to an already-paired gateway) can be paired.
      let pin = null;
      if (password && String(password).trim()) {
        try {
          pin = normalizePIN(password);
        } catch (e) {
          throw new Error('Please enter your 8-digit HomeKit PIN code (e.g. 123-45-678).');
        }
      }
      if (pairedGateways.length === 0 && !pin) {
        throw new Error('Please enter your 8-digit HomeKit PIN code (e.g. 123-45-678).');
      }

      const manualInput = (username || '').trim();

      // Parse optional IP:PORT from the username field
      let manualIp = null;
      let manualPort = null;
      if (manualInput) {
        const parts = manualInput.split(':');
        manualIp = parts[0] || null;
        manualPort = parts[1] ? parseInt(parts[1], 10) : null;
      }

      // No PIN and no IP: the user only wants to add more devices from an already-paired
      // accessory — skip the network scan entirely.
      if (!pin && !manualIp) {
        return reuse(pairedGateways[0], 'no PIN entered');
      }

      this.log('Scanning local network for HomeKit (_hap._tcp) services...');

      // --- mDNS Discovery: bonjour-service scan, merged with Homey's own discovery cache ---
      // (Homey's cache also covers networks where the bonjour scan sees nothing.)
      const services = await discoverHapServices(5000);
      try {
        const results = this.homey.discovery.getStrategy('legrand_gateway').getDiscoveryResults();
        for (const r of Object.values(results || {})) {
          if (!r || !r.address || !r.port) continue;
          if (services.some(s => (s.ip === r.address || s.host === r.host) && s.port === r.port)) continue;
          services.push({
            name: r.name || r.host || r.address,
            host: r.host || r.address,
            ip: /^\d+\.\d+\.\d+\.\d+$/.test(r.address) ? r.address : null,
            port: r.port,
            txt: r.txt || {},
          });
        }
      } catch (err) {
        this.log('Homey discovery cache not available:', err.message);
      }
      this.log(`Found ${services.length} _hap._tcp service(s) on the network:`);
      services.forEach(s => this.log(`  → ${s.name} @ ${s.ip || s.host}:${s.port} (host: ${s.host})`));

      let ip = null;
      let port = null;
      let gatewayId = null;
      let hapTxtId = null; // HAP TXT record "id" — enables IP-change tracking via mDNS discovery
      let autoPicked = false;

      if (manualIp && manualPort) {
        // User provided exact IP:PORT — use it directly
        ip = manualIp;
        port = manualPort;
        gatewayId = `manual:${ip.replace(/\./g, '_')}:${port}`;
        const scanMatch = services.find(s => (s.ip === manualIp || s.host === manualIp) && s.port === manualPort);
        hapTxtId = txtIdOf(scanMatch);
        this.log(`Using manually provided address: ${ip}:${port}`);
      } else if (manualIp) {
        // User provided IP only — find matching service in mDNS results
        const match = services.find(s => s.ip === manualIp || s.host === manualIp || s.host === `${manualIp}.local`);
        if (match) {
          ip = match.ip || manualIp;
          port = match.port;
          gatewayId = `mdns:${ip.replace(/\./g, '_')}:${port}`;
          hapTxtId = txtIdOf(match);
          this.log(`mDNS match found for ${manualIp}: resolved IP=${ip}, port=${port}`);
        } else {
          // No mDNS match — try well-known Legrand/Netatmo ports
          ip = manualIp;
          port = 51827; // HAP default
          gatewayId = `manual:${ip.replace(/\./g, '_')}:${port}`;
          this.log(`No mDNS match for ${manualIp}, defaulting to port ${port}`);
        }
      } else {
        // PIN entered, no IP — auto-detect an UNPAIRED HAP accessory. Paired ones are excluded
        // by address AND by HAP id, so a gateway whose IP changed (DHCP) is not mistaken for
        // a new accessory (which would make pairSetup fail with "M2: Error 6").
        const unpairedServices = services.filter(s => {
          const serviceIp = s.ip || String(s.host || '').replace(/\.local\.?$/, '');
          const mdnsId = `mdns:${serviceIp.replace(/\./g, '_')}:${s.port}`;
          const manualId = `manual:${serviceIp.replace(/\./g, '_')}:${s.port}`;
          if (findPaired({ gatewayId: mdnsId }) || findPaired({ gatewayId: manualId }) || findPaired({ hapId: txtIdOf(s) })) {
            return false;
          }
          // With an existing pairing, only consider accessories that advertise "not paired"
          // (TXT sf=1); otherwise our own, already paired gateway would be offered again.
          if (pairedGateways.length > 0 && String((s.txt && s.txt.sf) || '') !== '1') return false;
          return true;
        });

        const legrandKeywords = ['legrand', 'bticino', 'netatmo', 'gateway', 'thermostat', 'termostat', 'smarther'];
        let match = unpairedServices.find(s => {
          const nameLower = `${s.name || ''} ${(s.txt && s.txt.md) || ''}`.toLowerCase();
          return legrandKeywords.some(k => nameLower.includes(k));
        });

        // If no keyword match: only auto-pick when there is exactly ONE candidate.
        // Blind-picking the first service on networks with other HomeKit gear (Hue,
        // Sonos, ...) would try the Legrand PIN against the wrong device.
        if (!match && unpairedServices.length === 1) match = unpairedServices[0];

        if (!match) {
          // Nothing new to pair: the user is most likely adding more devices from an
          // accessory that is already paired.
          if (pairedGateways.length > 0) {
            // Prefer a paired accessory that is visible right now, at its CURRENT address
            // (it may have moved to a new IP since it was paired).
            for (const s of services) {
              const g = findPaired({ hapId: txtIdOf(s) });
              const sIp = s.ip || String(s.host || '').replace(/\.local\.?$/, '');
              if (g && sIp) {
                return reuse(g, 'no new unpaired accessory found; using paired one seen on network', { ip: sIp, port: s.port });
              }
            }
            return reuse(pairedGateways[0], 'no new unpaired Legrand/BTicino accessory found');
          }
          if (unpairedServices.length > 1) {
            const list = unpairedServices
              .map(s => `• ${s.name || 'Unknown'} @ ${s.ip || s.host}:${s.port}`)
              .join('\n');
            throw new Error(
              'Multiple HomeKit devices found. Please enter the IP address of your Legrand/Bticino device in the "Gateway IP" field:\n' + list
            );
          }
          throw new Error(
            'No new HomeKit gateway or thermostat found on your network!\n' +
            'If it is already paired or not showing, please enter its IP address in the "Gateway IP" field.'
          );
        }

        // Use real IP address from addresses[], fall back to stripping .local from hostname
        ip = match.ip || String(match.host || '').replace(/\.local\.?$/, '');
        port = match.port;
        gatewayId = `mdns:${ip.replace(/\./g, '_')}:${port}`;
        hapTxtId = txtIdOf(match);
        autoPicked = true;
        this.log(`Auto-detected unpaired accessory: ${match.name} @ ${ip}:${port} (resolved from ${match.host})`);
      }

      // Already paired (stored in a Homey device)? Match by id or HAP id — the latter also
      // catches an accessory that moved to a new IP.
      const known = findPaired({ gatewayId, hapId: hapTxtId });
      if (known) {
        return reuse(known, 'already paired', { ip, port });
      }

      selectedGateway = { id: gatewayId, ip, port, hapId: hapTxtId };

      // Check if we already paired during this session (keys in RAM) to avoid Error: 6
      const existingConnection = this.homey.app.gateways.get(gatewayId);
      if (existingConnection && existingConnection.pairingData) {
        this.log(`Existing pairing data found in memory for ${gatewayId}. Bypassing pairSetup to avoid M2: Error: 6.`);
        pairingData = existingConnection.pairingData;
        return true;
      }

      if (!pin) {
        // Reached the fresh-pairing path without a usable PIN (e.g. an IP was entered for an
        // accessory that is not paired yet) — fail with a clear message instead of pairSetup(null).
        throw new Error('This device requires its own HomeKit PIN. Please enter the 8-digit PIN code (e.g. 123-45-678).');
      }

      this.log(`Starting HAP pairSetup with ${ip}:${port}...`); // PIN intentionally NOT logged

      const client = new HttpClient('com.legrand.homekit.local', ip, port);
      let timeoutTimer = null;
      try {

        // Wrap pairSetup with a 15s timeout (mDNS already took 5s)
        const pairPromise = client.pairSetup(pin);
        const timeoutPromise = new Promise((_, reject) => {
          timeoutTimer = setTimeout(() => reject(new Error(
            `Connection timed out to ${ip}:${port}. If the IP is correct, try entering it with port as ${ip}:PORT`
          )), 15000);
        });

        await Promise.race([pairPromise, timeoutPromise]);

        pairingData = client.getLongTermData();
        this.log('HAP pairing completed.');
        // Back up the keys right away: if the user aborts before adding devices, the accessory
        // is still paired to Homey and a later attempt must be able to reuse them.
        this.homey.app.savePairing(gatewayId, {
          ip, port, hapId: hapTxtId || hapIdOf(null, pairingData), pairingData,
        });
        this.homey.app.getGatewayConnection(gatewayId, ip, port, pairingData);
        return true;
      } catch (err) {
        this.error('pairSetup failed:', err.message || err);
        let message = describePairSetupError(err);
        if (autoPicked && pairedGateways.length > 0) {
          // The PIN was tried against a NEW accessory that was auto-detected. If the user
          // actually meant to add more devices from an already-paired gateway, tell them how.
          message += '\nTo add more devices from an already-paired gateway, enter its IP address in the "Gateway IP" field.';
        }
        throw new Error(message);
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        // Never leave the pair-setup socket open: it occupies one of the gateway's few HAP slots
        try { Promise.resolve(client.close()).catch(() => {}); } catch (e) { /* already closed */ }
      }
    });

    // STEP 2: list_devices populates the Homey device list
    session.setHandler('list_devices', async () => {
      if (!selectedGateway || !pairingData) {
        throw new Error('Pairing not complete. Please go back and enter your PIN first.');
      }

      this.log('Retrieving bridged accessories from Legrand Gateway...');
      let accessories;
      try {
        const connection = this.homey.app.getGatewayConnection(
          selectedGateway.id,
          selectedGateway.ip,
          selectedGateway.port,
          pairingData
        );

        const accessoriesResponse = await connection.getAccessories();
        accessories = accessoriesResponse.accessories || accessoriesResponse;
      } catch (err) {
        this.error('Accessory list retrieval failed:', err.message);
        if (selectedGateway.source === 'settings') {
          // Keys came only from the app's pairing backup (no Homey device uses them). If they no
          // longer work, the accessory was most likely reset — forget them so the next attempt
          // performs a fresh pairSetup with the PIN instead of failing forever.
          this.homey.app.forgetPairing(selectedGateway.id);
          throw new Error('The saved HomeKit pairing for this device is no longer valid (was it reset?). Please go back and pair again with the HomeKit PIN.');
        }
        throw new Error('Could not retrieve Legrand devices. Try restarting the Gateway.');
      }

      if (this.homey.settings.get('debugLogs')) {
        this.log('--- ACCESSORIES DUMP ---');
        this.log(JSON.stringify(accessories, null, 2));
        this.log('------------------------');
      }

      if (!Array.isArray(accessories)) {
        throw new Error('Accessories response has invalid HAP structure.');
      }

      const devicesList = [];

      for (const acc of accessories) {
        const services = acc.services || [];
        const primaries = services.filter(s => primaryKindOf(s));

        // Bridges have aid = 1 and only AccessoryInformation. Standalone accessories
        // (like the Smarther thermostat) have aid = 1 but DO contain primary services.
        if (Number(acc.aid) === 1 && primaries.length === 0) continue;

        // Extract name and model from AccessoryInformation service
        const infoService = services.find(s => hasType(s, '0000003E'));
        let model = 'Bridged Device';
        let name = `Device #${acc.aid}`;
        if (infoService && infoService.characteristics) {
          const modelChar = infoService.characteristics.find(c => hasType(c, '00000021'));
          const nameChar = infoService.characteristics.find(c => hasType(c, '00000023'));
          if (modelChar && modelChar.value) model = modelChar.value;
          if (nameChar && nameChar.value) name = nameChar.value;
        }

        // One Homey device per primary service ("channel"). Multi-gang modules (double switch,
        // double outlet, ...) expose several Lightbulb/Outlet services under ONE aid; previously
        // their characteristics were merged into a single map where the last service won, so the
        // Homey device controlled the wrong channel. A thermostat is always a single device.
        let channels = [];
        for (const s of primaries) {
          if (primaryKindOf(s) === 'thermostat' && channels.some(c => primaryKindOf(c) === 'thermostat')) continue;
          channels.push(s);
        }
        if (channels.length === 0) {
          const buttonService = services.find(isButtonService);
          if (buttonService) channels = [buttonService];
        }
        if (channels.length === 0) continue;

        channels.forEach((primaryService, index) => {
          const { deviceClass, capabilities } = describeService(primaryService, services);

          // Characteristics of this channel first; other NON-channel services (info, humidity,
          // battery, buttons) only fill in types this channel does not have. Buttons belong to
          // the first channel only, so a press never triggers the same Flow twice.
          const ownServices = [primaryService];
          const extraServices = services.filter(s =>
            !channels.includes(s) && !(index > 0 && isButtonService(s)));

          const charMap = {};
          const evIids = [];
          const buttonMap = {};
          let buttonIndex = 1;

          const collect = (srv, fillOnly) => {
            const isButton = isButtonService(srv);
            let eventIid = null;
            let labelIndex = null;

            (srv.characteristics || []).forEach(c => {
              const shortType = shortTypeOf(c);
              if (!fillOnly || charMap[shortType] === undefined) charMap[shortType] = c.iid;

              // Subscribing to non-"ev" characteristics only produces -70406 errors from the gateway
              if (Array.isArray(c.perms) && c.perms.includes('ev') && !evIids.includes(c.iid)) {
                evIids.push(c.iid);
              }

              if (isButton) {
                if (shortType === '73') eventIid = c.iid;
                if (shortType === 'cb') labelIndex = c.value; // ServiceLabelIndex (0xCB)
              }
            });

            if (isButton && eventIid) {
              const bNum = labelIndex !== null && labelIndex !== undefined ? labelIndex : buttonIndex;
              buttonMap[eventIid] = String(bNum);
              buttonIndex++;
            }
          };
          ownServices.forEach(s => collect(s, false));
          extraServices.forEach(s => collect(s, true));

          // Real color temperature range of the light (mireds), so Homey's 0..1 slider maps
          // onto what the accessory actually supports instead of a hard-coded 140-500.
          let ctRange = null;
          const ctChar = (primaryService.characteristics || []).find(c => hasType(c, '000000CE'));
          if (ctChar && Number.isFinite(ctChar.minValue) && Number.isFinite(ctChar.maxValue)
              && ctChar.maxValue > ctChar.minValue) {
            ctRange = { min: ctChar.minValue, max: ctChar.maxValue };
          }

          // Channel name: the service's own Name characteristic if it has a distinct one
          let deviceName = name || `${model} (ID: ${acc.aid})`;
          if (channels.length > 1) {
            const svcNameChar = (primaryService.characteristics || []).find(c => hasType(c, '00000023'));
            const svcName = svcNameChar && svcNameChar.value ? String(svcNameChar.value) : null;
            deviceName = svcName && svcName !== name ? svcName : `${deviceName} ${index + 1}`;
          }

          const store = {
            gatewayId: selectedGateway.id,
            hapId: selectedGateway.hapId || '',
            aid: acc.aid,
            serviceIid: primaryService.iid,
            ip: selectedGateway.ip,
            port: selectedGateway.port,
            pairingData: JSON.stringify(pairingData),
            deviceClass,
            charMap: JSON.stringify(charMap),
            evIids: JSON.stringify(evIids),
            buttonMap: JSON.stringify(buttonMap)
          };
          if (ctRange) store.ctRange = JSON.stringify(ctRange);

          devicesList.push({
            name: deviceName,
            class: deviceClass,
            capabilities,
            // The first channel keeps the historic id (gateway:aid) so already-added devices
            // are recognised; further channels get the service iid appended.
            data: { id: index === 0 ? `${selectedGateway.id}:${acc.aid}` : `${selectedGateway.id}:${acc.aid}:${primaryService.iid}` },
            store
          });
        });
      }

      this.log(`Found ${devicesList.length} ready-to-add child accessories.`);
      return devicesList;
    });
  }
}

module.exports = LegrandDeviceDriver;
