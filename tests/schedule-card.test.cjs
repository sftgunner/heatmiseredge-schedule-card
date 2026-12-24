const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const listeners = new Map();
const context = vm.createContext({
  HTMLElement: class { attachShadow() { this.shadowRoot = { querySelector: () => null, querySelectorAll: () => [] }; } },
  customElements: { get: () => false, define: () => {} },
  CustomEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options); } },
  window: {
    confirm: () => true,
    location: { pathname: "/heating-schedule/specific-thermostat", search: "" },
    history: { state: null, pushState(state) { this.state = state; } },
    addEventListener: (type, handler) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener: (type, handler) => listeners.get(type)?.delete(handler),
  },
  navigator: { userAgent: "Desktop", platform: "Linux", maxTouchPoints: 0 },
  URLSearchParams, setInterval, clearInterval,
});
vm.runInContext(fs.readFileSync(path.join(__dirname, "../heatmiseredge-schedule-card.js"), "utf8"), context);
const Card = vm.runInContext("HeatmiserEdgeScheduleCard", context);
const Tile = vm.runInContext("HeatmiserEdgeScheduleTileCard", context);
const Dialog = vm.runInContext("HeatmiserEdgeScheduleDialog", context);

function cardWith(modes, type = "thermostat") {
  const card = new Card();
  card.render = () => {};
  const size = type === "thermostat" ? 168 : 112;
  card.devices = modes.map((mode, index) => ({
    device: String(index), name: `Device ${index}`, mode, type,
    registers: Array(size).fill(0), accessible: true,
  }));
  card.drafts = new Map(card.devices.map((device) => [device.device, device.registers.slice()]));
  card.config = { device: card.devices.map((device) => device.device) };
  return card;
}

test("mixed modes show most detailed view and recommend majority, breaking ties by detail", () => {
  const card = cardWith([2, 1, 2]);
  assert.equal(card.displayMode(), 1);
  assert.equal(card.groups().length, 7);
  assert.match(card.modeHtml(), /24 hour \(recommended\)/);
  assert.doesNotMatch(card.modeHtml(), /data-mode="0"/);
  const tied = cardWith([2, 1]);
  assert.match(tied.modeHtml(), /7 day \(recommended\)/);
});

test("single-device mode hides group mode warnings and alignment when switching devices", () => {
  const card = cardWith([1, 2, 0, 3]);
  card.config.single_device = true;
  const selector = { value: "0", addEventListener: (name, handler) => { selector[name] = handler; } };
  card.shadowRoot.querySelector = (query) => query === "#device-selector" ? selector : null;
  card.render = Card.prototype.render;
  card.activeDevice = "0";
  card.render();
  for (const [device, headings] of [
    ["0", ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]],
    ["1", ["Every day"]],
    ["2", ["Weekdays", "Weekend"]],
    ["3", ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]],
  ]) {
    selector.value = device;
    selector.change();
    assert.deepEqual(Array.from(card.groups(), ([heading]) => heading), headings);
    assert.doesNotMatch(card.shadowRoot.innerHTML, /Schedule modes differ|data-mode=/);
    if (device === "3") assert.match(card.shadowRoot.innerHTML, /Scheduling is disabled/);
    else assert.doesNotMatch(card.shadowRoot.innerHTML, /Scheduling is disabled/);
  }
  card.config.single_device = false;
  card.render();
  assert.match(card.shadowRoot.innerHTML, /Schedule modes differ/);
  assert.match(card.shadowRoot.innerHTML, /data-mode="1"/);
});

test("apply is in the header and follows the edit state", () => {
  const card = cardWith([1]);
  card.render = Card.prototype.render;
  card.render();
  let html = card.shadowRoot.innerHTML;
  assert.ok(html.indexOf('id="apply"') < html.indexOf('class="days"'));
  assert.match(html, /id="apply" disabled/);
  assert.equal((html.match(/id="apply"/g) || []).length, 1);
  card.drafts.get("0")[26] = 200;
  card.render();
  html = card.shadowRoot.innerHTML;
  assert.match(html, /id="apply" >Apply/);
  assert.match(html, /Unsaved changes/);
  card.invalid.add("invalid");
  card.render();
  assert.match(card.shadowRoot.innerHTML, /id="apply" disabled/);
  assert.match(card.shadowRoot.innerHTML, /Correct invalid values before applying/);
});

test("schedule mode selector previews drafts for visible devices and can revert them", () => {
  const card = cardWith([1, 0]);
  card.config.single_device = true;
  card.activeDevice = "0";
  card.render = Card.prototype.render;
  const selector = { value: "2", addEventListener: (name, handler) => { selector[name] = handler; } };
  card.shadowRoot.querySelector = (query) => query === "#schedule-mode" ? selector : null;
  card.render();
  assert.match(card.shadowRoot.innerHTML, /Schedule mode[\s\S]*value="1" selected/);
  selector.change();
  assert.deepEqual(Array.from(card.groups(), ([name]) => name), ["Every day"]);
  assert.equal(card.devices[0].mode, 1);
  assert.equal(card.devices[1].mode, 0);
  assert.equal(card.isDirty(), true);
  assert.match(card.shadowRoot.innerHTML, /value="2" selected/);
  card.activeDevice = "1";
  assert.deepEqual(Array.from(card.groups(), ([name]) => name), ["Weekdays", "Weekend"]);
  card.activeDevice = "0";
  selector.value = "1";
  selector.change();
  assert.equal(card.isDirty(), false);
  assert.equal(card.groups().length, 7);
});

test("Home Assistant mode menu stages a selection and supports mixed modes", () => {
  const get = context.customElements.get;
  context.customElements.get = (name) => ["ha-dropdown", "ha-dropdown-item"].includes(name);
  try {
    const card = cardWith([1, 0]);
    card.render = Card.prototype.render;
    const menu = { addEventListener: (name, handler) => { menu[name] = handler; } };
    card.shadowRoot.querySelector = (query) => query === "#mode-menu" ? menu : null;
    card.render();
    assert.match(card.shadowRoot.innerHTML, /Schedule mode \(all loaded devices\): Mixed modes/);
    menu["wa-select"]({ detail: { item: { value: "2" } } });
    assert.deepEqual(Array.from(card.groups(), ([name]) => name), ["Every day"]);
    assert.match(card.shadowRoot.innerHTML, /Schedule mode: 24 hour/);
    assert.ok(card.isDirty());
  } finally {
    context.customElements.get = get;
  }
});

