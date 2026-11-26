const Homey = require('homey');

class LegrandDevice extends Homey.Device {
  log(...args) {
    super.log(...args);
  }

  error(...args) {
    super.error(...args);
  }

  async onInit() {
    this.log(`=== Legrand Device initializing: ${this.getName()} ===`);

    this.store = this.getStore();
    this.gatewayId = this.store.gatewayId;
    this.aid = this.store.aid;

    // Parse stringified JSON from store
    let parsedCharMap = this.store.charMap || {};
    if (typeof parsedCharMap === 'string') {
      try { parsedCharMap = JSON.parse(parsedCharMap); } catch (e) { parsedCharMap = {}; }
    }
    this.charMap = parsedCharMap || {};

    let parsedButtonMap = this.store.buttonMap || {};
    if (typeof parsedButtonMap === 'string') {
      try { parsedButtonMap = JSON.parse(parsedButtonMap); } catch (e) { parsedButtonMap = {}; }
    }
    this.buttonMap = parsedButtonMap || {};

    // Characteristics that support event notifications ("ev" perm). Older devices
    // (paired with an older app version) don't have this in their store — they fall back to
    // subscribing to the full charMap as before.
    let parsedEvIids = this.store.evIids || null;
    if (typeof parsedEvIids === 'string') {
      try { parsedEvIids = JSON.parse(parsedEvIids); } catch (e) { parsedEvIids = null; }
    }
    this.evIids = Array.isArray(parsedEvIids) ? parsedEvIids : null;

    let parsedPairingData = this.store.pairingData;
    if (typeof parsedPairingData === 'string') {
      try { parsedPairingData = JSON.parse(parsedPairingData); } catch (e) { parsedPairingData = null; }
    }

    this.log(`Device metadata: Gateway=${this.gatewayId}, Accessory ID=${this.aid}`);
    this.homey.app.recordDiag(`[DEVICE ${this.getName()}] aid=${this.aid} charMap=${JSON.stringify(this.charMap)} evIids=${JSON.stringify(this.evIids)} buttons=${JSON.stringify(this.buttonMap)}`);

    // Retrieve central HAP connection instance from App class
    this.connection = this.homey.app.getGatewayConnection(
      this.store.gatewayId,
      this.store.ip,
      this.store.port,
      parsedPairingData
    );

    if (this.connection) {
      if (this.evIids) {
        // 1a. Subscribe only to event-capable characteristics (avoids -70406 rejections)
        for (const iid of this.evIids) {
          this.connection.addSubscription(this.aid, Number(iid));
        }
      } else {
        // 1b. Fallback for devices paired with an older app version
        for (const charType of Object.keys(this.charMap)) {
          const iid = this.charMap[charType];
          if (iid) {
            this.connection.addSubscription(this.aid, iid);
          }
        }
      }

      // Also subscribe to all individual wireless buttons
      for (const iid of Object.keys(this.buttonMap)) {
        this.connection.addSubscription(this.aid, Number(iid));
      }
    } else {
      this.error('Could not resolve central HAP Connection. Connection manager not initialized.');
    }

    // Migration: color lights paired before light_mode existed get it added once
    if (this.hasCapability('light_hue') && this.hasCapability('light_temperature') && !this.hasCapability('light_mode')) {
      try {
        await this.addCapability('light_mode');
        this.log('Added light_mode capability (color + temperature light).');
      } catch (err) {
        this.error('Failed to add light_mode:', err.message);
      }
    }

    // 2. Conditionally register capability listeners based on actual support
    if (this.hasCapability('light_mode')) {
      this.registerCapabilityListener('light_mode', this.onCapabilityLightMode.bind(this));
    }

    if (this.hasCapability('onoff')) {
      this.registerCapabilityListener('onoff', this.onCapabilityOnOff.bind(this));
    }

    if (this.hasCapability('dim')) {
      this.registerCapabilityListener('dim', this.onCapabilityDim.bind(this));
    }

    if (this.hasCapability('windowcoverings_set')) {
      this.registerCapabilityListener('windowcoverings_set', this.onCapabilityWindowCoveringsSet.bind(this));
    }

    if (this.hasCapability('windowcoverings_state')) {
      this.registerCapabilityListener('windowcoverings_state', this.onCapabilityWindowCoveringsState.bind(this));
    }

    if (this.hasCapability('light_hue')) {
      this.registerCapabilityListener('light_hue', this.onCapabilityLightHue.bind(this));
    }

    if (this.hasCapability('light_saturation')) {
      this.registerCapabilityListener('light_saturation', this.onCapabilityLightSaturation.bind(this));
    }

    if (this.hasCapability('light_temperature')) {
      this.registerCapabilityListener('light_temperature', this.onCapabilityLightTemperature.bind(this));
    }

    if (this.hasCapability('target_temperature')) {
      this.registerCapabilityListener('target_temperature', this.onCapabilityTargetTemperature.bind(this));
    }

    if (this.hasCapability('thermostat_mode')) {
      this.registerCapabilityListener('thermostat_mode', this.onCapabilityThermostatMode.bind(this));
    }

    this._isAvailableFlag = false;

    // Fast init: if the gateway connection is already up (accessories cached), sync and
    // become available IMMEDIATELY instead of waiting a fixed 5 seconds. If the connection
    // is still being established, app.js syncs this device via updateDevicesFromAccessories()
    // + setGatewayDevicesAvailable() the moment the connect completes.
    if (this.connection && this.connection.isConnected && this.connection.accessories) {
      this.syncInitialState(this.connection.accessories);
      this.setAvailable().then(() => { this._isAvailableFlag = true; }).catch(this.error);
      this.log(`Device initialization completed (connection warm) for ${this.getName()}`);
    } else {
      // Safety net if no connect result arrives shortly after boot: reflect the REAL state.
      // Previously this always called setAvailable(), so with an offline gateway the device
      // looked available while every command failed.
      this._initTimer = this.homey.setTimeout(() => {
        this._initTimer = null;
        if (this.connection && this.connection.isConnected) {
          this.setAvailable().then(() => { this._isAvailableFlag = true; }).catch(this.error);
          if (this.connection.accessories) {
            this.syncInitialState(this.connection.accessories);
          }
          this.log(`Device initialization completed (deferred) for ${this.getName()}`);
        } else {
          this._isAvailableFlag = false;
          const message = (this.connection && this.connection.unavailableMessage) || 'Connecting to gateway...';
          this.setUnavailable(message).catch(this.error);
          this.log(`Gateway not connected yet for ${this.getName()} — marked unavailable until it connects.`);
        }
      }, 5000);
    }
  }

