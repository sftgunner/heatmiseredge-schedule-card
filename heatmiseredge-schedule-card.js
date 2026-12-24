// Heatmiser Edge schedules use Sunday-first register blocks.
const HEATMISER_DAYS = [
  ["Monday", 1], ["Tuesday", 2], ["Wednesday", 3], ["Thursday", 4],
  ["Friday", 5], ["Saturday", 6], ["Sunday", 0],
];
const HEATMISER_MODES = { 0: "Weekday/Weekend", 1: "7 day", 2: "24 hour", 3: "No schedule" };
const HEATMISER_MODE_ORDER = [1, 0, 2, 3];
const HEATMISER_SLOTS = { thermostat: 6, timer: 4 };

function heatmiserEscape(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

class HeatmiserEdgeScheduleCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.devices = [];
    this.unreadDevices = [];
    this.drafts = new Map();
    this.slotChanges = new Map();
    this.copyModes = new Map();
    this.copyDialog = null;
    this.invalid = new Set();
    this.busy = false;
    this.error = "";
    this.activeDevice = null;
    this.revision = 0;
    this.editing = null;
    this.linkDevice = null;
    this.linkWarning = "";
    this.lastLocation = null;
    this.onLocationChanged = () => {
      if (!this.readLinkedDevice()) return;
      this.applyLinkedDevice();
      if (!this.busy && !this.invalid.size) this.render();
    };
  }

  static getConfigForm() {
    return {
      schema: [
        { name: "title", selector: { text: {} } },
        { name: "device", required: true, selector: { device: { integration: "heatmiser_edge", multiple: true } } },
        { name: "single_device", selector: { boolean: {} } },
      ],
      computeLabel: (schema) => ({
        title: "Title",
        device: "Thermostats or timers (do not mix types)",
        single_device: "Edit one device at a time",
      })[schema.name],
    };
  }

  static getStubConfig() {
    return { device: [] };
  }

  setConfig(config) {
    const ids = typeof config.device === "string" ? [config.device] : (config.device ?? []);
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id)) {
      throw new Error("Select valid Heatmiser Edge devices.");
    }
    if (new Set(ids).size !== ids.length) throw new Error("Select each device only once.");
    this.config = { ...config, device: ids };
    this.revision++;
    this.activeDevice = ids[0];
    this.devices = [];
    this.unreadDevices = [];
    this.drafts.clear();
    this.slotChanges.clear();
    this.copyModes.clear();
    this.copyDialog = null;
    this.invalid.clear();
    this.editing = null;
    this.error = "";
    this.loadedConfig = null;
    this.lastLocation = null;
    this.readLinkedDevice();
    this.applyLinkedDevice();
    this.render();
    if (ids.length && this._hass && this.isConnected) this.load();
  }

  set hass(hass) {
    this._hass = hass;
    if (this.config?.device.length && !this.loadedConfig && !this.loading && this.isConnected) this.load();
    const selector = this.shadowRoot.querySelector("ha-selector");
    if (selector) selector.hass = hass;
  }

  connectedCallback() {
    window.addEventListener("location-changed", this.onLocationChanged);
    window.addEventListener("popstate", this.onLocationChanged);
    this.onLocationChanged();
    if (this.config?.device.length && this._hass && !this.loadedConfig && !this.loading) this.load();
    if (!this.refreshTimer) {
      this.refreshTimer = setInterval(() => {
        if (this._hass && this.config?.device.length && !this.loading && !this.busy) this.load(true);
      }, 30000);
    }
  }

  disconnectedCallback() {
    window.removeEventListener("location-changed", this.onLocationChanged);
    window.removeEventListener("popstate", this.onLocationChanged);
    this.lastLocation = null;
    clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }

  readLinkedDevice() {
    if (!this.config) return false;
    const location = window.location;
    const device = this.config.single_device
      ? new URLSearchParams(location.search).get("heatmiser_device") : null;
    const current = JSON.stringify([location.pathname, device]);
    if (this.lastLocation === current) return false;
    this.lastLocation = current;
    this.linkDevice = device;
    this.linkWarning = "";
    return true;
  }

  applyLinkedDevice() {
    if (this.linkDevice === null || this.busy || this.invalid.size || this.copyDialog) return false;
    if (!this.config.device.includes(this.linkDevice)) {
      this.linkWarning = "The linked device is not configured in this schedule card.";
      this.linkDevice = null;
    } else if (this.devices.some((device) => device.device === this.linkDevice)) {
      this.activeDevice = this.linkDevice;
      this.editing = null;
      this.linkDevice = null;
      this.linkWarning = "";
    } else if (this.loadedConfig) {
      this.linkWarning = "The linked device's schedule is not available yet.";
    }
    return true;
  }

  getCardSize() { return 8; }
  getGridOptions() { return { columns: 12, min_columns: 6, rows: 8 }; }

  async service(service, data, response = false) {
    return this._hass.callWS({
      type: "call_service", domain: "heatmiser_edge", service,
      service_data: data, ...(response ? { return_response: true } : {}),
    });
  }

  async load(background = false) {
    if (this.loading) {
      await this.loading;
      if (background) return;
    }
    if (!this.config?.device.length) return;
    const config = this.config;
    const revision = this.revision;
    let finish;
    this.loading = new Promise((resolve) => { finish = resolve; });
    try {
      const result = await this.service("get_schedules", { devices: config.device }, true);
      if (this.config !== config || this.revision !== revision) return;
      const devices = result.response?.devices;
      if (!Array.isArray(devices) || devices.length !== config.device.length ||
          devices.some((device, index) => device.device !== config.device[index] ||
            !((device.type === "thermostat" && Array.isArray(device.registers) && device.registers.length === 168) ||
              (device.type === "timer" && Array.isArray(device.registers) && device.registers.length === 112) ||
              (device.type === null && device.registers === null)))) {
        throw new Error("The integration returned an invalid schedule response.");
      }
      const preserve = this.busy || this.isDirty() || this.invalid.size > 0 || this.copyDialog;
      if (preserve) {
        for (const device of this.devices) {
          const current = devices.find((item) => item.device === device.device);
          if (current) Object.assign(device, {
            temperature: current.temperature, relay: current.relay,
            power: current.power, accessible: current.accessible, pending: current.pending,
          });
        }
        this.unreadDevices = devices.filter((device) => !this.devices.some((item) => item.device === device.device));
        this.updateStatuses();
      } else {
        this.devices = devices.filter((device) => Array.isArray(device.registers));
        this.unreadDevices = devices.filter((device) => device.registers === null);
        this.drafts = new Map(this.devices.map((device) => [device.device, device.registers.slice()]));
        this.slotChanges.clear();
        if (!this.devices.some((device) => device.device === this.activeDevice)) {
          this.activeDevice = this.devices[0]?.device ?? null;
        }
        this.loadedConfig = config;
        this.error = "";
        const previousDevice = this.activeDevice;
        const previousWarning = this.linkWarning;
        this.applyLinkedDevice();
        if (!background || !this.shadowRoot.activeElement ||
            previousDevice !== this.activeDevice || previousWarning !== this.linkWarning) this.render();
        else this.updateStatuses();
      }
    } catch (error) {
      if (this.config !== config || this.revision !== revision) return;
      this.error = `Unable to load cached schedules: ${error.message || error}`;
      this.render();
    } finally {
      this.loading = null;
      finish();
      if (this.config !== config && this.config?.device.length && this.isConnected) this.load();
    }
  }

  isDirty() {
    return this.copyModes.size > 0 || this.slotChanges.size > 0 || this.devices.some((device) => {
      const draft = this.drafts.get(device.device);
      return draft && draft.some((value, index) => value !== device.registers[index]);
    });
  }

  displayMode() {
    const devices = this.visibleDevices();
    return HEATMISER_MODE_ORDER.find((mode) => mode !== 3 &&
      devices.some((device) => (this.copyModes.get(device.device)?.mode ?? device.mode) === mode)) ?? 1;
  }

  selectMode(mode) {
    if (this.busy || this.invalid.size || !HEATMISER_MODE_ORDER.includes(mode)) return;
    for (const device of this.visibleDevices()) {
      if (device.mode === mode) this.copyModes.delete(device.device);
      else this.copyModes.set(device.device, { mode });
    }
    this.editing = null;
    this.render();
  }

  groups() {
    if (this.displayMode() === 2) return [["Every day", [1, 2, 3, 4, 5, 6, 0]]];
    if (this.displayMode() === 0) return [["Weekdays", [1, 2, 3, 4, 5]], ["Weekend", [6, 0]]];
    return HEATMISER_DAYS.map(([name, day]) => [name, [day]]);
  }

  statusHtml() {
    const showDevice = (device) => !this.config.single_device || device.device === this.activeDevice;
    const visible = this.devices.filter(showDevice);
    const unreadDevices = this.unreadDevices.filter(showDevice);
    const showMode = new Set(visible.map((device) => device.mode)).size > 1;
    const available = visible.map((device) => {
      const state = device.accessible === false ? "Unavailable" :
        device.type === "timer" ? `Output ${device.relay === 1 ? "on" : "off"}` :
          device.relay === 1 ? "Heating" : "Idle";
      const temperature = device.type === "thermostat" && Number.isFinite(device.temperature)
        ? ` · ${device.temperature.toFixed(1)} °C` : "";
      const mode = showMode ? ` · ${heatmiserEscape(HEATMISER_MODES[device.mode] ?? "Unknown mode")}` : "";
      const warning = device.power === 0 ? `<ha-alert alert-type="warning">${
        device.accessible === false ? "Power was off when last read." : "Power is off."
      }</ha-alert>` : "";
      return `<div class="device-status"><div class="status"><ha-icon icon="${device.type === "timer" ? "mdi:timer-outline" : "mdi:thermostat"}"></ha-icon>
        <span><strong>${heatmiserEscape(device.name)}</strong> · ${state}${temperature}${mode}${device.pending ? " · Write pending (lost on restart)" : ""}</span></div>${warning}</div>`;
    }).join("");
    const unread = unreadDevices.map((device) => `<div class="status">
      <ha-icon icon="mdi:alert-circle-outline"></ha-icon><span><strong>${heatmiserEscape(device.name)}</strong> · ${
        device.registers === null ? "Schedule unavailable (device not yet read)" : "Schedule available after edits are applied"
      }</span></div>`).join("");
    return available + unread;
  }

  updateStatuses() {
    const statuses = this.shadowRoot.querySelector("#statuses");
    if (statuses) statuses.innerHTML = this.statusHtml();
  }

  modeHtml() {
    const devices = this.visibleDevices();
    const effectiveMode = (device) => this.copyModes.get(device.device)?.mode ?? device.mode;
    const modes = HEATMISER_MODE_ORDER.filter((mode) => devices.some((device) => effectiveMode(device) === mode));
    const distinct = new Set(devices.map(effectiveMode));
    if (distinct.size < 2) {
      return devices.some((device) => effectiveMode(device) === 3)
        ? `<ha-alert alert-type="warning">Scheduling is disabled in the selected mode. Stored daily schedules are shown below.</ha-alert>` : "";
    }
    const counts = (mode) => devices.filter((device) => device.mode === mode).length;
    const recommended = modes.reduce((best, mode) => counts(mode) > counts(best) ? mode : best, modes[0]);
    return `<ha-alert alert-type="warning">Schedule modes differ. The most detailed view is shown; devices in a less detailed mode will not necessarily follow each displayed day. Changing modes does not change the stored daily schedules.</ha-alert>
      ${modes.length ? `<div class="align"><span>Align loaded devices:</span>${modes.map((mode) =>
        `<ha-button data-mode="${mode}" ${this.isDirty() || this.invalid.size ? "disabled" : ""}>${HEATMISER_MODES[mode]}${mode === recommended ? " (recommended)" : ""}</ha-button>`
      ).join("")}</div>` : ""}
      ${this.isDirty() || this.invalid.size ? "<p>Apply your edits before changing modes.</p>" : ""}`;
  }

  formatTime(values, offset) {
    const hour = values[offset], minute = values[offset + 1];
    if (hour === 24 && minute === 0) return "";
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }

  fieldHtml(label, type, value, attributes) {
    const tag = customElements.get("ha-input") ? "ha-input" : "input";
    const input = `<${tag} type="${type}" value="${heatmiserEscape(value)}" ${attributes}${tag === "ha-input" ? ` label="${label}"></ha-input>` : ">"}`;
    return tag === "ha-input" ? input : `<label>${label}${input}</label>`;
  }

  temperatureHtml(value, attributes, disabled) {
    const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (!ios) return this.fieldHtml("Temperature (°C)", "number", value / 10, `${attributes} min="5" max="35" step="0.1"`);
    const stored = value < 50 || value > 350 || value % 5 !== 0
      ? `<option value="${heatmiserEscape(value / 10)}" selected disabled>${heatmiserEscape(value / 10)} °C (stored)</option>` : "";
    const options = Array.from({ length: 61 }, (_, index) => 50 + index * 5).map((temperature) =>
      `<option value="${temperature / 10}" ${temperature === value ? "selected" : ""}>${(temperature / 10).toFixed(1)} °C</option>`
    ).join("");
    const select = `<select aria-label="Temperature (°C)" ${attributes}>${stored}${options}</select>`;
    if (!customElements.get("ha-picker-field")) return `<label>Temperature (°C)${select}</label>`;
    return `<div class="native-temperature"><ha-picker-field label="Temperature (°C)" value="${heatmiserEscape(value / 10)} °C" hide-clear-icon ${disabled} aria-hidden="true" inert></ha-picker-field>${select}</div>`;
  }

  visibleDevices() {
    return this.config.single_device
      ? this.devices.filter((device) => device.device === this.activeDevice) : this.devices;
  }

  dayValues(device, day) {
    const values = this.drafts.get(device.device);
    const thermostat = device.type === "thermostat";
    const start = day * (thermostat ? 24 : 16);
    return Array.from({ length: HEATMISER_SLOTS[device.type] }, (_, period) =>
      values.slice(start + period * 4, start + period * 4 + (thermostat ? 3 : 4))).flat();
  }

  minutes(values, offset) {
    const time = this.formatTime(values, offset);
    return time ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)) : null;
  }

  segments(device, day) {
    const values = this.drafts.get(device.device);
    if (device.type === "timer") {
      const ranges = [];
      const addRanges = (sourceDay, previous) => {
        for (let period = 0; period < HEATMISER_SLOTS.timer; period++) {
          const offset = sourceDay * 16 + period * 4;
          const on = this.minutes(values, offset), off = this.minutes(values, offset + 2);
          if (on === null || off === null || on === off) continue;
          if (previous) {
            if (off < on) ranges.push([0, off]);
          } else if (off < on) {
            ranges.push([on, 1440]);
          } else {
            ranges.push([on, off]);
          }
        }
      };
      addRanges((day + 6) % 7, true);
      addRanges(day, false);
      ranges.sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const [start, end] of ranges) {
        if (merged.length && start <= merged[merged.length - 1][1]) {
          merged[merged.length - 1][1] = Math.max(end, merged[merged.length - 1][1]);
        } else merged.push([start, end]);
      }
      const segments = [];
      let cursor = 0;
      for (const [start, end] of merged) {
        if (start > cursor) segments.push({ start: cursor, end: start, value: false });
        if (end > start) segments.push({ start, end, value: true });
        cursor = end;
      }
      if (cursor < 1440) segments.push({ start: cursor, end: 1440, value: false });
      return segments;
    }

    let previous = null;
    for (let ago = 1; ago <= 7 && previous === null; ago++) {
      const offset = ((day - ago + 7) % 7) * 24;
      const slots = Array.from({ length: HEATMISER_SLOTS.thermostat }, (_, period) => {
        const index = offset + period * 4;
        return { time: this.minutes(values, index), value: values[index + 2] };
      }).filter((slot) => slot.time !== null).sort((a, b) => a.time - b.time);
      if (slots.length) previous = slots[slots.length - 1].value;
    }
    const events = Array.from({ length: HEATMISER_SLOTS.thermostat }, (_, period) => {
      const offset = day * 24 + period * 4;
      return { time: this.minutes(values, offset), value: values[offset + 2] };
    }).filter((slot) => slot.time !== null).sort((a, b) => a.time - b.time);
    const segments = [];
    let cursor = 0, current = previous;
    for (const event of events) {
      if (event.time > cursor) segments.push({ start: cursor, end: event.time, value: current });
      cursor = event.time;
      current = event.value;
    }
    if (cursor < 1440) segments.push({ start: cursor, end: 1440, value: current });
    return segments;
  }

  variants(days) {
    const variants = new Map();
    for (const device of this.visibleDevices()) {
      const segments = this.segments(device, days[0]);
      const key = JSON.stringify([this.dayValues(device, days[0]), segments]);
      if (!variants.has(key)) variants.set(key, { devices: [], segments });
      variants.get(key).devices.push(device);
    }
    return [...variants.values()].sort((a, b) => b.devices.length - a.devices.length);
  }

  initials(name) {
    return name.trim().split(/\s+/).filter(Boolean).map((word) => Array.from(word)[0]).join("").toUpperCase() || "?";
  }

  hasDiscrepancies() {
    if (this.config.single_device || this.devices.length < 2) return false;
    return HEATMISER_DAYS.some(([, day]) => {
      const first = JSON.stringify(this.dayValues(this.devices[0], day));
      return this.devices.slice(1).some((device) => JSON.stringify(this.dayValues(device, day)) !== first);
    });
  }

  hasGroupedDayDifferences(days) {
    return this.visibleDevices().some((device) => days.slice(1).some((day) =>
      JSON.stringify(this.dayValues(device, day)) !== JSON.stringify(this.dayValues(device, days[0]))));
  }

  hasInvalidTimes(days) {
    return this.visibleDevices().some((device) => days.some((day) => {
      const values = this.drafts.get(device.device);
      const timer = device.type === "timer";
      const start = day * (timer ? 16 : 24);
      return Array.from({ length: HEATMISER_SLOTS[device.type] }, (_, period) => start + period * 4).some((offset) =>
        this.formatTime(values, offset) === null || (timer && this.formatTime(values, offset + 2) === null));
    }));
  }

  nowPosition(days) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: this._hass?.config?.time_zone,
      weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date());
    const part = (type) => parts.find((item) => item.type === type)?.value;
    const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(part("weekday"));
    return days.includes(day) ? (Number(part("hour")) * 60 + Number(part("minute"))) / 14.4 : null;
  }

  synchronise() {
    if (this.busy || this.invalid.size || !this.hasDiscrepancies()) return;
    if (!window.confirm("Synchronise all stored days using the most common schedule for each day? Only the draft changes until you press Apply. Schedule modes will not change.")) return;
    const thermostat = this.devices[0].type === "thermostat";
    const daySize = thermostat ? 24 : 16;
    const fields = thermostat ? 3 : 4;
    for (const [, day] of HEATMISER_DAYS) {
      const groups = new Map();
      for (const device of this.devices) {
        const key = JSON.stringify(this.dayValues(device, day));
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(device);
      }
      const winner = [...groups.values()].sort((a, b) => b.length - a.length)[0][0];
      const source = this.drafts.get(winner.device).slice();
      const slots = this.activeSlots(winner, day);
      for (const device of this.devices) {
        const target = this.drafts.get(device.device);
        let changed = false;
        for (let period = 0; period < HEATMISER_SLOTS[device.type]; period++) {
          const offset = day * daySize + period * 4;
          const slot = slots[period] ?? (thermostat ? [24, 0, source[offset + 2]] : [24, 0, 24, 0]);
          for (let field = 0; field < fields; field++) {
            if (target[offset + field] !== slot[field]) changed = true;
            target[offset + field] = slot[field];
          }
        }
        if (changed) this.markSlotChange(device, day);
      }
    }
    this.editing = null;
    this.render();
  }

  copyTargets(source) {
    return this.devices.filter((device) => device.device !== source.device && device.type === source.type);
  }

  openCopy() {
    const source = this.visibleDevices()[0];
    if (!this.config.single_device || !source || this.busy || this.invalid.size ||
        this.copyModes.size || !this.copyTargets(source).length) return;
    this.copyDialog = { source: source.device, days: new Set(), targets: new Set() };
    this.render();
  }

  copyWarningHtml() {
    if (!this.copyDialog) return "";
    const source = this.devices.find((device) => device.device === this.copyDialog.source);
    if (!source) return "";
    const targets = this.copyTargets(source).filter((device) => this.copyDialog.targets.has(device.device));
    const changedModes = targets.filter((device) => device.mode !== source.mode);
    const days = this.groups().filter(([, group]) => this.copyDialog.days.has(group[0])).flatMap(([, group]) => group);
    const overwritten = targets.filter((device) => days.some((day) => {
      const size = device.type === "thermostat" ? 24 : 16;
      const start = day * size;
      return this.slotChanges.get(device.device)?.has(day) ||
        this.drafts.get(device.device).slice(start, start + size)
          .some((value, index) => value !== device.registers[start + index]);
    }));
    return `${changedModes.length ? `<ha-alert alert-type="warning">Schedule mode will be overwritten with ${heatmiserEscape(HEATMISER_MODES[source.mode] ?? "Unknown mode")} for: ${changedModes.map((device) => heatmiserEscape(device.name)).join(", ")}. Unselected days remain unchanged. Mode changes happen immediately on Apply and may partially succeed.</ha-alert>` : ""}
      ${overwritten.length ? `<ha-alert alert-type="warning">Existing draft edits on selected days will be overwritten for: ${overwritten.map((device) => heatmiserEscape(device.name)).join(", ")}.</ha-alert>` : ""}`;
  }

  copyDialogHtml() {
    if (!this.copyDialog) return "";
    const source = this.devices.find((device) => device.device === this.copyDialog.source);
    if (!source) return "";
    const groups = this.groups();
    return `<dialog id="copy-dialog" aria-labelledby="copy-title">
      <h2 id="copy-title">Copy schedule from ${heatmiserEscape(source.name)}</h2>
      <p>Select days and ${source.type === "timer" ? "timers" : "thermostats"}. Changes remain drafts until Apply.</p>
      <fieldset><legend>Days</legend>${groups.map(([name, days]) => {
        const bars = this.segments(source, days[0]).map(({ start, end, value }) => {
          const color = source.type === "timer" ? (value ? "timer-on" : "timer-off") :
            value === null ? "unknown" : value < 150 ? "cold" : value < 190 ? "cool" : value < 230 ? "warm" : "hot";
          return `<span class="segment ${color}" style="width:${(end - start) / 14.4}%"></span>`;
        }).join("");
        return `<label class="copy-day"><input type="checkbox" data-copy-day="${days[0]}" ${this.copyDialog.days.has(days[0]) ? "checked" : ""}><span>${heatmiserEscape(name)}</span><span class="copy-preview" aria-hidden="true">${bars}</span></label>
          ${this.hasGroupedDayDifferences(days) ? `<div class="group-warning">Stored days differ; the preview shows ${HEATMISER_DAYS.find(([, day]) => day === days[0])[0]}. Each stored day is copied separately.</div>` : ""}`;
      }).join("")}</fieldset>
      <fieldset><legend>Copy to</legend>${this.copyTargets(source).map((device) =>
        `<label class="copy-target"><input type="checkbox" data-copy-target="${heatmiserEscape(device.device)}" ${this.copyDialog.targets.has(device.device) ? "checked" : ""}>${heatmiserEscape(device.name)}</label>`
      ).join("")}</fieldset>
      <div id="copy-warnings" role="status">${this.copyWarningHtml()}</div>
      <div class="copy-actions"><ha-button id="copy-cancel" appearance="plain">Cancel</ha-button><ha-button id="copy-confirm" ${this.copyDialog.days.size && this.copyDialog.targets.size ? "" : "disabled"}>Copy to draft</ha-button></div>
    </dialog>`;
  }

  copySchedule() {
    const selection = this.copyDialog;
    const source = this.devices.find((device) => device.device === selection?.source);
    if (!source || this.busy || this.invalid.size || this.copyModes.size) return;
    const groups = this.groups().filter(([, days]) => selection.days.has(days[0]));
    const targets = this.copyTargets(source).filter((device) => selection.targets.has(device.device));
    if (!groups.length || !targets.length) return;
    for (const target of targets) {
      const draft = this.drafts.get(target.device);
      const thermostat = source.type === "thermostat";
      const size = thermostat ? 24 : 16;
      for (const [, days] of groups) for (const day of days) {
        const slots = this.activeSlots(source, day);
        for (let period = 0; period < HEATMISER_SLOTS[source.type]; period++) {
          const offset = day * size + period * 4;
          const slot = slots[period] ?? (thermostat ? [24, 0] : [24, 0, 24, 0]);
          slot.forEach((value, field) => { draft[offset + field] = value; });
        }
        this.markSlotChange(target, day);
      }
      if (target.mode !== source.mode) this.copyModes.set(target.device, { mode: source.mode, source: source.device });
    }
    this.copyDialog = null;
    this.editing = null;
    this.render();
  }

  activeSlots(device, day) {
    const values = this.drafts.get(device.device);
    const start = day * (device.type === "thermostat" ? 24 : 16);
    return Array.from({ length: HEATMISER_SLOTS[device.type] }, (_, period) => start + period * 4)
      .filter((offset) => this.formatTime(values, offset) !== "")
      .map((offset) => values.slice(offset, offset + (device.type === "thermostat" ? 3 : 4)));
  }

  markSlotChange(device, day) {
    if (!this.slotChanges.has(device.device)) this.slotChanges.set(device.device, new Set());
    this.slotChanges.get(device.device).add(day);
  }

  changeSlots(days, index, adding) {
    if (this.busy || this.invalid.size) return;
    const devices = this.visibleDevices();
    const targets = devices.flatMap((device) => days.map((day) => ({
      device, day, slots: this.activeSlots(device, day),
    })));
    if (targets.some(({ device, slots }) => adding
      ? slots.length >= HEATMISER_SLOTS[device.type] : index >= slots.length)) return;
    for (const { device, day, slots } of targets) {
      if (adding) {
        const neighbour = slots[Math.min(index, slots.length - 1)];
        const time = neighbour && this.formatTime(neighbour, 0) ? neighbour.slice(0, 2) : [0, 0];
        const temperature = Number.isInteger(neighbour?.[2]) && neighbour[2] >= 50 && neighbour[2] <= 350
          ? neighbour[2] : 200;
        const slot = device.type === "thermostat"
          ? [...time, temperature] : [...time, ...time];
        slots.splice(Math.min(index, slots.length), 0, slot);
      } else {
        slots.splice(index, 1);
      }
      const draft = this.drafts.get(device.device);
      const start = day * (device.type === "thermostat" ? 24 : 16);
      for (let period = 0; period < HEATMISER_SLOTS[device.type]; period++) {
        const offset = start + period * 4;
        const slot = slots[period] ?? (device.type === "thermostat" ? [24, 0] : [24, 0, 24, 0]);
        slot.forEach((value, field) => { draft[offset + field] = value; });
      }
      this.markSlotChange(device, day);
    }
    this.render();
  }

  barsHtml(days) {
    const variants = this.variants(days);
    const multiple = variants.length > 1;
    const now = this.nowPosition(days);
    return variants.map(({ devices, segments }) => {
      const label = devices.map((device) => device.name).join(", ");
      const thermostat = devices[0].type === "thermostat";
      const descriptions = [];
      const bars = segments.map(({ start, end, value }) => {
        let text, color;
        if (!thermostat) {
          text = value ? "On" : "Off";
          color = value ? "timer-on" : "timer-off";
        } else if (value === null) {
          text = "—";
          color = "unknown";
        } else {
          text = `${value / 10}°`;
          color = value < 150 ? "cold" : value < 190 ? "cool" : value < 230 ? "warm" : "hot";
        }
        const time = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
        const description = `${time(start)}–${time(end)} ${text}`;
        descriptions.push(description);
        return `<span class="segment ${color}" style="width:${(end - start) / 14.4}%" title="${heatmiserEscape(description)}"><span>${heatmiserEscape(text)}</span></span>`;
      }).join("");
      return `<div class="bar-row${multiple ? " has-initials" : ""}">
        ${multiple ? `<span class="initials" title="${heatmiserEscape(label)}" aria-label="${heatmiserEscape(label)}">${heatmiserEscape(devices.map((device) => this.initials(device.name)).join(", "))}</span>` : ""}
        <button type="button" class="timeline" data-edit-day="${days[0]}" data-reference="${heatmiserEscape(devices[0].device)}" aria-label="Edit schedule: ${heatmiserEscape(label)}. ${heatmiserEscape(descriptions.join("; "))}">${bars}${now === null ? "" : `<span class="now" style="left:${now}%" title="Current time" aria-hidden="true"></span>`}</button>
      </div>`;
    }).join("");
  }

  editorHtml(days) {
    if (!this.editing || this.editing.day !== days[0]) return "";
    const device = this.devices.find((item) => item.device === this.editing.device);
    if (!device || !this.visibleDevices().includes(device)) return "";
    const thermostat = device.type === "thermostat";
    const differs = this.hasGroupedDayDifferences(days);
    const groupEdit = !this.config.single_device && this.devices.length > 1;
    const targets = this.visibleDevices().flatMap((item) => days.map((day) => {
      const count = this.activeSlots(item, day).length;
      const values = this.drafts.get(item.device);
      const start = day * (item.type === "thermostat" ? 24 : 16);
      const hasGaps = Array.from({ length: count }, (_, period) => start + period * 4)
        .some((offset) => this.formatTime(values, offset) === "");
      return { count, hasGaps };
    }));
    const slots = this.activeSlots(device, days[0]);
    const canAdd = targets.every(({ count }) => count < HEATMISER_SLOTS[device.type]);
    const countsDiffer = targets.some(({ count }) => count !== slots.length);
    const hasGaps = targets.some((target) => target.hasGaps);
    return `<div class="editor">
      <p>${groupEdit ? `Editing all ${this.devices.length} devices. Field edits and period changes apply to all. Values shown are from ${heatmiserEscape(device.name)}.` :
        `Editing ${heatmiserEscape(device.name)}`}</p>
      ${differs ? `<ha-alert alert-type="warning">Stored days in this group differ. An edited field changes for all days in the group.</ha-alert>` : ""}
      ${countsDiffer ? `<ha-alert alert-type="warning">Period counts differ. Fields and removal are available only where the period exists on every selected day and device.</ha-alert>` : ""}
      ${hasGaps ? `<ha-alert alert-type="warning">Stored periods contain gaps. Add or remove a period to make them adjacent before editing fields.</ha-alert>` : ""}
      ${slots.map((slot, period) => {
        const exists = targets.every(({ count }) => period < count);
        const enabled = exists && !hasGaps;
        const disabled = enabled ? "" : " disabled";
        const attrs = `data-device="${heatmiserEscape(device.device)}" data-days="${days.join(",")}" data-period="${period}"`;
        return `<div class="slot-actions${period === 0 ? " leading" : ""}"><ha-icon-button class="slot-add" data-slot-add="${period}" data-days="${days.join(",")}" ${canAdd ? "" : "disabled"} label="Add period before ${period + 1}" title="Add period before ${period + 1}"><ha-icon icon="mdi:arrow-left"></ha-icon></ha-icon-button></div>
        <div class="period"><span>Period ${period + 1}</span>
          ${this.fieldHtml(thermostat ? "Start" : "On", "time", this.formatTime(slot, 0) ?? "", `${attrs} data-field="start"${disabled}`)}
          ${thermostat
            ? this.temperatureHtml(slot[2], `${attrs} data-field="temperature"${disabled}`, disabled)
            : this.fieldHtml("Off", "time", this.formatTime(slot, 2) ?? "", `${attrs} data-field="end"${disabled}`)}
          <ha-icon-button class="slot-remove" data-slot-remove="${period}" data-days="${days.join(",")}" ${exists ? "" : "disabled"} label="Remove period ${period + 1}" title="Remove period ${period + 1}"><ha-icon icon="mdi:arrow-right"></ha-icon></ha-icon-button>
        </div>`;
      }).join("")}
      <div class="slot-actions trailing${slots.length ? "" : " leading"}"><ha-icon-button class="slot-add" data-slot-add="${slots.length}" data-days="${days.join(",")}" ${canAdd ? "" : "disabled"} label="Add period" title="Add period"><ha-icon icon="mdi:arrow-left"></ha-icon></ha-icon-button></div>
    </div>`;
  }

  daysHtml() {
    return this.groups().map(([name, days]) => `<section class="day">
      <div class="day-heading"><strong>${name}</strong><ha-button data-edit-day="${days[0]}" data-reference="${heatmiserEscape(this.variants(days)[0].devices[0].device)}" appearance="plain" size="s">Edit</ha-button></div>
      <div class="bars" data-bar-day="${days[0]}">${this.barsHtml(days)}</div>
      <div class="scale${this.variants(days).length > 1 ? " has-initials" : ""}"><div class="ticks"></div><div class="labels">${Array.from({ length: 9 }, (_, i) => `<span>${i * 3}</span>`).join("")}</div></div>
      <div class="group-warning grouped-warning" ${this.hasGroupedDayDifferences(days) ? "" : "hidden"}>Stored days in this group differ; the bar shows ${HEATMISER_DAYS.find(([, day]) => day === days[0])[0]}.</div>
      <div class="group-warning invalid-warning" ${this.hasInvalidTimes(days) ? "" : "hidden"}>Some stored times are invalid and are not shown in the timeline. Edit the affected schedule to correct them.</div>
      ${this.editorHtml(days)}
    </section>`).join("");
  }

  bindEditButtons(root = this.shadowRoot) {
    root.querySelectorAll("[data-edit-day]").forEach((button) => button.addEventListener("click", () => {
      if (this.busy || this.invalid.size) return;
      const day = Number(button.dataset.editDay), device = button.dataset.reference;
      this.editing = this.editing?.day === day && this.editing.device === device ? null : { day, device };
      this.render();
    }));
  }

  refreshBars() {
    for (const [, days] of this.groups()) {
      const bars = this.shadowRoot.querySelector(`[data-bar-day="${days[0]}"]`);
      if (bars) {
        bars.innerHTML = this.barsHtml(days);
        this.bindEditButtons(bars);
        const heading = bars.parentElement.querySelector(".day-heading [data-reference]");
        if (heading) heading.dataset.reference = this.variants(days)[0].devices[0].device;
        const scale = bars.parentElement.querySelector(".scale");
        if (scale) scale.classList.toggle("has-initials", this.variants(days).length > 1);
        bars.parentElement.querySelector(".grouped-warning").hidden = !this.hasGroupedDayDifferences(days);
        bars.parentElement.querySelector(".invalid-warning").hidden = !this.hasInvalidTimes(days);
      }
    }
  }

  render() {
    if (!this.config) return;
    const title = heatmiserEscape(this.config.title || "Heatmiser schedule");
    const haSelector = Boolean(customElements.get("ha-selector"));
    const deviceSelector = haSelector ? `<ha-selector id="device-selector" label="Device"></ha-selector>` :
      `<label>Device <select id="device-selector">${this.devices.map((device) =>
        `<option value="${heatmiserEscape(device.device)}" ${device.device === this.activeDevice ? "selected" : ""}>${heatmiserEscape(device.name)}</option>`
      ).join("")}</select></label>`;
    const modes = new Set(this.visibleDevices().map((device) => this.copyModes.get(device.device)?.mode ?? device.mode));
    const selectedMode = modes.size === 1 ? [...modes][0] : null;
    const modeLabel = selectedMode === null ? "Mixed modes" : (HEATMISER_MODES[selectedMode] ?? "Unknown mode");
    const modeScope = !this.config.single_device && this.devices.length > 1 ? " (all loaded devices)" : "";
    const haDropdown = Boolean(customElements.get("ha-dropdown") && customElements.get("ha-dropdown-item"));
    const modeSelector = haDropdown ? `<ha-dropdown id="mode-menu" placement="bottom-start">
      <ha-button id="schedule-mode" slot="trigger" appearance="plain" size="s" aria-label="Schedule mode${modeScope}: ${heatmiserEscape(modeLabel)}" ${this.busy || this.invalid.size ? "disabled" : ""}>
        Schedule mode: ${heatmiserEscape(modeLabel)}<ha-icon slot="end" icon="mdi:menu-down"></ha-icon>
      </ha-button>
      ${HEATMISER_MODE_ORDER.map((mode) => `<ha-dropdown-item value="${mode}" ${mode === selectedMode ? "selected" : ""}>${HEATMISER_MODES[mode]}</ha-dropdown-item>`).join("")}
    </ha-dropdown>` : `<label class="mode-selector">Schedule mode${modeScope}
      <select id="schedule-mode" ${this.busy || this.invalid.size ? "disabled" : ""}>
        ${selectedMode === null ? `<option value="" selected disabled>Mixed modes</option>` : ""}
        ${HEATMISER_MODE_ORDER.map((mode) => `<option value="${mode}" ${mode === selectedMode ? "selected" : ""}>${HEATMISER_MODES[mode]}</option>`).join("")}
      </select>
    </label>`;
    this.shadowRoot.innerHTML = `<style>
      .schedule-header { position: var(--heatmiser-schedule-header-position, static); top: 0; z-index: 1;
        display: flex; align-items: center; gap: 12px;
        background: var(--ha-card-background, var(--card-background-color, var(--primary-background-color, white)));
        padding: var(--ha-space-5, 20px) var(--ha-space-4, 16px) var(--ha-space-6, 24px); }
      .schedule-header h1 { flex: 1; min-width: 0; margin: 0; overflow-wrap: anywhere;
        color: var(--ha-card-header-color, var(--primary-text-color));
        font-family: var(--ha-card-header-font-family, inherit);
        font-size: var(--ha-card-header-font-size, var(--ha-font-size-2xl, 24px));
        line-height: var(--ha-line-height-condensed, 1.2);
        font-weight: var(--ha-font-weight-normal, 400); letter-spacing: -.012em; }
      .header-actions { display: flex; align-items: center; gap: 8px; flex: none; }
      .content { --initials-width: 4.5rem; padding: 0 16px 16px; min-width: 0; }
      #statuses { display: flex; flex-wrap: wrap; gap: 12px; margin: 12px 0; }
      .device-status { max-width: 100%; min-width: 0; }
      .device-status ha-alert { margin: 8px 0 0; }
      .status { display: flex; gap: 8px; align-items: center; padding: 8px; max-width: 100%; min-width: 0; box-sizing: border-box; overflow-wrap: anywhere; border-radius: 8px; background: var(--secondary-background-color); }
      .align { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 12px 0; }
      .day { margin: 18px 0; }
      .day-heading { display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px; }
      .bar-row { display: flex; align-items: center; gap: 8px; margin: 4px 0; }
      .initials { width: var(--initials-width); flex: 0 0 var(--initials-width); font-size: 0.8em; color: var(--secondary-text-color); overflow-wrap: anywhere; }
      .timeline { position: relative; display: flex; flex: 1 1 0%; width: 100%; height: 38px; min-width: 0; padding: 0; border: 0; border-radius: 4px; overflow: hidden; cursor: pointer; background: var(--secondary-background-color); }
      .timeline:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
      .now { position: absolute; top: 0; bottom: 0; width: 3px; background: var(--error-color, #ff1b1b); box-shadow: 0 0 2px #fff; pointer-events: none; }
      .segment { box-sizing: border-box; height: 100%; min-width: 0; display: flex; align-items: center; justify-content: center; border-right: 1px solid rgba(255,255,255,.8); font-weight: 600; color: white; font-size: .85rem; overflow: hidden; }
      .segment:last-child { border-right: 0; }
      .segment span { overflow: hidden; white-space: nowrap; text-overflow: clip; }
      .cold { background: #1c5eaf; } .cool { background: #00b3c5; }
      .warm, .timer-on { background: #ffbd00; color: #242424; } .hot { background: #e83232; }
      .timer-off, .unknown { background: var(--disabled-color, #777); }
      .scale { color: var(--secondary-text-color); font-size: .7rem; }
      .scale.has-initials { margin-left: calc(var(--initials-width) + 8px); }
      .ticks { height: 10px; background: repeating-linear-gradient(to right, var(--secondary-text-color) 0 1px, transparent 1px calc(100% / 96)); opacity: .65; }
      .labels { display: flex; justify-content: space-between; }
      .group-warning { font-size: .8rem; color: var(--warning-color, #b45f06); margin-top: 6px; }
      .group-warning[hidden] { display: none; }
      .editor { margin: 12px 0; padding: 12px; border-radius: 8px; background: var(--secondary-background-color); }
      .editor p { margin: 0 0 8px; color: var(--secondary-text-color); }
      .period { display: grid; grid-template-columns: 70px minmax(0, 1fr) minmax(0, 1fr) 28px; align-items: center; gap: 8px; min-height: 56px; }
      .slot-actions { display: flex; justify-content: flex-end; align-items: center; position: relative; z-index: 1; height: 0; }
      .slot-actions.leading { margin-top: 14px; }
      .slot-actions.trailing { margin-bottom: 14px; }
      .slot-add, .slot-remove { --ha-icon-button-size: 24px; --ha-icon-button-border: 2px solid currentColor;
        --ha-icon-button-border-radius: 6px; --ha-icon-button-background: color-mix(in srgb, currentColor 14%, transparent); --mdc-icon-size: 18px; }
      .slot-add { color: color-mix(in srgb, var(--success-color, #2e7d32) 65%, var(--primary-text-color, #222)); }
      .slot-remove { color: color-mix(in srgb, var(--error-color, #db4437) 65%, var(--primary-text-color, #222)); }
      .slot-add[disabled], .slot-remove[disabled] { color: var(--disabled-text-color, #777); }
      ha-input, .period label, .period input, .period select, .native-temperature { min-width: 0; width: 100%; box-sizing: border-box; }
      .period label { display: grid; gap: 4px; font-size: 0.9em; }
      .period input, .period select { color: var(--primary-text-color); background: var(--secondary-background-color); border: 1px solid var(--divider-color); border-radius: 4px; padding: 8px; }
      .native-temperature { position: relative; padding-bottom: var(--ha-input-padding-bottom, var(--ha-space-2, 8px)); }
      .native-temperature ha-picker-field { display: block; pointer-events: none; }
      .native-temperature select { position: absolute; top: 0; left: 0; right: 0;
        bottom: var(--ha-input-padding-bottom, var(--ha-space-2, 8px)); height: auto; opacity: 0; cursor: pointer; }
      .native-temperature:focus-within ha-picker-field { outline: 2px solid var(--primary-color); outline-offset: 2px; }
      ha-selector { display: block; margin: 12px 0; }
      .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
      .mode-selector { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: .9em; color: var(--secondary-text-color); }
      .mode-selector select { color: var(--primary-text-color); background: var(--secondary-background-color);
        border: 1px solid var(--divider-color); border-radius: 4px; padding: 8px; }
      ha-alert { display: block; margin: 12px 0; }
      #synchronise[hidden] { display: none; }
      #copy-dialog { box-sizing: border-box; width: min(560px, calc(100vw - 32px)); max-height: min(90dvh, 800px);
        padding: 20px; border: 0; border-radius: 12px; color: var(--primary-text-color);
        background: var(--card-background-color, var(--primary-background-color)); box-shadow: var(--ha-card-box-shadow); }
      #copy-dialog::backdrop { background: rgba(0, 0, 0, .55); }
      #copy-dialog h2 { margin: 0; font-size: 1.25rem; }
      #copy-dialog p { color: var(--secondary-text-color); }
      #copy-dialog fieldset { border: 1px solid var(--divider-color); border-radius: 8px; margin: 12px 0; }
      .copy-day, .copy-target { display: flex; align-items: center; gap: 8px; min-height: 32px; }
      .copy-day > span:first-of-type { min-width: 90px; }
      .copy-preview { display: flex; flex: 1; min-width: 0; height: 8px; overflow: hidden; border-radius: 3px; }
      .copy-preview .segment { border-right: 0; }
      .copy-actions { display: flex; justify-content: flex-end; gap: 8px; }
      @media (max-width: 420px) {
        .content { --initials-width: 3.2rem; }
        .editor { --period-label-height: 20px; }
        .period { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 28px; }
        .period > span { grid-column: 1 / -1; line-height: var(--period-label-height); }
        .slot-actions { transform: translateY(calc((var(--period-label-height) + 8px) / 2)); }
        .slot-actions.trailing { margin-bottom: 16px; }
      }
    </style><ha-card>
      <div class="schedule-header"><h1>${title}</h1><div class="header-actions">
        ${this.devices.length ? `<ha-button id="apply" ${this.busy || !this.isDirty() || this.invalid.size ? "disabled" : ""}>Apply</ha-button>` : ""}
        <slot name="header-actions"></slot>
      </div></div><div class="content">
      ${this.error ? `<ha-alert alert-type="error">${heatmiserEscape(this.error)}</ha-alert>` : ""}
      ${this.linkWarning ? `<ha-alert alert-type="warning">${heatmiserEscape(this.linkWarning)}</ha-alert>` : ""}
      ${this.unreadDevices.length ? `<ha-alert alert-type="warning">Devices without a loaded schedule are excluded from editing, synchronisation and mode alignment.</ha-alert>` : ""}
      ${this.copyModes.size ? `<ha-alert alert-type="warning">On Apply, schedule modes will change for: ${[...this.copyModes.keys()].map((id) => heatmiserEscape(this.devices.find((device) => device.device === id)?.name ?? id)).join(", ")}. Mode changes may partially succeed if an error occurs.</ha-alert>` : ""}
      <span id="edit-state" role="status">${this.invalid.size ? "Correct invalid values before applying." : this.isDirty() ? "Unsaved changes" : ""}</span>
      ${!this.devices.length ? `<div id="statuses">${this.statusHtml()}</div><p>${!this.config.device.length ? "Select Heatmiser Edge devices in the card editor." : this.loadedConfig ? "No cached schedules are available yet." : "Loading cached schedules…"}</p>` : `
        ${this.config.single_device && this.devices.length > 1 ? deviceSelector : ""}
        <div id="statuses">${this.statusHtml()}</div>
        <div class="toolbar">${modeSelector}
        ${this.config.single_device && this.visibleDevices()[0] && this.copyTargets(this.visibleDevices()[0]).length ? `<ha-button id="copy" ${this.busy || this.invalid.size || this.copyModes.size ? "disabled" : ""}>Copy schedule to other devices</ha-button>${this.copyModes.size ? "<p>Apply the pending mode changes before making another copy.</p>" : ""}` : ""}
        ${!this.config.single_device && this.devices.length > 1 ? `<ha-button id="synchronise" ${!this.hasDiscrepancies() ? "hidden" : ""} ${this.busy || this.invalid.size ? "disabled" : ""}>Synchronise across the group</ha-button>` : ""}
        </div>
        ${this.modeHtml()}
        <div class="days">${this.daysHtml()}</div>
      `}
    </div>${this.copyDialogHtml()}</ha-card>`;
    const selector = this.shadowRoot.querySelector("#device-selector");
    if (selector) {
      if (haSelector) {
        selector.hass = this._hass;
        selector.selector = { select: { mode: "dropdown", options: this.devices.map((device) => ({ value: device.device, label: device.name })) } };
        selector.value = this.activeDevice;
      }
      selector.addEventListener(haSelector ? "value-changed" : "change", (event) => {
        const value = haSelector ? event.detail.value : selector.value;
        if (value && value !== this.activeDevice) {
          if (this.invalid.size) {
            selector.value = this.activeDevice;
            return;
          }
          this.activeDevice = value;
          this.linkDevice = null;
          this.linkWarning = "";
          this.editing = null;
          this.render();
        }
      });
    }
    const modeControl = this.shadowRoot.querySelector(haDropdown ? "#mode-menu" : "#schedule-mode");
    modeControl?.addEventListener(haDropdown ? "wa-select" : "change", (event) =>
      this.selectMode(Number(haDropdown ? event.detail.item.value : modeControl.value)));
    this.shadowRoot.querySelectorAll("[data-field]").forEach((field) => {
      field.addEventListener("input", () => this.updateField(field));
      field.addEventListener("change", () => this.updateField(field));
    });
    this.shadowRoot.querySelectorAll("[data-slot-add], [data-slot-remove]").forEach((button) =>
      button.addEventListener("click", () => this.changeSlots(
        button.dataset.days.split(",").map(Number),
        Number(button.dataset.slotAdd ?? button.dataset.slotRemove),
        button.dataset.slotAdd !== undefined,
      )));
    this.shadowRoot.querySelector("#apply")?.addEventListener("click", () => this.apply());
    this.shadowRoot.querySelector("#copy")?.addEventListener("click", () => this.openCopy());
    const dialog = this.shadowRoot.querySelector("#copy-dialog");
    if (dialog) {
      const close = () => {
        this.copyDialog = null;
        this.applyLinkedDevice();
        this.render();
      };
      dialog.addEventListener("cancel", (event) => { event.preventDefault(); close(); });
      this.shadowRoot.querySelector("#copy-cancel").addEventListener("click", close);
      this.shadowRoot.querySelector("#copy-confirm").addEventListener("click", () => this.copySchedule());
      dialog.querySelectorAll("[data-copy-day], [data-copy-target]").forEach((checkbox) =>
        checkbox.addEventListener("change", () => {
          const isDay = checkbox.dataset.copyDay !== undefined;
          const set = isDay ? this.copyDialog.days : this.copyDialog.targets;
          const value = isDay ? Number(checkbox.dataset.copyDay) : checkbox.dataset.copyTarget;
          if (checkbox.checked) set.add(value); else set.delete(value);
          this.shadowRoot.querySelector("#copy-warnings").innerHTML = this.copyWarningHtml();
          this.shadowRoot.querySelector("#copy-confirm").disabled = !this.copyDialog.days.size || !this.copyDialog.targets.size;
        }));
      dialog.showModal();
    }
    this.shadowRoot.querySelector("#synchronise")?.addEventListener("click", () => this.synchronise());
    this.bindEditButtons();
    this.shadowRoot.querySelectorAll("[data-mode]").forEach((button) =>
      button.addEventListener("click", () => this.align(Number(button.dataset.mode))));
  }

  updateField(field) {
    const hadInvalid = this.invalid.size > 0;
    const { device: id, days, period, field: kind } = field.dataset;
    const devices = this.config.single_device ? this.devices.filter((item) => item.device === id) : this.devices;
    const key = `${id}:${days}:${period}:${kind}`;
    let values;
    if (kind === "temperature") {
      const number = Number(field.value);
      if (field.value === "" || !Number.isFinite(number) || number < 5 || number > 35 || Math.abs(number * 10 - Math.round(number * 10)) > 1e-8) {
        this.invalid.add(key);
      } else {
        this.invalid.delete(key);
        values = [Math.round(number * 10)];
      }
    } else {
      const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(field.value);
      if (match) values = [Number(match[1]), Number(match[2])];
      if (!values) this.invalid.add(key);
      else this.invalid.delete(key);
    }
    if (values) {
      if (kind === "temperature" && field.previousElementSibling?.localName === "ha-picker-field") {
        field.previousElementSibling.value = `${values[0] / 10} °C`;
      }
      for (const device of devices) {
        const draft = this.drafts.get(device.device);
        const daySize = device.type === "thermostat" ? 24 : 16;
        const relative = kind === "start" ? 0 : 2;
        for (const day of days.split(",").map(Number)) {
          const offset = day * daySize + Number(period) * 4 + relative;
          values.forEach((value, index) => { draft[offset + index] = value; });
        }
      }
      this.refreshBars();
    }
    const apply = this.shadowRoot.querySelector("#apply");
    if (apply) apply.disabled = this.busy || !this.isDirty() || this.invalid.size > 0;
    const state = this.shadowRoot.querySelector("#edit-state");
    if (state) state.textContent = this.invalid.size ? "Correct invalid values before applying." : this.isDirty() ? "Unsaved changes" : "";
    this.shadowRoot.querySelectorAll("[data-mode]").forEach((button) => { button.disabled = this.isDirty() || this.invalid.size > 0; });
    const synchronise = this.shadowRoot.querySelector("#synchronise");
    if (synchronise) {
      synchronise.hidden = !this.hasDiscrepancies();
      synchronise.disabled = this.busy || this.invalid.size > 0;
    }
    const selector = this.shadowRoot.querySelector("#device-selector");
    if (selector) selector.disabled = this.busy || this.invalid.size > 0;
    const modeSelector = this.shadowRoot.querySelector("#schedule-mode");
    if (modeSelector) modeSelector.disabled = this.busy || this.invalid.size > 0;
    const copy = this.shadowRoot.querySelector("#copy");
    if (copy) copy.disabled = this.busy || this.invalid.size > 0 || this.copyModes.size > 0;
    if (hadInvalid && this.linkDevice !== null && !this.invalid.size && !this.busy) {
      this.applyLinkedDevice();
      this.render();
    }
  }

  async checkCopyModes(updates, requireAligned = false) {
    const result = await this.service("get_schedules", { devices: this.config.device }, true);
    const current = result.response?.devices;
    if (!Array.isArray(current)) throw new Error("Unable to verify current schedules before changing modes.");
    const reconciled = [];
    for (const device of this.devices) {
      const fresh = current.find((item) => item.device === device.device);
      const pending = this.copyModes.get(device.device);
      if (!fresh || fresh.type !== device.type || !Array.isArray(fresh.registers) ||
          (fresh.mode !== device.mode && (!pending || fresh.mode !== pending.mode)) ||
          (requireAligned && pending && fresh.mode !== pending.mode)) {
        throw new Error(`Schedule mode or availability changed for ${device.name}; reload before applying.`);
      }
      const update = updates.find((item) => item.device === device.device);
      if (update.changes.some((change) => fresh.registers[change.register - 50] !== change.expected)) {
        throw new Error(`Schedule for ${device.name} changed since loading; reload before applying.`);
      }
      if (pending && fresh.mode === pending.mode) reconciled.push(device);
    }
    for (const device of reconciled) {
      device.mode = this.copyModes.get(device.device).mode;
      this.copyModes.delete(device.device);
    }
  }

  scheduleModeEntity(device, entries) {
    const matches = entries.filter((entry) => entry.device_id === device && entry.platform === "heatmiser_edge" &&
      entry.entity_id.startsWith("select.") && entry.unique_id?.endsWith("_select_28") && !entry.disabled_by);
    if (matches.length !== 1) throw new Error(`Schedule mode entity unavailable for ${this.devices.find((item) => item.device === device)?.name ?? device}.`);
    return matches[0].entity_id;
  }

  async apply() {
    if (this.busy || this.invalid.size || !this.isDirty()) return;
    const updates = this.devices.map((device) => ({
      device: device.device,
      expected_mode: device.mode,
      changes: this.drafts.get(device.device).flatMap((value, index) =>
        value === device.registers[index] && !this.slotChanges.get(device.device)?.has(
          Math.floor(index / (device.type === "thermostat" ? 24 : 16))
        ) ? [] : [{ register: index + 50, value, expected: device.registers[index] }]),
    }));
    this.busy = true;
    this.revision++;
    this.shadowRoot.querySelectorAll("[data-field], .native-temperature ha-picker-field, [data-slot-add], [data-slot-remove], [data-mode], [data-edit-day], #apply, #copy, #synchronise, #device-selector, #schedule-mode").forEach((element) => { element.disabled = true; });
    let modeAttempted = false, stageAttempted = false;
    try {
      if (this.copyModes.size) {
        await this.checkCopyModes(updates);
        if (this.copyModes.size) {
          const pending = [...this.copyModes.entries()];
          const copied = pending.filter(([, change]) => change.source &&
            this.devices.some((device) => device.device === change.source && device.mode === change.mode));
          const direct = pending.filter((entry) => !copied.includes(entry));
          const entries = direct.length ? await this._hass.callWS({ type: "config/entity_registry/list" }) : [];
          const entities = direct.map(([id, change]) => ({ change, entity: this.scheduleModeEntity(id, entries) }));
          if (copied.length) {
            const { source, mode } = copied[0][1];
            modeAttempted = true;
            await this.service("align_schedule_modes", { devices: [source, ...copied.map(([id]) => id)], mode });
          }
          for (const { entity, change } of entities) {
            modeAttempted = true;
            await this._hass.callWS({ type: "call_service", domain: "select", service: "select_option",
              service_data: { entity_id: entity, option: HEATMISER_MODES[change.mode] } });
          }
          await this.checkCopyModes(updates, true);
        }
        updates.forEach((update) => { update.expected_mode = this.devices.find((device) => device.device === update.device).mode; });
      }
      if (updates.some((update) => update.changes.length)) {
        stageAttempted = true;
        await this.service("stage_schedules", { updates });
      }
      for (const device of this.devices) {
        device.registers = this.drafts.get(device.device).slice();
        if (updates.some((update) => update.device === device.device && update.changes.length)) device.pending = true;
      }
      this.slotChanges.clear();
      this.error = "";
    } catch (error) {
      this.error = `Unable to apply schedules: ${error.message || error}${modeAttempted ? ". Some schedule modes may already have changed." : ""}${stageAttempted ? " Schedule staging could not be confirmed; check the devices before retrying." : " Schedule changes remain drafts."}`;
    } finally {
      this.busy = false;
      this.applyLinkedDevice();
      this.render();
    }
  }

  async align(mode) {
    if (this.busy || this.isDirty() || this.invalid.size) return;
    if (!window.confirm(`Switch all loaded devices to ${HEATMISER_MODES[mode]} now? Daily schedule registers will not be changed, so the active schedule may change.`)) return;
    this.busy = true;
    this.revision++;
    this.shadowRoot.querySelectorAll("[data-field], .native-temperature ha-picker-field, [data-mode], [data-edit-day], #apply, #synchronise, #device-selector, #schedule-mode").forEach((element) => { element.disabled = true; });
    try {
      await this.service("align_schedule_modes", { devices: this.devices.map((device) => device.device), mode });
      this.busy = false;
      await this.load();
    } catch (error) {
      this.busy = false;
      await this.load();
      this.error = `Unable to align all devices: ${error.message || error}. Some devices may already have changed.`;
      this.render();
    }
  }
}

class HeatmiserEdgeScheduleTileCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.deviceName = "";
    this.nameError = "";
    this.nameDevice = null;
  }

  static getConfigForm() {
    return {
      schema: [
        { name: "device", required: true, selector: { device: { integration: "heatmiser_edge" } } },
        { name: "name", selector: { text: {} } },
      ],
      computeLabel: (schema) => ({ device: "Thermostat or timer", name: "Name (optional)" })[schema.name],
    };
  }

  static getStubConfig() { return { device: "" }; }

  setConfig(config) {
    if (typeof config.device !== "string" || (config.device && !config.device.trim())) {
      throw new Error("Select a Heatmiser Edge device.");
    }
    if (config.name !== undefined && typeof config.name !== "string") {
      throw new Error("The tile name must be text.");
    }
    this.config = { ...config };
    this.deviceName = "";
    this.nameError = "";
    this.nameDevice = null;
    this.render();
    this.loadName();
  }

  set hass(hass) {
    this._hass = hass;
    this.loadName();
  }

  connectedCallback() { this.loadName(); }

  getCardSize() { return 1; }
  getGridOptions() { return { columns: 12, min_columns: 3, rows: 1 }; }

  async loadName() {
    const config = this.config;
    if (!config?.device || config.name || !this._hass || this.nameDevice === config.device) return;
    this.nameDevice = config.device;
    try {
      const result = await this._hass.callWS({
        type: "call_service", domain: "heatmiser_edge", service: "get_schedules",
        service_data: { devices: [config.device] }, return_response: true,
      });
      if (this.config !== config) return;
      const devices = result.response?.devices;
      if (!Array.isArray(devices) || devices.length !== 1 || devices[0].device !== config.device ||
          typeof devices[0].name !== "string" || !devices[0].name.trim()) {
        throw new Error("The integration returned an invalid device name.");
      }
      this.deviceName = devices[0].name;
      this.nameError = "";
    } catch (error) {
      if (this.config !== config) return;
      this.nameError = `Unable to load device name: ${error.message || error}`;
    }
    this.updateLabel();
  }

  updateLabel() {
    const label = this.shadowRoot.querySelector("#label");
    const error = this.shadowRoot.querySelector("#error");
    if (label) label.textContent = this.config.name || (this.deviceName ? `${this.deviceName} schedule` :
      this.config.device ? "Schedule" : "Select a Heatmiser Edge device");
    if (error) {
      error.textContent = this.nameError;
      error.hidden = !this.nameError;
    }
  }

  openSchedule() {
    if (!this.config?.device) return;
    if (this.nameError) {
      this.nameDevice = null;
      this.loadName();
    }
    this.dispatchEvent(new CustomEvent("show-dialog", {
      bubbles: true,
      composed: true,
      detail: {
        dialogTag: "heatmiseredge-schedule-dialog",
        dialogImport: () => Promise.resolve(),
        dialogParams: { device: this.config.device, title: this.config.name || (this.deviceName ? `${this.deviceName} schedule` : "Schedule") },
      },
    }));
  }

  render() {
    this.shadowRoot.innerHTML = `<style>
      ha-card { height: 100%; }
      button { box-sizing: border-box; font: inherit; color: var(--primary-text-color); background: transparent; border: 0;
        width: 100%; min-height: 56px; padding: 8px 12px; display: flex; align-items: center;
        gap: 12px; text-align: left; cursor: pointer; }
      button:focus-visible { outline: 2px solid var(--primary-color); outline-offset: -2px; }
      button:disabled { cursor: default; }
      .icon { width: 40px; height: 40px; border-radius: 50%; display: grid; place-items: center;
        color: var(--primary-color); background: color-mix(in srgb, var(--primary-color) 20%, transparent); flex: none; }
      .text { min-width: 0; flex: 1; }
      #label, #error { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      #label { display: block; }
      #error { color: var(--error-color); font-size: .8em; }
      #error:not([hidden]) { display: block; }
    </style><ha-card><button type="button" ${this.config.device ? "" : "disabled"}>
      <span class="icon"><ha-icon icon="mdi:calendar-clock"></ha-icon></span>
      <span class="text"><span id="label"></span><span id="error" role="alert" hidden></span></span>
    </button></ha-card>`;
    this.updateLabel();
    this.shadowRoot.querySelector("button").addEventListener("click", () => this.openSchedule());
  }
}