test("group mode selection stages all loaded devices without changing schedule registers", () => {
  const card = cardWith([1, 0]);
  Card.prototype.render.call(card);
  assert.match(card.shadowRoot.innerHTML, /Mixed modes/);
  const before = card.devices.map((device) => card.drafts.get(device.device).slice());
  card.selectMode(2);
  assert.deepEqual(Array.from(card.groups(), ([name]) => name), ["Every day"]);
  assert.deepEqual(card.devices.map((device) => device.mode), [1, 0]);
  assert.deepEqual(card.devices.map((device) => card.drafts.get(device.device)), before);
  assert.equal(card.copyModes.size, 2);
  card.selectMode(3);
  assert.match(card.modeHtml(), /Scheduling is disabled/);
});

test("mode-only apply resolves device entities, writes selected modes and skips schedule staging", async () => {
  const card = cardWith([1, 0]);
  const remote = card.devices.map((device) => ({ ...device, registers: device.registers.slice() }));
  const calls = [];
  card.service = async (service) => {
    calls.push(service);
    assert.equal(service, "get_schedules");
    return { response: { devices: remote } };
  };
  card._hass = { callWS: async (request) => {
    calls.push(request.type);
    if (request.type === "config/entity_registry/list") return card.devices.map((device) => ({
      device_id: device.device, platform: "heatmiser_edge", entity_id: `select.renamed_${device.device}`,
      unique_id: `device${device.device}_select_28`, disabled_by: null,
    }));
    assert.equal(request.domain, "select");
    assert.equal(request.service_data.option, "24 hour");
    remote[Number(request.service_data.entity_id.at(-1))].mode = 2;
  } };
  card.selectMode(2);
  assert.deepEqual(calls, []);
  await card.apply();
  assert.equal(card.error, "");
  assert.deepEqual(calls, ["get_schedules", "config/entity_registry/list",
    "call_service", "call_service", "get_schedules"]);
  assert.deepEqual(card.devices.map((device) => device.mode), [2, 2]);
  assert.equal(card.isDirty(), false);
});

test("mode and register drafts survive partial failures and retry with the confirmed mode", async () => {
  const card = cardWith([1, 1]);
  card.selectMode(0);
  card.drafts.get("0")[26] = 200;
  const remote = card.devices.map((device) => ({ ...device, registers: device.registers.slice() }));
  let fail = true;
  let staged;
  card.service = async (service, data) => {
    if (service === "get_schedules") return { response: { devices: remote } };
    staged = data.updates;
  };
  card._hass = { callWS: async (request) => {
    if (request.type === "config/entity_registry/list") return card.devices.map((device) => ({
      device_id: device.device, platform: "heatmiser_edge", entity_id: `select.device_${device.device}`,
      unique_id: `device${device.device}_select_28`,
    }));
    const id = Number(request.service_data.entity_id.at(-1));
    if (id === 1 && fail) { fail = false; throw new Error("offline"); }
    remote[id].mode = 0;
  } };
  await card.apply();
  assert.match(card.error, /Some schedule modes may already have changed/);
  assert.equal(card.isDirty(), true);
  assert.equal(staged, undefined);
  await card.apply();
  assert.equal(card.error, "");
  assert.equal(card.isDirty(), false);
  assert.equal(staged[0].expected_mode, 0);
  assert.equal(staged[0].changes[0].value, 200);
});

test("missing schedule mode entity blocks all writes and preserves drafts", async () => {
  const card = cardWith([1, 1]);
  card.selectMode(2);
  card.service = async () => ({ response: { devices: card.devices } });
  let writes = 0;
  card._hass = { callWS: async (request) => {
    if (request.type === "config/entity_registry/list") return [];
    writes++;
  } };
  await card.apply();
  assert.equal(writes, 0);
  assert.match(card.error, /Schedule mode entity unavailable/);
  assert.equal(card.isDirty(), true);
});

test("changing a copy source mode preserves the copied destination mode", async () => {
  const card = cardWith([1, 0]);
  card.config.single_device = true;
  card.activeDevice = "0";
  card.copyDialog = { source: "0", days: new Set([1]), targets: new Set(["1"]) };
  card.copySchedule();
  card.selectMode(2);
  const remote = card.devices.map((device) => ({ ...device, registers: device.registers.slice() }));
  const calls = [];
  card.service = async (service, data) => {
    calls.push(service);
    if (service === "get_schedules") return { response: { devices: remote } };
    if (service === "align_schedule_modes") remote[1].mode = data.mode;
    if (service === "stage_schedules") {
      assert.deepEqual(Array.from(data.updates, (update) => update.expected_mode), [2, 1]);
    }
  };
  card._hass = { callWS: async (request) => {
    if (request.type === "config/entity_registry/list") return [{
      device_id: "0", platform: "heatmiser_edge", entity_id: "select.source",
      unique_id: "source_select_28",
    }];
    calls.push(request.service);
    remote[0].mode = 2;
  } };
  await card.apply();
  assert.equal(card.error, "");
  assert.deepEqual(calls, ["get_schedules", "align_schedule_modes", "select_option", "get_schedules", "stage_schedules"]);
  assert.deepEqual(card.devices.map((device) => device.mode), [2, 1]);
});

test("single-device status shows heating or idle and warns only when power is off", () => {
  const card = cardWith([1]);
  const device = card.devices[0];
  Object.assign(device, { power: 1, relay: 0, temperature: 20.5 });
  let html = card.statusHtml();
  assert.match(html, /Device 0<\/strong> · Idle · 20\.5 °C/);
  assert.doesNotMatch(html, /Power|7 day|alert-type="warning"/);
  device.relay = 1;
  assert.match(card.statusHtml(), /Device 0<\/strong> · Heating · 20\.5 °C/);
  device.power = 0;
  html = card.statusHtml();
  assert.match(html, /alert-type="warning">Power is off/);
  device.accessible = false;
  html = card.statusHtml();
  assert.match(html, /Unavailable/);
  assert.match(html, /Power was off when last read/);
  device.power = undefined;
  assert.doesNotMatch(card.statusHtml(), /Power.*off/);
});

test("group statuses retain modes and timer output while selection hides other devices", () => {
  const card = cardWith([1, 2], "timer");
  Object.assign(card.devices[0], { power: 1, relay: 1 });
  Object.assign(card.devices[1], { power: 0, relay: 0 });
  let html = card.statusHtml();
  assert.match(html, /Device 0<\/strong> · Output on · 7 day/);
  assert.match(html, /Device 1<\/strong> · Output off · 24 hour/);
  assert.match(html, /alert-type="warning">Power is off/);
  assert.doesNotMatch(html, /Power on/);
  card.config.single_device = true;
  card.activeDevice = "0";
  html = card.statusHtml();
  assert.match(html, /Output on/);
  assert.doesNotMatch(html, /Device 1|7 day|24 hour|Power/);
  card.activeDevice = "1";
  html = card.statusHtml();
  assert.match(html, /Device 1.*Output off.*Power is off/s);
  assert.doesNotMatch(html, /Device 0|24 hour/);
});