  syncInitialState(accessories) {
    if (!accessories || !Array.isArray(accessories)) return;
    this.log(`[Initial Sync] Syncing state for ${this.getName()} (AID: ${this.aid})`);
    const acc = accessories.find(a => Number(a.aid) === Number(this.aid));
    if (acc && (this.hasCapability('thermostat_mode') || this.hasCapability('target_temperature'))) {
      this._applyThermostatMetadata(acc);
    }
    if (acc && acc.services) {
      for (const service of acc.services) {
        if (service.characteristics) {
          for (const c of service.characteristics) {
            this.onHAPEvent(c.iid, c.value);
          }
        }
      }
    }
  }

  async onDeleted() {
    this.log(`Legrand Device deleted: ${this.getName()}. Removing subscriptions.`);

    if (this._initTimer) {
      this.homey.clearTimeout(this._initTimer);
      this._initTimer = null;
    }

    if (this.connection) {
      if (this.evIids) {
        for (const iid of this.evIids) {
          this.connection.removeSubscription(this.aid, Number(iid));
        }
      } else {
        for (const charType of Object.keys(this.charMap)) {
          const iid = this.charMap[charType];
          if (iid) {
            this.connection.removeSubscription(this.aid, iid);
          }
        }
      }

      for (const iid of Object.keys(this.buttonMap)) {
        this.connection.removeSubscription(this.aid, Number(iid));
      }
    }

    this.homey.app.releaseGatewayIfUnused(this.gatewayId, this);
  }

