# Heatmiser Edge schedule card

View and edit cached schedules for Heatmiser Edge thermostats or timers. A card
can contain multiple devices, but cannot mix thermostats and timers.

Install the matching version of the
[Heatmiser Edge integration](https://github.com/sftgunner/heatmiseredge-integration)
before using this card.

## Installation

1. Copy `heatmiseredge-schedule-card.js` to `config/www`.
2. Add a dashboard resource pointing to `/local/heatmiseredge-schedule-card.js`
   and set its type to `module`.
3. After updating the integration, restart Home Assistant so its new services
   are loaded.

## Configuration

Add **Heatmiser Edge schedule card** in the dashboard editor and select one or
more devices of the same type.

- **Group mode** (default): matching schedules share a timeline; differing
  schedules appear as separate bars.
- **Edit one device at a time**: adds a device dropdown and shows only the
  selected device's schedule and status. Draft edits are kept when switching
  devices.
- Group synchronisation and mode-alignment controls are available only in
  group mode.

Example configuration:

```yaml
type: custom:heatmiseredge-schedule-card
title: Heating schedules
device:
  - DEVICE_ID_1
  - DEVICE_ID_2
single_device: false
```

The existing single-device `device: DEVICE_ID` configuration also works.

### Schedule tile

Add **Heatmiser Edge schedule tile** to a dashboard and select one thermostat
or timer. The tile is named after the device by default; tapping it opens the
schedule editor in a popup. The full schedule card remains available.

```yaml
type: custom:heatmiseredge-schedule-tile-card
device: DEVICE_ID
# name: Heating schedule
```

`name` is optional and overrides the tile and popup title. The popup asks
before discarding unapplied or invalid edits and stays open while a write is
being staged. It respects phone safe areas for cutouts and system UI. Applying a
change has the same behaviour as the full card.

## Editing schedules

### Link to a device

With **Edit one device at a time** enabled, append `heatmiser_device` to the
view URL to select a configured device when opening the card:

```yaml
type: shortcut
label: Bedroom schedule
icon: mdi:calendar-clock
tap_action:
  action: navigate
  navigation_path: /heating-schedule/specific-thermostat?heatmiser_device=DEVICE_ID
```

Replace the path with your dashboard and view paths, and `DEVICE_ID` with the
Home Assistant device ID used in the schedule card's configuration. A relative
path works in both the website and Companion app. The selector can still be
used afterward, and staged edits are retained when switching devices. If the
device is not configured or its schedule has not loaded, the card displays a
warning and shows an available device instead. If the schedule subsequently
loads, the linked device is selected unless you have chosen another device.

### Timelines and periods

- Click a timeline or its **Edit** button to edit up to six thermostat periods
  or four timer periods.
- Thermostats use start times and temperatures; timers use on and off times.
- On iOS, temperatures use the system picker in 0.5 °C increments. Its
  appearance is determined by iOS. Existing values between increments remain
  unchanged until a new temperature is selected.
- The initial thermostat temperature carries over from the previous day.
  Timer bars include overnight periods.
- Use the green **+** buttons to insert or append periods. New periods use a
  neighbouring start time; set the desired time and temperature or off time
  before applying.
- The red **−** button removes a period and shifts later periods together.
  Unused slots have their time set to 24:00 (both on and off times for timers).
  Reserved thermostat registers are preserved. All registers for the affected
  day are staged on add or remove.
- When selected devices or days have different period counts, adding is
  available only if all have room; fields and removal require the period to
  exist on all of them. Existing gaps are compacted when adding or removing.
- When days are grouped, the bar shows the first stored day. If stored days
  differ, the card warns that an edit applies to that field on every day in
  the group.

### Group editing

- Separate schedule bars show device initials; the most common schedule
  appears first. Hover over the initials to see the full device names.
- Editing a field changes that field for all devices, leaving other
  differences untouched. The bar you open supplies the initial values.
- **Synchronise across the group** drafts the most common schedule separately
  for each stored day. Ties use the first configured device. Synchronisation
  does not change schedule modes and still requires **Apply**.

### Copying between devices

- In single-device mode, **Copy schedule to other devices** previews the
  selected device's day groups and lets you choose groups and destinations.
  Thermostats can only be copied to thermostats, and timers to timers.
- Each stored day in a selected group is copied separately, even if its preview
  shows only the first day. Unselected days and destination reserved registers
  are preserved. The dialog warns if selected days contain existing drafts.
- Copying drafts both schedules and any required destination mode changes.
  The dialog names every selected destination whose mode will change. Apply
  pending mode changes before starting another copy.
- On **Apply**, modes change immediately, then schedule registers are staged.
  These operations are not atomic: an error can leave some modes changed or
  schedule staging unconfirmed. Check the devices before retrying. Changing a
  mode may also affect how unselected stored days are used.

### Schedule modes

- The **Schedule mode** selector changes the preview immediately; the mode is
  not written until **Apply**. Selecting the original mode removes that draft.
  In single-device mode the selector affects only the selected device; in group
  mode it affects all loaded devices. Stored daily schedules are not changed
  by selecting a mode.
- A mode change requires the device's Heatmiser Edge schedule mode select
  entity to be enabled. Applying writes the mode immediately, before staging
  any schedule edits. A failure can leave some modes changed; check the
  devices before retrying.
- In single-device mode, group mode warnings and alignment controls are hidden.
- In group mode, the card shows the most detailed mode used by the selected
  devices. If modes differ, devices in less detailed modes may not follow every
  displayed day.
- The card offers alignment to modes already used by the group and recommends
  the most common mode (the more detailed mode wins a tie). Alignment changes
  modes immediately after confirmation; it does not copy or modify daily
  schedules.
- A disabled schedule shows a warning and previews the stored daily schedules.
  A failed alignment may
  leave some devices changed; the card reports the error.

### Device availability

- Thermostat status shows **Idle** or **Heating**. A powered-off device shows
  a warning; for an unavailable device, this reflects its last cached power
  state. Schedule modes appear in the status list only when displayed devices
  have different modes.
- Devices without a loaded schedule are excluded from editing, synchronisation,
  and mode alignment. They appear in the status list in group mode. In
  single-device mode, only loaded devices are listed.
- Previously read devices retain their cached schedules when offline.
- A newly read device joins the editor after current edits are applied.

## Applying changes

- Edits stay in the browser until **Apply** at the top right is clicked. Apply
  checks that the schedule mode and edited registers have not changed since loading, then
  stages changes in the integration's register cache.
- The integration writes staged values on a subsequent poll and retries
  failures. The device status shows **Write pending** until the write succeeds.
- Staged values are held in memory and are lost if Home Assistant restarts
  before they are written.
- If a conflict is reported, refresh the dashboard and re-enter the edits.
- The card refreshes cached schedules and device statuses every 30 seconds
  while connected; un-applied edits are preserved during refresh.

## Development

Run the focused card tests with:

```sh
node --test tests/schedule-card.test.cjs
```