test("group status shows schedule modes only while loaded devices differ", async () => {
  for (const [mode, label] of [[0, "Weekday/Weekend"], [1, "7 day"], [2, "24 hour"], [3, "No schedule"]]) {
    const card = cardWith([mode, mode]);
    card.unreadDevices = [{ device: "2", name: "Unread", registers: null }];
    assert.ok(!card.statusHtml().includes(label));
    if (mode === 3) assert.match(card.modeHtml(), /Scheduling is disabled/);
  }
  const card = cardWith([1, 1]);
  const statuses = {};
  card.shadowRoot.activeElement = {};
  card.shadowRoot.querySelector = (query) => query === "#statuses" ? statuses : null;
  let mode = 2;
  card.service = async () => ({ response: { devices: card.devices.map((device, index) =>
    ({ ...device, mode: index ? mode : 1 })) } });
  await card.load(true);
  assert.match(statuses.innerHTML, /7 day/);
  assert.match(statuses.innerHTML, /24 hour/);
  mode = 1;
  await card.load(true);
  assert.doesNotMatch(statuses.innerHTML, /7 day|24 hour/);
});

test("power warnings update during a refresh that preserves unsaved edits", async () => {
  const card = cardWith([1]);
  Object.assign(card.devices[0], { power: 1, relay: 0 });
  card.drafts.get("0")[26] = 200;
  const statuses = {};
  card.shadowRoot.querySelector = (query) => query === "#statuses" ? statuses : null;
  card.service = async () => ({ response: { devices: [{ ...card.devices[0], power: 0 }] } });
  await card.load(true);
  assert.match(statuses.innerHTML, /alert-type="warning">Power is off/);
  assert.equal(card.drafts.get("0")[26], 200);
});

test("editor describes one device without the group editing message", () => {
  const card = cardWith([1]);
  card.editing = { day: 1, device: "0" };
  assert.match(card.editorHtml([1]), /Editing Device 0/);
  assert.doesNotMatch(card.editorHtml([1]), /Editing all|fields are shared/);
  const group = cardWith([1, 1]);
  group.editing = { day: 1, device: "0" };
  assert.match(group.editorHtml([1]), /Editing all 2 devices/);
  group.config.single_device = true;
  group.activeDevice = "0";
  assert.match(group.editorHtml([1]), /Editing Device 0/);
  assert.doesNotMatch(group.editorHtml([1]), /Editing all/);
});

test("iOS temperature selector offers half-degree steps and preserves non-step stored values", () => {
  const card = cardWith([1]);
  card.editing = { day: 1, device: "0" };
  card.drafts.get("0")[26] = 213;
  for (const navigator of [
    { userAgent: "iPhone", platform: "iPhone", maxTouchPoints: 5 },
    { userAgent: "Macintosh", platform: "MacIntel", maxTouchPoints: 5 },
  ]) {
    context.navigator = navigator;
    const html = card.editorHtml([1]);
    const selector = html.match(/<select [^>]*data-field="temperature"[^>]*>[\s\S]*?<\/select>/)[0];
    assert.match(selector, /value="21\.3" selected disabled>21\.3 °C \(stored\)/);
    const values = [...selector.matchAll(/<option value="([^"]+)"/g)].map((match) => Number(match[1]));
    assert.deepEqual(values.slice(1), Array.from({ length: 61 }, (_, index) => 5 + index / 2));
    card.updateField({ dataset: { device: "0", days: "1", period: "0", field: "temperature" }, value: "21.5" });
    assert.equal(card.drafts.get("0")[26], 215);
    assert.equal(card.devices[0].registers[26], 0);
    card.drafts.get("0")[26] = 213;
  }
  context.navigator = { userAgent: "Desktop", platform: "Linux", maxTouchPoints: 0 };
  assert.match(card.editorHtml([1]), /type="number"[^>]*data-field="temperature"[^>]*step="0.1"/);
});

test("iOS temperature uses the Home Assistant field appearance with a native select", () => {
  const get = context.customElements.get;
  context.customElements.get = (name) => name === "ha-picker-field";
  context.navigator = { userAgent: "iPhone", platform: "iPhone", maxTouchPoints: 5 };
  try {
    const card = cardWith([1]);
    card.editing = { day: 1, device: "0" };
    card.drafts.get("0")[26] = 200;
    const html = card.editorHtml([1]);
    assert.match(html, /<ha-picker-field label="Temperature \(°C\)" value="20 °C" hide-clear-icon[^>]*aria-hidden="true" inert><\/ha-picker-field><select aria-label="Temperature \(°C\)"/);
    const picker = { localName: "ha-picker-field", value: "20 °C" };
    card.updateField({
      dataset: { device: "0", days: "1", period: "0", field: "temperature" },
      value: "20.5", previousElementSibling: picker,
    });
    assert.equal(picker.value, "20.5 °C");
    assert.equal(card.drafts.get("0")[26], 205);
    assert.equal(card.devices[0].registers[26], 0);
  } finally {
    context.customElements.get = get;
    context.navigator = { userAgent: "Desktop", platform: "Linux", maxTouchPoints: 0 };
  }
});

test("weekday edits only change the selected field and preserve other days", () => {
  const card = cardWith([0]);
  card.updateField({ dataset: { device: "0", days: "1,2,3,4,5", period: "0", field: "temperature" }, value: "21.5" });
  const draft = card.drafts.get("0");
  for (let day = 1; day <= 5; day++) assert.equal(draft[day * 24 + 2], 215);
  assert.equal(draft[2], 0);
  assert.equal(draft[6 * 24 + 2], 0);
  assert.equal(card.isDirty(), true);
});

test("timer time edits preserve the opposing time and stage only after apply", async () => {
  const card = cardWith([1], "timer");
  card.updateField({ dataset: { device: "0", days: "1", period: "0", field: "end" }, value: "18:30" });
  assert.equal(card.devices[0].registers[18], 0);
  let request;
  card.service = async (service, data) => { request = { service, data }; };
  await card.apply();
  assert.equal(request.service, "stage_schedules");
  assert.equal(request.data.updates[0].expected_mode, 1);
  assert.equal(JSON.stringify(request.data.updates[0].changes), JSON.stringify([
    { register: 68, value: 18, expected: 0 },
    { register: 69, value: 30, expected: 0 },
  ]));
  assert.equal(card.devices[0].pending, true);
  assert.equal(card.isDirty(), false);
});