  /**
   * Called by app.js when an event is received for this specific device.
   */
  onHAPEvent(iid, value, fromEvent = false) {
    // Check if the event is a mapped wireless button press
    if (this.buttonMap && this.buttonMap[iid] !== undefined) {
      if (value === null || value === undefined) {
        return; // Ignore startup syncs and stateless read nulls
      }
      const buttonNumber = this.buttonMap[iid];
      this.log(`[HAP Push Event] Button ${buttonNumber} (iid=${iid}) pressed, actionCode=${value}`);
      this.triggerButtonPressedFlow(buttonNumber, value);
      
      if (!this._isAvailableFlag) {
        this.setAvailable().then(() => { this._isAvailableFlag = true; }).catch(this.error);
      }
      return;
    }

    // Map HAP iid back to characteristic shorthand (e.g., '25' for On)
    const charType = Object.keys(this.charMap).find(key => Number(this.charMap[key]) === Number(iid));
    if (!charType) {
      // Only real push events are interesting here; initial syncs touch every info characteristic
      if (fromEvent) {
        this.homey.app.recordDiag(`[DEVICE ${this.getName()}] iid ${iid}=${JSON.stringify(value)} not in charMap — ignored`);
      }
      return;
    }

    if (this.homey.app.isHapDebug && this.homey.app.isHapDebug()) {
      this.log(`[HAP Push Event] Characteristic '${charType}' updated to:`, value);
    }

    // If the device is receiving real-time events, it's definitely online.
    // Explicitly clear any lingering unavailability states if not already done.
    if (!this._isAvailableFlag) {
      this.setAvailable().then(() => {
        this._isAvailableFlag = true;
      }).catch(this.error);
    }

    switch (charType) {
      case '25': // HAP: On (boolean)
        if (this.hasCapability('onoff')) {
          this.setCapabilityValue('onoff', !!value).catch(this.error);
        }
        break;

      case '8': // HAP: Brightness (0-100)
        if (this.hasCapability('dim')) {
          this.setCapabilityValue('dim', Number(value) / 100).catch(this.error);
        }
        break;

      case '6d': // HAP: CurrentPosition (0-100)
        this._currentPosition = Number(value);
        // While the blind is moving the slider stays on the TARGET. Writing every intermediate
        // current position made it jump between target and current; the real position is
        // shown once the blind stops (see '72').
        if (this.hasCapability('windowcoverings_set') && !this._isCoveringMoving()) {
          this.setCapabilityValue('windowcoverings_set', this._currentPosition / 100).catch(this.error);
        }
        break;

      case '7c': // HAP: TargetPosition (0-100)
        if (this.hasCapability('windowcoverings_set')) {
          this.setCapabilityValue('windowcoverings_set', Number(value) / 100).catch(this.error);
        }
        break;

      case '72': // HAP: PositionState (0 = decreasing, 1 = increasing, 2 = stopped)
        this._positionState = Number(value);
        if (this.hasCapability('windowcoverings_state')) {
          let state = 'idle';
          if (this._positionState === 0) state = 'down';
          else if (this._positionState === 1) state = 'up';
          this.setCapabilityValue('windowcoverings_state', state).catch(this.error);
        }
        // Stopped: settle the slider on where the blind really is (e.g. stopped mid-way).
        if (!this._isCoveringMoving() && this._currentPosition !== undefined
            && this.hasCapability('windowcoverings_set')) {
          this.setCapabilityValue('windowcoverings_set', this._currentPosition / 100).catch(this.error);
        }
        break;

      case '73': // HAP: ProgrammableSwitchEvent (0 = Single, 1 = Double, 2 = Long Press)
        // Fallback for single-button legacy maps
        this.triggerButtonPressedFlow('1', value);
        break;

      case '13': // HAP: Hue (0-360)
        this._trackLightMode('color', '13', value);
        if (this.hasCapability('light_hue')) {
          this.setCapabilityValue('light_hue', Number(value) / 360).catch(this.error);
        }
        break;

      case '2f': // HAP: Saturation (0-100)
        this._trackLightMode('color', '2f', value);
        if (this.hasCapability('light_saturation')) {
          this.setCapabilityValue('light_saturation', Number(value) / 100).catch(this.error);
        }
        break;

      case 'ce': // HAP: Color Temperature (Mireds, 140-500)
        this._trackLightMode('temperature', 'ce', value);
        if (this.hasCapability('light_temperature')) {
          const { min: minMired, max: maxMired } = this._getMiredRange();
          const miredVal = Math.max(minMired, Math.min(maxMired, Number(value)));
          // Homey: 0 = coolest (lowest mired) ... 1 = warmest (highest mired)
          const homeyTemp = (miredVal - minMired) / (maxMired - minMired);
          this.setCapabilityValue('light_temperature', homeyTemp).catch(this.error);
        }
        break;

      case '10': // HAP: Relative Humidity
        if (this.hasCapability('measure_humidity')) {
          this.setCapabilityValue('measure_humidity', Number(value)).catch(this.error);
        }
        break;

      case '11': // HAP: Current Temperature
        if (this.hasCapability('measure_temperature')) {
          this.setCapabilityValue('measure_temperature', Number(value)).catch(this.error);
        }
        break;

      case '35': // HAP: Target Temperature (Thermostat)
        if (this.hasCapability('target_temperature')) {
          this.setCapabilityValue('target_temperature', Number(value)).catch(this.error);
        }
        break;

      // HeaterCooler thresholds: both used to be written to target_temperature, so the UI
      // flipped between the two values. Now only the threshold of the active mode is shown.
      case 'd': // HAP: CoolingThresholdTemperature
        this._coolingThreshold = Number(value);
        this._updateThresholdTarget();
        break;

      case '12': // HAP: HeatingThresholdTemperature
        this._heatingThreshold = Number(value);
        this._updateThresholdTarget();
        break;

      // NOTE: 'f' (CurrentHeatingCoolingState) is deliberately NOT mapped to thermostat_mode.
      // It reports momentary ACTIVITY (idle=0 while target is heat), which made the Homey UI
      // flap to "off" whenever the thermostat paused heating. Only the TARGET state counts.
      case '33': // HAP: Target Heating Cooling State
        this._thermoTargetState = Number(value);
        if (this.hasCapability('thermostat_mode')) {
          // 0=Off, 1=Heat, 2=Cool, 3=Auto
          let mode = 'off';
          if (value === 1) mode = 'heat';
          else if (value === 2) mode = 'cool';
          else if (value === 3) mode = 'auto';
          this.setCapabilityValue('thermostat_mode', mode).catch(this.error);
        }
        break;

      case 'b0': // HAP: Active (HeaterCooler)
        this._activeState = Number(value);
        this.updateHeaterCoolerMode();
        break;

      case 'b2': // HAP: TargetHeaterCoolerState (HeaterCooler)
        this._targetState = Number(value);
        this.updateHeaterCoolerMode();
        this._updateThresholdTarget(); // mode change → show the other threshold
        break;
    }
  }