class HeatmiserEdgeScheduleDialog extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.onBeforeUnload = (event) => {
      if (this.editor && (this.editor.busy || this.editor.isDirty() || this.editor.invalid.size)) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
  }

  set hass(hass) {
    this._hass = hass;
    if (this.editor) this.editor.hass = hass;
  }

  connectedCallback() {
    if (this.dialog && !this.dialog.open) this.dialog.showModal();
  }

  disconnectedCallback() {
    window.removeEventListener("beforeunload", this.onBeforeUnload);
  }

  showDialog({ device, title }) {
    this.historyUrl = window.location.href;
    this.hasDialogHistory = window.history.state?.dialog === "heatmiseredge-schedule-dialog";
    window.addEventListener("beforeunload", this.onBeforeUnload);
    this.shadowRoot.innerHTML = `<style>
      dialog { --schedule-safe-top: max(16px, env(safe-area-inset-top, 0px), var(--safe-area-inset-top, 0px));
        --schedule-safe-right: max(16px, env(safe-area-inset-right, 0px), var(--safe-area-inset-right, 0px));
        --schedule-safe-bottom: max(16px, env(safe-area-inset-bottom, 0px), var(--safe-area-inset-bottom, 0px));
        --schedule-safe-left: max(16px, env(safe-area-inset-left, 0px), var(--safe-area-inset-left, 0px));
        position: fixed; inset: var(--schedule-safe-top) var(--schedule-safe-right) var(--schedule-safe-bottom) var(--schedule-safe-left);
        box-sizing: border-box; margin: auto;
        width: min(900px, max(0px, calc(100vw - var(--schedule-safe-left) - var(--schedule-safe-right)))); max-width: none;
        max-height: min(90dvh, max(0px, calc(100dvh - var(--schedule-safe-top) - var(--schedule-safe-bottom))));
        padding: 0; border: 0; border-radius: 12px;
        background: var(--card-background-color, var(--primary-background-color));
        color: var(--primary-text-color); box-shadow: var(--ha-card-box-shadow); }
      dialog::backdrop { background: rgba(0, 0, 0, .55); }
      button { font: inherit; color: var(--primary-color); background: transparent; border: 0;
        padding: 10px; cursor: pointer; }
      #message { color: var(--error-color); margin: 0 16px; }
      heatmiseredge-schedule-card { display: block; }
      heatmiseredge-schedule-card { --ha-card-border-width: 0; --ha-card-box-shadow: none;
        --heatmiser-schedule-header-position: sticky; }
    </style><dialog>
      <p id="message" role="alert"></p><div id="editor"></div>
    </dialog>`;
    this.dialog = this.shadowRoot.querySelector("dialog");
    this.dialog.setAttribute("aria-label", title);
    this.editor = document.createElement("heatmiseredge-schedule-card");
    this.editor.setConfig({ device, title });
    const close = document.createElement("button");
    close.type = "button";
    close.slot = "header-actions";
    close.autofocus = true;
    close.textContent = "Close";
    close.addEventListener("click", () => this.closeDialog());
    this.editor.appendChild(close);
    if (this._hass) this.editor.hass = this._hass;
    this.shadowRoot.querySelector("#editor").appendChild(this.editor);
    this.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.closeDialog();
    });
    this.dialog.addEventListener("click", (event) => {
      if (event.target === this.dialog) this.closeDialog();
    });
    if (this.isConnected) this.dialog.showModal();
  }

  closeDialog() {
    if (!this.dialog?.open) return true;
    if (this.editor.busy) {
      this.shadowRoot.querySelector("#message").textContent = "Wait for the current operation to finish before closing.";
      this.restoreDialogHistory();
      return false;
    }
    if ((this.editor.isDirty() || this.editor.invalid.size) &&
        !window.confirm("Discard unapplied schedule edits?")) {
      this.restoreDialogHistory();
      return false;
    }
    this.dialog.close();
    window.removeEventListener("beforeunload", this.onBeforeUnload);
    this.editor.remove();
    this.editor = null;
    this.dispatchEvent(new CustomEvent("dialog-closed", {
      bubbles: true, composed: true, detail: { dialog: "heatmiseredge-schedule-dialog" },
    }));
    return true;
  }

  restoreDialogHistory() {
    if (this.hasDialogHistory && !window.history.state?.dialog) {
      window.history.pushState({ dialog: "heatmiseredge-schedule-dialog" }, "", this.historyUrl);
    }
  }
}

if (!customElements.get("heatmiseredge-schedule-card")) {
  customElements.define("heatmiseredge-schedule-card", HeatmiserEdgeScheduleCard);
}
if (!customElements.get("heatmiseredge-schedule-dialog")) {
  customElements.define("heatmiseredge-schedule-dialog", HeatmiserEdgeScheduleDialog);
}
if (!customElements.get("heatmiseredge-schedule-tile-card")) {
  customElements.define("heatmiseredge-schedule-tile-card", HeatmiserEdgeScheduleTileCard);
}
window.customCards = window.customCards || [];
window.customCards.push({
  type: "heatmiseredge-schedule-card",
  name: "Heatmiser Edge schedule card",
  description: "View and edit schedules for Heatmiser Edge thermostats or timers.",
  preview: false,
  documentationURL: "https://github.com/sftgunner/heatmiseredge-schedule-card",
});
window.customCards.push({
  type: "heatmiseredge-schedule-tile-card",
  name: "Heatmiser Edge schedule tile",
  description: "Open one thermostat or timer schedule in a popup.",
  preview: false,
  documentationURL: "https://github.com/sftgunner/heatmiseredge-schedule-card",
});