test("unread devices are excluded from edits and join after drafts are applied", async () => {
  const card = cardWith([1, 1]);
  const [first, second] = card.devices;
  const unread = { device: "1", name: "Device 1", type: null, registers: null, accessible: false };
  let response = [first, unread];
  const calls = [];
  card.service = async (service, data) => {
    calls.push({ service, data });
    if (service === "get_schedules") return { response: { devices: response } };
  };
  card.activeDevice = "1";
  await card.load();
  assert.equal(card.devices.length, 1);
  assert.equal(card.activeDevice, "0");
  assert.match(card.statusHtml(), /Device 1.*Schedule unavailable/s);
  card.updateField({ dataset: { device: "0", days: "1", period: "0", field: "temperature" }, value: "20" });
  response = [first, second];
  await card.load(true);
  assert.equal(card.devices.length, 1);
  assert.match(card.statusHtml(), /Schedule available after edits are applied/);
  await card.apply();
  assert.equal(calls.find((call) => call.service === "stage_schedules").data.updates.length, 1);
  await card.load(true);
  assert.equal(card.devices.length, 2);
  assert.equal(card.drafts.get("0")[26], 200);
  assert.equal(card.drafts.get("1")[26], 0);
});

test("all unread devices show a status instead of a loading or error message", async () => {
  const card = cardWith([1, 1]);
  card.service = async () => ({ response: { devices: card.config.device.map((device) =>
    ({ device, name: `Device ${device}`, type: null, registers: null, accessible: false })) } });
  await card.load();
  assert.equal(card.devices.length, 0);
  assert.equal(card.loadedConfig, card.config);
  assert.equal(card.error, "");
  Card.prototype.render.call(card);
  assert.match(card.shadowRoot.innerHTML, /No cached schedules are available yet/);
  assert.match(card.shadowRoot.innerHTML, /Device 0.*Schedule unavailable/s);
});

test("a recovered device joins automatically and cached offline schedules remain editable", async () => {
  const card = cardWith([1, 1]);
  const [first, second] = card.devices;
  first.accessible = false;
  let response = [first, { device: "1", name: "Device 1", type: null, registers: null, accessible: false }];
  card.service = async () => ({ response: { devices: response } });
  await card.load();
  assert.equal(card.devices.length, 1);
  assert.match(card.statusHtml(), /Device 0.*Unavailable/s);
  response = [first, second];
  await card.load(true);
  assert.equal(card.devices.length, 2);
  assert.equal(card.unreadDevices.length, 0);
});

test("mode alignment targets only loaded devices", async () => {
  const card = cardWith([1, 2]);
  card.config.device.push("unread");
  card.service = async (service, data) => {
    if (service === "align_schedule_modes") assert.equal(JSON.stringify(data.devices), '["0","1"]');
    else return { response: { devices: [...card.devices, {
      device: "unread", name: "Unread", type: null, registers: null, accessible: false,
    }] } };
  };
  await card.align(1);
  assert.equal(card.error, "");
});

test("copy dialog offers only matching types and names selected mode changes and overwritten drafts", () => {
  const card = cardWith([0, 1, 0, 1]);
  card.config.single_device = true;
  card.activeDevice = "0";
  card.devices[3].type = "timer";
  card.drafts.get("1")[26] = 123;
  card.copyDialog = { source: "0", days: new Set([1]), targets: new Set(["1", "2", "3"]) };
  const html = card.copyDialogHtml();
  assert.match(html, /Weekdays/);
  assert.match(html, /Weekend/);
  assert.match(html, /Schedule mode will be overwritten.*Device 1/);
  assert.match(html, /Existing draft edits.*Device 1/);
  assert.doesNotMatch(html, /data-copy-target="3"/);
  assert.match(html, /class="copy-preview"/);
  assert.doesNotMatch(html, /class="copy-preview"[^>]*>[^<]*\d/);
});

test("copy drafts selected grouped days separately, compacts slots, preserves target reserved values and other days", () => {
  const card = cardWith([0, 1, 0]);
  card.config.single_device = true;
  card.activeDevice = "0";
  for (let day = 0; day < 7; day++) {
    for (let slot = 0; slot < 6; slot++) {
      card.drafts.get("0")[day * 24 + slot * 4] = 24;
      card.drafts.get("1")[day * 24 + slot * 4 + 3] = 900 + slot;
    }
    card.drafts.get("0")[day * 24 + 8] = day + 6;
    card.drafts.get("0")[day * 24 + 10] = 200 + day;
  }
  const oldSunday = card.drafts.get("1").slice(0, 24);
  card.copyDialog = { source: "0", days: new Set([1]), targets: new Set(["1"]) };
  card.copySchedule();
  for (let day = 1; day <= 5; day++) {
    const target = card.drafts.get("1");
    assert.equal(target[day * 24], day + 6);
    assert.equal(target[day * 24 + 2], 200 + day);
    assert.equal(target[day * 24 + 3], 900);
    assert.equal(target[day * 24 + 4], 24);
    assert.equal(target[day * 24 + 5], 0);
    assert.equal(target[day * 24 + 7], 901);
    assert.ok(card.slotChanges.get("1").has(day));
  }
  assert.deepEqual(card.drafts.get("1").slice(0, 24), oldSunday);
  assert.equal(card.copyModes.get("1").mode, 0);
  assert.equal(card.isDirty(), true);
  assert.equal(card.drafts.get("2")[24], 0);
});

test("timer copy preserves type boundaries and disables unused on and off times", () => {
  const card = cardWith([2, 2, 2], "timer");
  card.config.single_device = true;
  card.activeDevice = "0";
  card.devices[2].type = "thermostat";
  for (let day = 0; day < 7; day++) {
    const source = card.drafts.get("0");
    for (let slot = 0; slot < 4; slot++) source[day * 16 + slot * 4] = 24;
    source.splice(day * 16 + 8, 4, 8, 30, 10, 15);
  }
  card.copyDialog = { source: "0", days: new Set([1]), targets: new Set(["1", "2"]) };
  card.copySchedule();
  for (let day = 0; day < 7; day++) {
    assert.deepEqual(card.drafts.get("1").slice(day * 16, day * 16 + 8), [8, 30, 10, 15, 24, 0, 24, 0]);
  }
  assert.equal(card.slotChanges.has("2"), false);
});