  /**
   * HeaterCooler: show the threshold that belongs to the current target state
   * (Cool → cooling threshold, Heat/Auto → heating threshold). A Thermostat with a
   * TargetTemperature ('35') always shows that instead.
   */
  _updateThresholdTarget() {
    if (!this.hasCapability('target_temperature') || this.charMap['35']) return;
    let value;
    if (this._targetState === 2) value = this._coolingThreshold;
    else value = this._heatingThreshold;
    if (value === undefined) value = this._heatingThreshold !== undefined ? this._heatingThreshold : this._coolingThreshold;
    if (value !== undefined && !Number.isNaN(value)) {
      this.setCapabilityValue('target_temperature', value).catch(this.error);
    }
  }

  /**
   * Applies the accessory's real target temperature limits (minValue/maxValue/minStep) to
   * Homey's target_temperature, and remembers which thermostat modes the accessory accepts
   * ("valid-values"). Runs on every init, so it also fixes devices added earlier.
   */
  _applyThermostatMetadata(acc) {
    const chars = [];
    for (const s of acc.services || []) for (const c of s.characteristics || []) chars.push(c);
    const byIid = (iid) => (iid ? chars.find(c => Number(c.iid) === Number(iid)) : null);

    // Supported modes
    const modeNames = { 0: 'off', 1: 'heat', 2: 'cool', 3: 'auto' };
    const thermoState = byIid(this.charMap['33']);
    const coolerState = byIid(this.charMap['b2']);
    if (thermoState && Array.isArray(thermoState['valid-values'])) {
      this._validModes = thermoState['valid-values'].map(v => modeNames[v]).filter(Boolean);
    } else if (coolerState && Array.isArray(coolerState['valid-values'])) {
      const coolerNames = { 0: 'auto', 1: 'heat', 2: 'cool' };
      this._validModes = ['off', ...coolerState['valid-values'].map(v => coolerNames[v]).filter(Boolean)];
    }

    // Temperature limits
    if (!this.hasCapability('target_temperature') || this._tempOptionsApplied) return;
    const tempChar = byIid(this.charMap['35']) || byIid(this.charMap['12']) || byIid(this.charMap['d']);
    if (!tempChar || !Number.isFinite(tempChar.minValue) || !Number.isFinite(tempChar.maxValue)) return;
    const opts = { min: tempChar.minValue, max: tempChar.maxValue };
    if (Number.isFinite(tempChar.minStep) && tempChar.minStep > 0) opts.step = tempChar.minStep;
    this._tempOptionsApplied = true;
    let current = {};
    try { current = this.getCapabilityOptions('target_temperature') || {}; } catch (e) { /* none set */ }
    if (current.min === opts.min && current.max === opts.max && (opts.step === undefined || current.step === opts.step)) return;
    this.log(`Applying target_temperature limits from accessory: ${JSON.stringify(opts)}`);
    Promise.resolve()
      .then(() => this.setCapabilityOptions('target_temperature', { ...current, ...opts }))
      .catch(err => this.error('Failed to apply target_temperature options:', err && err.message));
  }