test("copy aligns modes only on apply, then stages all selected registers using the new mode", async () => {
  const card = cardWith([1, 0, 1]);
  card.config.single_device = true;
  card.activeDevice = "0";
  card.drafts.get("0")[24] = 7;
  card.copyDialog = { source: "0", days: new Set([1]), targets: new Set(["1", "2"]) };
  card.copySchedule();
  const remote = card.devices.map((device) => ({ ...device, registers: device.registers.slice() }));
  const calls = [];
  card.service = async (service, data) => {
    calls.push({ service, data });
    if (service === "get_schedules") return { response: { devices: remote } };
    if (service === "align_schedule_modes") remote[1].mode = data.mode;
  };
  assert.equal(calls.length, 0);
  await card.apply();
  assert.deepEqual(calls.map((call) => call.service), ["get_schedules", "align_schedule_modes", "get_schedules", "stage_schedules"]);
  const update = calls[3].data.updates.find((item) => item.device === "1");
  assert.equal(update.expected_mode, 1);
  assert.equal(update.changes.length, 24);
  assert.equal(card.isDirty(), false);
  assert.equal(card.devices[1].mode, 1);
});

test("copy handles partial mode failures without losing drafts and reconciles on retry", async () => {
  const card = cardWith([1, 0, 2]);
  card.config.single_device = true;
  card.activeDevice = "0";
  card.copyDialog = { source: "0", days: new Set([1]), targets: new Set(["1", "2"]) };
  card.copySchedule();
  const remote = card.devices.map((device) => ({ ...device, registers: device.registers.slice() }));
  let first = true;
  const calls = [];
  card.service = async (service, data) => {
    calls.push(service);
    if (service === "get_schedules") return { response: { devices: remote } };
    if (service === "align_schedule_modes") {
      if (first) { first = false; remote[1].mode = 1; throw new Error("offline"); }
      assert.deepEqual(Array.from(data.devices), ["0", "2"]);
      remote[2].mode = 1;
    }
  };
  await card.apply();
  assert.match(card.error, /Some schedule modes may already have changed/);
  assert.ok(card.isDirty());
  assert.ok(!calls.includes("stage_schedules"));
  await card.apply();
  assert.equal(card.error, "");
  assert.equal(card.isDirty(), false);
  assert.equal(card.devices[1].mode, 1);
  assert.equal(card.devices[2].mode, 1);
});

test("copy detects stale modes and registers before changing any mode", async () => {
  for (const conflict of ["mode", "register"]) {
    const card = cardWith([1, 0]);
    card.config.single_device = true;
    card.activeDevice = "0";
    card.copyDialog = { source: "0", days: new Set([1]), targets: new Set(["1"]) };
    card.copySchedule();
    const remote = card.devices.map((device) => ({ ...device, registers: device.registers.slice() }));
    if (conflict === "mode") remote[0].mode = 2;
    else remote[1].registers[24] = 12;
    card.service = async (service) => {
      assert.equal(service, "get_schedules");
      return { response: { devices: remote } };
    };
    await card.apply();
    assert.match(card.error, /changed/);
    assert.ok(card.isDirty());
  }
});

test("a staging failure after alignment retains schedule drafts and the updated mode", async () => {
  const card = cardWith([1, 0]);
  card.config.single_device = true;
  card.activeDevice = "0";
  card.copyDialog = { source: "0", days: new Set([1]), targets: new Set(["1"]) };
  card.copySchedule();
  const remote = card.devices.map((device) => ({ ...device, registers: device.registers.slice() }));
  card.service = async (service) => {
    if (service === "get_schedules") return { response: { devices: remote } };
    if (service === "align_schedule_modes") remote[1].mode = 1;
    if (service === "stage_schedules") throw new Error("disconnected");
  };
  await card.apply();
  assert.match(card.error, /Some schedule modes may already have changed/);
  assert.match(card.error, /staging could not be confirmed/);
  assert.equal(card.devices[1].mode, 1);
  assert.equal(card.copyModes.size, 0);
  assert.ok(card.isDirty());
});

test("invalid temperatures prevent applying and preserve the original draft", async () => {
  const card = cardWith([1]);
  card.updateField({ dataset: { device: "0", days: "1", period: "0", field: "temperature" }, value: "36" });
  assert.equal(card.invalid.size, 1);
  assert.equal(card.drafts.get("0")[26], 0);
  card.service = () => { throw new Error("should not write"); };
  await card.apply();
});

test("group bars put the most common schedule first and label its devices", () => {
  const card = cardWith([1, 1, 1]);
  card.devices[0].name = "Downstairs Bedroom";
  card.devices[1].name = "East Bedroom";
  card.devices[2].name = "West Bedroom";
  card.drafts.get("0")[26] = 180;
  card.drafts.get("1")[26] = 210;
  card.drafts.get("2")[26] = 210;
  const variants = card.variants([1]);
  assert.equal(variants.length, 2);
  assert.equal(variants[0].devices.length, 2);
  assert.equal(variants[0].devices[0].device, "1");
  assert.match(card.barsHtml([1]), /EB, WB/);
  assert.match(card.barsHtml([1]), /DB/);
});

test("group edits change only the chosen field on every device", () => {
  const card = cardWith([1, 1]);
  card.drafts.get("0")[26] = 180;
  card.drafts.get("1")[26] = 220;
  card.drafts.get("0")[30] = 160;
  card.drafts.get("1")[30] = 190;
  card.updateField({ dataset: { device: "0", days: "1", period: "0", field: "temperature" }, value: "20" });
  assert.equal(card.drafts.get("0")[26], 200);
  assert.equal(card.drafts.get("1")[26], 200);
  assert.equal(card.drafts.get("0")[30], 160);
  assert.equal(card.drafts.get("1")[30], 190);
});

test("single-device editing leaves other devices untouched", () => {
  const card = cardWith([1, 1]);
  card.config.single_device = true;
  card.activeDevice = "0";
  card.updateField({ dataset: { device: "0", days: "1", period: "0", field: "temperature" }, value: "20" });
  assert.equal(card.drafts.get("0")[26], 200);
  assert.equal(card.drafts.get("1")[26], 0);
  assert.equal(card.hasDiscrepancies(), false);
});

test("single-device selector uses a dropdown and changes the displayed status", () => {
  const card = cardWith([1, 1]);
  card.config.single_device = true;
  card.activeDevice = "0";
  card.unreadDevices = [{ device: "2", name: "Unread", registers: null }];
  const selector = { addEventListener: (name, handler) => { selector[name] = handler; } };
  card.shadowRoot.querySelector = (query) => query === "#device-selector" ? selector : null;
  card.render = Card.prototype.render;
  context.customElements.get = (name) => name === "ha-selector";
  try {
    card.render();
    assert.equal(selector.selector.select.mode, "dropdown");
    assert.equal(selector.value, "0");
    assert.match(card.statusHtml(), /Device 0/);
    assert.doesNotMatch(card.statusHtml(), /Device 1|Unread/);

    selector["value-changed"]({ detail: { value: "1" } });
    assert.equal(card.activeDevice, "1");
    assert.match(card.statusHtml(), /Device 1/);
    assert.doesNotMatch(card.statusHtml(), /Device 0|Unread/);

    card.invalid.add("invalid");
    selector["value-changed"]({ detail: { value: "0" } });
    assert.equal(card.activeDevice, "1");
    assert.equal(selector.value, "1");
  } finally {
    context.customElements.get = () => false;
  }
  card.config.single_device = false;
  assert.match(card.statusHtml(), /Device 0.*Device 1.*Unread/s);
});