  updateHeaterCoolerMode() {
    if (this.hasCapability('thermostat_mode')) {
      const active = this._activeState !== undefined ? this._activeState : 1; // Default to active (1)
      const target = this._targetState !== undefined ? this._targetState : 1; // Default to heat (1)
      
      // HAP TargetHeaterCoolerState: 0=Auto, 1=Heat, 2=Cool
      let mode = 'off';
      if (active === 1) {
        if (target === 0) mode = 'auto';
        else if (target === 1) mode = 'heat';
        else if (target === 2) mode = 'cool';
      }
      this.log(`Updating thermostat_mode to: ${mode} (Active: ${active}, TargetState: ${target})`);
      this.setCapabilityValue('thermostat_mode', mode).catch(this.error);
    }
  }

  /**
   * Derives light_mode from HAP changes. The first value of each characteristic (initial
   * sync) only gets recorded. HAP lights usually recalculate Hue/Saturation right after a
   * ColorTemperature change, so color updates within 1 s of a temperature change are not
   * treated as a switch to color mode.
   */
  _trackLightMode(mode, charType, value) {
    if (!this.hasCapability('light_mode')) return;
    this._lastLightValues = this._lastLightValues || {};
    const prev = this._lastLightValues[charType];
    this._lastLightValues[charType] = value;
    if (prev === undefined || prev === value) return;
    const now = Date.now();
    if (mode === 'temperature') {
      this._lastCtChange = now;
    } else if (this._lastCtChange && now - this._lastCtChange < 1000) {
      return;
    }
    if (this.getCapabilityValue('light_mode') !== mode) {
      this.setCapabilityValue('light_mode', mode).catch(this.error);
    }
  }

  _setLightModeLocal(mode) {
    if (this.hasCapability('light_mode') && this.getCapabilityValue('light_mode') !== mode) {
      this.setCapabilityValue('light_mode', mode).catch(this.error);
    }
  }

  _isCoveringMoving() {
    return this._positionState === 0 || this._positionState === 1;
  }

  /**
   * Color temperature range in mireds. Devices paired from v2.1.1 store the accessory's
   * real minValue/maxValue ("ctRange"); older devices fall back to the HAP default 140-500.
   */
  _getMiredRange() {
    let range = this.getStoreValue('ctRange');
    if (typeof range === 'string') {
      try { range = JSON.parse(range); } catch (e) { range = null; }
    }
    const min = range && Number.isFinite(Number(range.min)) ? Number(range.min) : 140;
    const max = range && Number.isFinite(Number(range.max)) ? Number(range.max) : 500;
    return max > min ? { min, max } : { min: 140, max: 500 };
  }

  /**
   * Guard used by every capability listener: gives the user a clear error instead of
   * "Cannot read properties of null" when the connection manager isn't ready.
   */
  _requireConnection() {
    if (!this.connection) {
      throw new Error('Gateway connection is not ready yet. Please try again in a moment.');
    }
    return this.connection;
  }

  // --- Capability Listeners (UI to Legrand Gateway) ---

  async onCapabilityOnOff(value) {
    const onIid = this.charMap['25'];
    if (!onIid) throw new Error('On/Off characteristic not found for this device');

    await this._requireConnection().setCharacteristic(this.aid, onIid, !!value).catch(err => {
      this.error(`Failed to set HAP value for On/Off:`, err.message);
      this.setCapabilityValue('onoff', !value).catch(this.error);
      throw err;
    });
  }

  async onCapabilityDim(value) {
    const dimIid = this.charMap['8'];
    if (!dimIid) throw new Error('Brightness characteristic not found for this device');

    const targetBrightness = Math.round(value * 100);
    await this._requireConnection().setCharacteristic(this.aid, dimIid, targetBrightness).catch(err => {
      this.error(`Failed to set HAP value for Dim:`, err.message);
      throw err;
    });
  }

  async onCapabilityWindowCoveringsSet(value) {
    const targetPosIid = this.charMap['7c'];
    if (!targetPosIid) throw new Error('TargetPosition characteristic not found for this device');

    const targetPosition = Math.round(value * 100);
    await this._requireConnection().setCharacteristic(this.aid, targetPosIid, targetPosition).catch(err => {
      this.error(`Failed to set HAP value for Shutter Position:`, err.message);
      throw err;
    });
  }

  async onCapabilityWindowCoveringsState(value) {
    const targetPosIid = this.charMap['7c'];
    if (!targetPosIid) throw new Error('TargetPosition characteristic not found for this device');

    this.log(`Window covering state command received: ${value}`);

    let targetVal;
    if (value === 'up') {
      targetVal = 100;
    } else if (value === 'down') {
      targetVal = 0;
    } else if (value === 'idle') {
      // Preferred stop: HAP HoldPosition (0x6F) — the motor stops exactly where it is.
      const holdIid = this.charMap['6f'];
      if (holdIid) {
        await this._requireConnection().setCharacteristic(this.aid, holdIid, true).catch(err => {
          this.error('Failed to set HAP HoldPosition:', err.message);
          throw err;
        });
        return;
      }
      // Fallback: target = the blind's real current position (reported by '6d'). Must not use
      // `|| 0.5`: a fully closed blind (0) would otherwise be sent to 50%.
      let currentPos = this._currentPosition !== undefined ? this._currentPosition / 100 : null;
      if (currentPos === null) currentPos = this.getCapabilityValue('windowcoverings_set');
      if (typeof currentPos !== 'number' || Number.isNaN(currentPos)) {
        throw new Error('Current blind position is unknown; cannot stop.');
      }
      targetVal = Math.round(currentPos * 100);
    }

    if (targetVal !== undefined) {
      await this._requireConnection().setCharacteristic(this.aid, targetPosIid, targetVal).catch(err => {
        this.error(`Failed to set HAP value for Shutter State:`, err.message);
        throw err;
      });
    }
  }