test("single-device selector falls back to a native dropdown", () => {
  const card = cardWith([1, 1]);
  card.config.single_device = true;
  card.activeDevice = "0";
  const selector = { value: "0", addEventListener: (name, handler) => { selector[name] = handler; } };
  card.shadowRoot.querySelector = (query) => query === "#device-selector" ? selector : null;
  card.render = Card.prototype.render;
  card.render();
  assert.match(card.shadowRoot.innerHTML, /<select id="device-selector">/);
  selector.value = "1";
  selector.change();
  assert.equal(card.activeDevice, "1");
  assert.match(card.statusHtml(), /Device 1/);
  assert.doesNotMatch(card.statusHtml(), /Device 0/);
});

test("linked device is selected on load and does not override subsequent manual selection", async () => {
  const card = cardWith([1, 1]);
  const devices = card.devices;
  context.window.location.search = "?heatmiser_device=1";
  try {
    card.setConfig({ device: ["0", "1"], single_device: true });
    card.service = async () => ({ response: { devices } });
    await card.load();
    assert.equal(card.activeDevice, "1");
    card.activeDevice = "0";
    context.window.location.search = "?heatmiser_device=1&other=value";
    card.onLocationChanged();
    assert.equal(card.activeDevice, "0");
    await card.load(true);
    assert.equal(card.activeDevice, "0");
    card.setConfig({ device: ["0", "1"], single_device: false });
    await card.load();
    assert.equal(card.activeDevice, "0");
  } finally {
    context.window.location.search = "";
  }
});

test("location changes select devices without discarding drafts and listeners are removed", () => {
  const card = cardWith([1, 1]);
  card.config.single_device = true;
  card.activeDevice = "0";
  card.loadedConfig = card.config;
  card.drafts.get("0")[26] = 200;
  card.connectedCallback();
  try {
    context.window.location.search = "?heatmiser_device=1";
    for (const handler of listeners.get("location-changed")) handler();
    assert.equal(card.activeDevice, "1");
    assert.equal(card.drafts.get("0")[26], 200);
    context.window.location.search = "?heatmiser_device=0";
    for (const handler of listeners.get("popstate")) handler();
    assert.equal(card.activeDevice, "0");
  } finally {
    card.disconnectedCallback();
    context.window.location.search = "";
  }
  assert.equal(listeners.get("location-changed").size, 0);
  assert.equal(listeners.get("popstate").size, 0);
});

test("invalid or unread linked devices show a warning and unread devices can recover", async () => {
  const card = cardWith([1, 1]);
  const [first, second] = card.devices;
  context.window.location.search = "?heatmiser_device=missing";
  try {
    card.setConfig({ device: ["0", "1"], single_device: true });
    assert.match(card.linkWarning, /not configured/);
    context.window.location.search = "?heatmiser_device=1";
    card.onLocationChanged();
    let response = [first, { device: "1", name: "Device 1", type: null, registers: null }];
    card.service = async () => ({ response: { devices: response } });
    await card.load();
    assert.equal(card.activeDevice, "0");
    assert.match(card.linkWarning, /not available/);
    response = [first, second];
    await card.load(true);
    assert.equal(card.activeDevice, "1");
    assert.equal(card.linkWarning, "");
  } finally {
    context.window.location.search = "";
  }
});

test("a link received during an invalid edit waits until the edit is corrected", () => {
  const card = cardWith([1, 1]);
  card.config.single_device = true;
  card.loadedConfig = card.config;
  card.activeDevice = "0";
  const field = { dataset: { device: "0", days: "1", period: "0", field: "temperature" }, value: "36" };
  card.updateField(field);
  context.window.location.search = "?heatmiser_device=1";
  try {
    card.onLocationChanged();
    assert.equal(card.activeDevice, "0");
    field.value = "20";
    card.updateField(field);
    assert.equal(card.activeDevice, "1");
    assert.equal(card.drafts.get("0")[26], 200);
  } finally {
    context.window.location.search = "";
  }
});

test("schedule tile resolves the device name and opens that device's editor", async () => {
  const tile = new Tile();
  tile.render = () => {};
  tile.updateLabel = () => {};
  tile.setConfig({ device: "device-1" });
  let request;
  tile._hass = { callWS: async (message) => {
    request = message;
    return { response: { devices: [{ device: "device-1", name: "Kitchen" }] } };
  } };
  await tile.loadName();
  assert.equal(tile.deviceName, "Kitchen");
  assert.equal(request.service, "get_schedules");
  assert.deepEqual(Array.from(request.service_data.devices), ["device-1"]);
  let event;
  tile.dispatchEvent = (value) => { event = value; };
  tile.openSchedule();
  assert.equal(event.type, "show-dialog");
  assert.equal(event.detail.dialogParams.device, "device-1");
  assert.equal(event.detail.dialogParams.title, "Kitchen schedule");
  assert.equal(event.composed, true);
});

test("schedule tile reports name failures and ignores stale device responses", async () => {
  const tile = new Tile();
  tile.render = () => {};
  tile.updateLabel = () => {};
  tile.setConfig({ device: "old" });
  let resolve;
  tile._hass = { callWS: () => new Promise((done) => { resolve = done; }) };
  const pending = tile.loadName();
  tile._hass = null;
  tile.setConfig({ device: "new" });
  resolve({ response: { devices: [{ device: "old", name: "Old" }] } });
  await pending;
  assert.equal(tile.deviceName, "");
  tile._hass = { callWS: async () => { throw new Error("Offline"); } };
  await tile.loadName();
  assert.match(tile.nameError, /Offline/);
  tile._hass = null;
  tile.setConfig({ device: "new", name: "My schedule" });
  tile.dispatchEvent = (event) => {
    assert.equal(event.detail.dialogParams.title, "My schedule");
  };
  tile.openSchedule();
});