  async onCapabilityLightHue(value) {
    const hueIid = this.charMap['13'];
    if (!hueIid) throw new Error('Hue characteristic not found for this device');

    const targetHue = Math.round(value * 360);
    await this._requireConnection().setCharacteristic(this.aid, hueIid, targetHue).catch(err => {
      this.error(`Failed to set HAP value for Hue:`, err.message);
      throw err;
    });
    this._setLightModeLocal('color');
  }

  async onCapabilityLightSaturation(value) {
    const satIid = this.charMap['2f'];
    if (!satIid) throw new Error('Saturation characteristic not found for this device');

    const targetSat = Math.round(value * 100);
    await this._requireConnection().setCharacteristic(this.aid, satIid, targetSat).catch(err => {
      this.error(`Failed to set HAP value for Saturation:`, err.message);
      throw err;
    });
    this._setLightModeLocal('color');
  }

  async onCapabilityLightTemperature(value) {
    const tempIid = this.charMap['ce'];
    if (!tempIid) throw new Error('Color Temperature characteristic not found for this device');

    // Homey: 0 = coolest (lowest mired) ... 1 = warmest (highest mired)
    const { min: minMired, max: maxMired } = this._getMiredRange();
    const targetMired = Math.round(minMired + (value * (maxMired - minMired)));
    await this._requireConnection().setCharacteristic(this.aid, tempIid, targetMired).catch(err => {
      this.error(`Failed to set HAP value for Color Temp:`, err.message);
      throw err;
    });
    this._setLightModeLocal('temperature');
  }

  /**
   * light_mode switched in Homey: re-send the stored values of that mode so the light
   * actually changes (HAP has no separate "mode" characteristic).
   */
  async onCapabilityLightMode(value) {
    if (value === 'temperature') {
      const t = this.getCapabilityValue('light_temperature');
      if (typeof t === 'number') await this.onCapabilityLightTemperature(t);
    } else if (value === 'color') {
      const h = this.getCapabilityValue('light_hue');
      const sat = this.getCapabilityValue('light_saturation');
      const writes = [];
      if (typeof h === 'number') writes.push(this.onCapabilityLightHue(h));
      if (typeof sat === 'number') writes.push(this.onCapabilityLightSaturation(sat));
      await Promise.all(writes);
    }
  }

  async onCapabilityTargetTemperature(value) {
    const targetTempIid = this.charMap['35'];
    const coolingTempIid = this.charMap['d'];
    const heatingTempIid = this.charMap['12'];

    if (!targetTempIid && !coolingTempIid && !heatingTempIid) {
      throw new Error('No target temperature characteristic found for this device');
    }

    // Writes are queued in the same tick, so they still go out as ONE batched PUT. Awaiting
    // them lets a rejected write reach Homey (UI reverts + Flow sees the error) instead of
    // being silently swallowed.
    const conn = this._requireConnection();
    const writes = [];
    if (targetTempIid) {
      writes.push(['Target Temp', targetTempIid]);
      // Thermostat in Auto also works with thresholds — keep them in line
      if (this._thermoTargetState === 3) {
        if (coolingTempIid) writes.push(['Cooling Threshold Temp', coolingTempIid]);
        if (heatingTempIid) writes.push(['Heating Threshold Temp', heatingTempIid]);
      }
    } else {
      // HeaterCooler: only the threshold of the current mode (Heat → heating, Cool → cooling);
      // Auto or unknown mode → both, as before.
      const mode = this._targetState;
      if (heatingTempIid && mode !== 2) writes.push(['Heating Threshold Temp', heatingTempIid]);
      if (coolingTempIid && mode !== 1) writes.push(['Cooling Threshold Temp', coolingTempIid]);
    }

    // HeaterCooler units may reject one threshold (out of range); only report an error to the
    // user when nothing was applied.
    await this._writeAll(conn, writes.map(([label, iid]) => [label, iid, Number(value)]), { failOnlyIfAll: true });
  }