test("schedule popup guards unapplied and invalid edits and blocks closing during apply", () => {
  const popup = new Dialog();
  const message = { textContent: "" };
  popup.shadowRoot.querySelector = () => message;
  let removed = false;
  popup.dialog = { open: true, close() { this.open = false; } };
  popup.editor = { busy: true, invalid: new Set(), isDirty: () => true, remove: () => { removed = true; } };
  popup.hasDialogHistory = true;
  popup.historyUrl = "http://example.test/heating";
  let closed;
  popup.dispatchEvent = (event) => { closed = event; };
  assert.equal(popup.closeDialog(), false);
  assert.match(message.textContent, /Wait/);
  assert.equal(context.window.history.state.dialog, "heatmiseredge-schedule-dialog");
  popup.editor.busy = false;
  context.window.confirm = () => false;
  try {
    assert.equal(popup.closeDialog(), false);
    assert.equal(popup.dialog.open, true);
    context.window.history.state = null;
    assert.equal(popup.closeDialog(), false);
    assert.equal(context.window.history.state.dialog, "heatmiseredge-schedule-dialog");
    popup.editor.isDirty = () => false;
    popup.editor.invalid.add("invalid");
    assert.equal(popup.closeDialog(), false);
    context.window.confirm = () => true;
    assert.equal(popup.closeDialog(), true);
    assert.equal(removed, true);
    assert.equal(closed.detail.dialog, "heatmiseredge-schedule-dialog");
  } finally {
    context.window.confirm = () => true;
    context.window.history.state = null;
  }
});

test("schedule popup guards browser unload when edits are pending", () => {
  const popup = new Dialog();
  popup.editor = { busy: false, invalid: new Set(), isDirty: () => true };
  let prevented = false;
  const event = { preventDefault: () => { prevented = true; } };
  popup.onBeforeUnload(event);
  assert.equal(prevented, true);
  assert.equal(event.returnValue, "");
  popup.editor.isDirty = () => false;
  prevented = false;
  popup.onBeforeUnload(event);
  assert.equal(prevented, false);
});