  /**
   * Issues several characteristic writes at once (batched by the connection's write queue)
   * and rejects with the first error after logging every failure.
   */
  async _writeAll(conn, writes, { failOnlyIfAll = false } = {}) {
    const results = await Promise.allSettled(
      writes.map(([, iid, val]) => conn.setCharacteristic(this.aid, iid, val))
    );
    let firstError = null;
    let failures = 0;
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        failures++;
        this.error(`Failed to set HAP value for ${writes[i][0]}:`, r.reason && r.reason.message);
        if (!firstError) firstError = r.reason;
      }
    });
    if (firstError && (!failOnlyIfAll || failures === results.length)) throw firstError;
  }

  async onCapabilityThermostatMode(value) {
    const targetStateIid = this.charMap['33']; // Standard Thermostat
    const activeIid = this.charMap['b0'];      // HeaterCooler Active
    const targetCoolerIid = this.charMap['b2'];  // HeaterCooler Target State

    if (!targetStateIid && !activeIid) {
      throw new Error('No thermostat mode characteristic found for this device');
    }

    // Reject modes the accessory does not accept (e.g. "cool" on a heating-only Smarther)
    // with a clear message instead of an opaque HAP -70410 error.
    if (Array.isArray(this._validModes) && this._validModes.length && !this._validModes.includes(value)) {
      throw new Error(`This thermostat does not support the "${value}" mode (supported: ${this._validModes.join(', ')}).`);
    }

    const conn = this._requireConnection();
    const writes = [];

    if (targetStateIid) {
      let state = 0; // Off
      if (value === 'heat') state = 1;
      else if (value === 'cool') state = 2;
      else if (value === 'auto') state = 3;
      writes.push(['Thermostat Mode', targetStateIid, state]);
    }

    if (activeIid) {
      if (value === 'off') {
        writes.push(['HeaterCooler Active', activeIid, 0]);
      } else {
        // Activate the unit and set the target state (same batched PUT).
        writes.push(['HeaterCooler Active', activeIid, 1]);
        // HAP TargetHeaterCoolerState: 0=Auto, 1=Heat, 2=Cool
        if (targetCoolerIid) {
          let state = 1; // Heat
          if (value === 'cool') state = 2;
          else if (value === 'auto') state = 0;
          writes.push(['TargetHeaterCoolerState', targetCoolerIid, state]);
        }
      }
    }

    await this._writeAll(conn, writes);
  }

  /**
   * Triggers the custom Flow Trigger card for wireless buttons
   */
  triggerButtonPressedFlow(buttonNumber, actionCode) {
    // 0 = Single, 1 = Double, 2 = Long Press
    const normalizedActionCode = Number(actionCode);
    const action = normalizedActionCode === 0 ? 'single' : (normalizedActionCode === 1 ? 'double' : 'long');
    const state = {
      button: String(buttonNumber),
      action
    };

    this.log(`Triggering button_pressed flow: button=${state.button}, action=${state.action}`);

    const triggerCard = this.homey.app.buttonPressedTrigger || this.homey.flow.getDeviceTriggerCard('button_pressed');
    triggerCard
      .trigger(this, state, state)
      .then(() => this.log(`Flow button_pressed successfully executed for button ${buttonNumber}.`))
      .catch(err => this.error('Flow trigger execution failed:', err));
  }
}

module.exports = LegrandDevice;