test("timer on segments share the warm thermostat colour and text contrast", () => {
  const card = cardWith([1], "timer");
  card.drafts.get("0")[16] = 9;
  card.drafts.get("0")[18] = 10;
  assert.match(card.barsHtml([1]), /class="segment timer-on"/);
  Card.prototype.render.call(card);
  assert.match(card.shadowRoot.innerHTML, /\.warm, \.timer-on \{ background: #ffbd00; color: #242424; \}/);
});

test("synchronisation selects the daily majority, breaks ties by device order, and preserves reserved values", () => {
  const card = cardWith([1, 1, 1]);
  card.drafts.get("0")[26] = 180;
  card.drafts.get("1")[26] = 210;
  card.drafts.get("2")[26] = 210;
  card.drafts.get("0")[50] = 170;
  card.drafts.get("1")[50] = 180;
  card.drafts.get("2")[50] = 190;
  card.drafts.get("0")[27] = 123;
  card.drafts.get("1")[27] = 456;
  card.drafts.get("0")[43] = 42;
  assert.equal(card.hasDiscrepancies(), true);
  card.synchronise();
  assert.deepEqual(card.devices.map((device) => card.drafts.get(device.device)[26]), [210, 210, 210]);
  assert.deepEqual(card.devices.map((device) => card.drafts.get(device.device)[50]), [170, 170, 170]);
  assert.equal(card.drafts.get("0")[27], 123);
  assert.equal(card.drafts.get("1")[27], 456);
  assert.equal(card.drafts.get("0")[43], 42);
  assert.equal(card.hasDiscrepancies(), false);
  assert.equal(card.devices[0].registers[26], 0);
});

test("timelines carry thermostat setpoints and overnight timer periods across midnight", () => {
  const thermostat = cardWith([1]);
  const values = thermostat.drafts.get("0");
  for (let day = 0; day < 7; day++) {
    for (let period = 0; period < 6; period++) values[day * 24 + period * 4] = 24;
  }
  values[0] = 22;
  values[2] = 180;
  values[24] = 7;
  values[26] = 210;
  const segments = thermostat.segments(thermostat.devices[0], 1);
  assert.equal(segments[0].value, 180);
  assert.equal(segments[0].end, 420);
  assert.equal(segments[1].value, 210);

  const timer = cardWith([1], "timer");
  const times = timer.drafts.get("0");
  for (let day = 0; day < 7; day++) {
    for (let period = 0; period < 4; period++) {
      times[day * 16 + period * 4] = 24;
      times[day * 16 + period * 4 + 2] = 24;
    }
  }
  times[0] = 23; times[2] = 2;
  times[16] = 9; times[18] = 10;
  const timerSegments = timer.segments(timer.devices[0], 1);
  assert.equal(JSON.stringify(timerSegments), JSON.stringify([
    { start: 0, end: 120, value: true },
    { start: 120, end: 540, value: false },
    { start: 540, end: 600, value: true },
    { start: 600, end: 1440, value: false },
  ]));
});

function setDaySlots(card, id, day, slots) {
  const device = card.devices.find((item) => item.device === id);
  const thermostat = device.type === "thermostat";
  const start = day * (thermostat ? 24 : 16);
  const count = thermostat ? 6 : 4;
  for (const values of [device.registers, card.drafts.get(id)]) {
    for (let period = 0; period < count; period++) {
      const slot = slots[period] ?? (thermostat ? [24, 0, 170] : [24, 0, 24, 0]);
      slot.forEach((value, field) => { values[start + period * 4 + field] = value; });
      if (thermostat) values[start + period * 4 + 3] = 100 + period;
    }
  }
}

test("inserting and removing thermostat periods shifts slots and stages all six with expected values", async () => {
  const card = cardWith([1]);
  setDaySlots(card, "0", 1, [[6, 0, 180], [12, 0, 200], [21, 0, 160]]);
  const original = card.devices[0].registers.slice();
  card.changeSlots([1], 1, true);
  assert.equal(JSON.stringify(card.activeSlots(card.devices[0], 1)), JSON.stringify([
    [6, 0, 180], [12, 0, 200], [12, 0, 200], [21, 0, 160],
  ]));
  assert.deepEqual(card.drafts.get("0").slice(24, 48).filter((_, index) => index % 4 === 3),
    [100, 101, 102, 103, 104, 105]);
  let updates;
  card.service = async (_, data) => { updates = data.updates; };
  await card.apply();
  const changes = updates[0].changes;
  assert.equal(changes.length, 24);
  assert.deepEqual(Array.from(changes, (change) => change.register), Array.from({ length: 24 }, (_, i) => 74 + i));
  assert.deepEqual(Array.from(changes, (change) => change.expected), original.slice(24, 48));
  assert.equal(card.isDirty(), false);
  card.changeSlots([1], 1, false);
  assert.equal(JSON.stringify(card.activeSlots(card.devices[0], 1)), JSON.stringify([
    [6, 0, 180], [12, 0, 200], [21, 0, 160],
  ]));
  assert.deepEqual(card.drafts.get("0").slice(36, 38), [24, 0]);
  await card.apply();
  assert.equal(updates[0].changes.length, 24);
});

test("six thermostat periods render, affect timelines and comparisons, and enforce capacity", () => {
  const card = cardWith([1, 1]);
  const slots = [[1, 0, 150], [4, 0, 160], [7, 0, 170], [10, 0, 180], [13, 0, 190], [16, 0, 200]];
  setDaySlots(card, "0", 1, slots);
  setDaySlots(card, "1", 1, slots);
  card.editing = { day: 1, device: "0" };
  assert.match(card.editorHtml([1]), /Period 6/);
  assert.match(card.editorHtml([1]), /data-slot-add="6"[^>]*disabled/);
  assert.equal(card.segments(card.devices[0], 1).at(-1).value, 200);
  card.drafts.get("1")[46] = 210;
  assert.equal(card.hasDiscrepancies(), true);
  assert.equal(card.variants([1]).length, 2);
  const before = card.drafts.get("0").slice();
  card.changeSlots([1], 2, true);
  assert.deepEqual(card.drafts.get("0"), before);
  assert.equal(card.slotChanges.size, 0);
  card.synchronise();
  assert.equal(card.drafts.get("1")[46], 200);
});

test("group changes compact gaps and preserve each day's and device's other values", async () => {
  const card = cardWith([0, 0]);
  setDaySlots(card, "0", 1, [[6, 0, 180], [24, 0, 160], [18, 30, 210]]);
  setDaySlots(card, "0", 2, [[7, 0, 175], [20, 0, 190]]);
  setDaySlots(card, "1", 1, [[8, 0, 185], [19, 0, 195]]);
  setDaySlots(card, "1", 2, [[9, 0, 165], [21, 0, 200]]);
  card.editing = { day: 1, device: "0" };
  assert.match(card.editorHtml([1, 2]), /contain gaps/);
  card.changeSlots([1, 2], 0, false);
  for (const device of card.devices) for (const day of [1, 2]) {
    const values = card.drafts.get(device.device);
    assert.deepEqual(values.slice(day * 24 + 4, day * 24 + 6), [24, 0]);
  }
  assert.equal(card.drafts.get("0")[26], 210);
  assert.equal(card.drafts.get("1")[26], 195);
  let updates;
  card.service = async (_, data) => { updates = data.updates; };
  await card.apply();
  assert.deepEqual(Array.from(updates, (update) => update.changes.length), [48, 48]);
});

test("timer slot changes stay within four periods and disable both times", async () => {
  const card = cardWith([1], "timer");
  setDaySlots(card, "0", 1, [[6, 0, 7, 0], [12, 0, 13, 0], [18, 0, 20, 0]]);
  card.changeSlots([1], 1, true);
  assert.equal(JSON.stringify(card.activeSlots(card.devices[0], 1)), JSON.stringify([
    [6, 0, 7, 0], [12, 0, 12, 0], [12, 0, 13, 0], [18, 0, 20, 0],
  ]));
  card.editing = { day: 1, device: "0" };
  assert.match(card.editorHtml([1]), /data-slot-add="4"[^>]*disabled/);
  card.changeSlots([1], 0, false);
  assert.deepEqual(card.drafts.get("0").slice(28, 32), [24, 0, 24, 0]);
  let changes;
  card.service = async (_, data) => { changes = data.updates[0].changes; };
  await card.apply();
  assert.deepEqual(Array.from(changes, (change) => change.register), Array.from({ length: 16 }, (_, i) => 66 + i));
});

test("empty time input cannot create a gap and failed staging retains full-block edits", async () => {
  const card = cardWith([1]);
  setDaySlots(card, "0", 1, [[6, 0, 180], [12, 0, 200]]);
  const field = { dataset: { device: "0", days: "1", period: "0", field: "start" }, value: "" };
  card.updateField(field);
  assert.equal(card.invalid.size, 1);
  assert.equal(card.drafts.get("0")[24], 6);
  card.changeSlots([1], 0, false);
  assert.equal(card.slotChanges.size, 0);
  field.value = "06:00";
  card.updateField(field);
  card.changeSlots([1], 0, false);
  card.service = async () => { throw new Error("conflict"); };
  await card.apply();
  assert.match(card.error, /conflict/);
  assert.equal(card.isDirty(), true);
  assert.equal(card.slotChanges.get("0").has(1), true);
});

test("rendered slot buttons invoke insertion and removal", () => {
  const card = cardWith([1]);
  setDaySlots(card, "0", 1, [[6, 0, 180], [18, 0, 200]]);
  card.editing = { day: 1, device: "0" };
  const html = card.editorHtml([1]);
  assert.match(html, /<ha-icon-button class="slot-add"[^>]*label="Add period before 2"[^>]*><ha-icon icon="mdi:arrow-left">/);
  assert.match(html, /<ha-icon-button class="slot-remove"[^>]*label="Remove period 1"[^>]*><ha-icon icon="mdi:arrow-right">/);
  assert.doesNotMatch(html, /Remove a period to disable/);
  setDaySlots(card, "0", 2, []);
  card.editing.day = 2;
  assert.match(card.editorHtml([2]), /<ha-icon-button class="slot-add"[^>]*data-slot-add="0"[^>]*label="Add period"/);
  card.editing.day = 1;
  const add = { dataset: { days: "1", slotAdd: "1" }, addEventListener: (_, handler) => { add.click = handler; } };
  const remove = { dataset: { days: "1", slotRemove: "0" }, addEventListener: (_, handler) => { remove.click = handler; } };
  card.shadowRoot.querySelectorAll = (selector) => selector === "[data-slot-add], [data-slot-remove]" ? [add, remove] : [];
  card.render = Card.prototype.render;
  card.render();
  add.click();
  assert.equal(card.activeSlots(card.devices[0], 1).length, 3);
  remove.click();
  assert.equal(card.activeSlots(card.devices[0], 1).length, 2);
  assert.equal(card.drafts.get("0")[24], 18);
});

test("the sixth thermostat period carries into the next day and incomplete responses are rejected", async () => {
  const card = cardWith([1]);
  setDaySlots(card, "0", 0, [[1, 0, 150], [4, 0, 160], [7, 0, 170],
    [10, 0, 180], [13, 0, 190], [22, 0, 210]]);
  setDaySlots(card, "0", 1, [[8, 0, 200]]);
  assert.equal(card.segments(card.devices[0], 1)[0].value, 210);
  card.service = async () => ({ response: { devices: [{ ...card.devices[0], registers: [0] }] } });
  await card.load();
  assert.match(card.error, /invalid schedule response/);
});
