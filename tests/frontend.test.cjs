// Focused logic regressions. The real panel is also exercised in a browser using
// tools/panel-preview.html; this tiny DOM fake only supplies form values.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
let Panel;
const context = {
  HTMLElement: class {
    attachShadow() { return { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] }; }
    toggleAttribute() {}
  },
  customElements: { define(_name, constructor) { Panel = constructor; } },
  structuredClone, Intl, Date, Number, Set, Map, Object, String, Array, Boolean,
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../custom_components/air_scheduler/frontend/air-scheduler-panel.js'), 'utf8'), context);
const config = {
  entities: ['climate.room'],
  profiles: { home: { 'climate.room': { hvac_mode: 'cool', temperature: 74 } } },
  schedules: [{ id: 'morning', profile: 'home', name: 'Morning', time: '06:30', days: ['monday'], entities: ['climate.room'] }],
};
function panel() {
  const p = new Panel();
  p._config = structuredClone(config);
  p._render = () => {};
  p._normalizeConfig();
  p._rememberSaved();
  let saved = structuredClone(p._config);
  p._hass = { states: {}, callWS: async (msg) => {
    if (msg.type.endsWith('/disable')) saved.enabled = false;
    else if (msg.config) saved = structuredClone(msg.config);
    return structuredClone(saved);
  } };
  return p;
}
(async () => {
  const p = panel();
  assert.equal(p._config.enabled, true);
  assert.equal(p._config.season, 'summer');
  assert.equal(p._config.schedules[0].days[0], 'mon');
  p._config.seasonal_profiles.winter.home['climate.room'] = { hvac_mode: 'heat', temperature: 68 };
  p._root.querySelectorAll = (selector) => selector.includes('[data-profile]') ? [{ disabled: false, dataset: { profile: 'home', entity: 'climate.room', setting: 'temperature' }, value: '77' }] : [];
  await p._setControl('season', 'winter');
  assert.equal(p._config.seasonal_profiles.summer.home['climate.room'].temperature, 77);
  assert.equal(p._config.profiles.home['climate.room'].temperature, 68, 'old visible form must not overwrite the selected season');
  assert.equal(p._config.schedules.length, 1);

  const failed = panel();
  failed._hass.callWS = async (msg) => {
    if (msg.type.endsWith('/save') || msg.type.endsWith('/disable')) throw new Error('offline');
    return structuredClone({ ...config, enabled: true, season: 'summer' });
  };
  await failed._setControl('enabled', false);
  assert.equal(failed._config.enabled, true);
  assert.equal(failed._error, 'offline');

  const days = panel();
  days._config.schedules[0].days = ['mon'];
  days._toggleScheduleDay(0, 'mon');
  assert.equal(days._config.schedules[0].days.length, 1, 'never allow an empty repeat set, which HA interprets as every day');
  days._selectedEntity = 'climate.room';
  days._selectedSchedule = 'morning';
  days._config.schedules[0].enabled = false;
  assert.equal([...days._weekBlocksForEntity('climate.room').values()].flat().length, 0);

  const settings = panel();
  settings._setProfileValue('home', 'climate.room', 'hvac_mode', 'heat_cool');
  assert.equal(settings._config.profiles.home['climate.room'].temperature, undefined);
  settings._setProfileValue('home', 'climate.room', 'target_temp_low', '68.5');
  settings._setProfileValue('home', 'climate.room', 'target_temp_high', '74');
  assert.equal(settings._config.profiles.home['climate.room'].target_temp_low, 68.5);
  settings._setProfileValue('home', 'climate.room', 'hvac_mode', 'off');
  assert.equal(settings._config.profiles.home['climate.room'].target_temp_low, undefined);
  assert.equal(settings._config.profiles.home['climate.room'].target_temp_high, undefined);

  const off = panel();
  off._config.schedules[0].time = '';
  off._config.profiles.home['climate.room'].temperature = 100;
  off._root.querySelector = (selector) => selector === 'input:invalid' ? { validationMessage: 'Out of range' } : null;
  let rejectedDraft = false;
  const actualWS = off._hass.callWS;
  off._hass.callWS = async (msg) => { if (msg.config) rejectedDraft = true; return actualWS(msg); };
  await off._setControl('enabled', false);
  assert.equal(off._config.enabled, false);
  assert.equal(off._config.schedules[0].time, '', 'Off preserves the unfinished time');
  assert.equal(off._config.profiles.home['climate.room'].temperature, 100);
  assert.equal(off._savedConfig.profiles.home['climate.room'].temperature, 74, 'Off must not publish an invalid draft');
  assert.equal(rejectedDraft, false);
  assert.equal(off._dirty, true);
  off._revertChanges();
  assert.equal(off._config.enabled, false, 'Revert must not re-enable the scheduler');
  assert.equal(off._config.schedules[0].time, '06:30');
  assert.equal(off._dirty, false);

  const undo = panel();
  undo._removeSchedule(0);
  assert.equal(undo._undoStack.length, 1);
  undo._undoDelete();
  assert.equal(undo._config.schedules[0].id, 'morning');
  assert.equal(undo._dirty, false, 'Undoing the only edit should return to clean');
  undo._removeEntity('climate.room');
  undo._addEntity('climate.other');
  undo._config.seasonal_profiles.winter.home['climate.other'] = { temperature: 66 };
  undo._undoDelete();
  assert.equal(undo._config.entities.length, 2);
  assert.equal(undo._config.seasonal_profiles.winter.home['climate.room'].temperature, 74);
  assert.equal(undo._config.seasonal_profiles.winter.home['climate.other'].temperature, 66, 'Undo preserves unrelated edits');
  assert.equal(undo._config.schedules[0].id, 'morning');
  await undo._saveConfig();
  assert.equal(undo._undoStack.length, 0, 'Undo history ends at Save');
  undo._config.schedules[0].name = 'New edit';
  undo._revertChanges();
  assert.equal(undo._config.schedules[0].name, 'Morning');

  const conflict = panel();
  conflict._config.schedules.push({ ...structuredClone(conflict._config.schedules[0]), id: 'second', name: 'Conflicting', time: '06:30:00', profile: 'away' });
  assert.match(conflict._scheduleConflict().message, /different profiles/);
  assert.equal(await conflict._saveConfig(), false, 'Do not save ambiguous simultaneous profile changes');
  conflict._config.schedules[1].enabled = false;
  assert.equal(conflict._scheduleConflict(), null);
  conflict._config.schedules[1].enabled = true;
  conflict._config.schedules[1].days = ['tue'];
  assert.equal(conflict._scheduleConflict(), null);
  conflict._config.schedules[1].days = ['mon'];
  conflict._config.schedules[1].time = '06:30:01';
  assert.equal(conflict._scheduleConflict(), null, 'Different seconds are distinct transitions');
  conflict._config.schedules[1].time = '06:30';
  conflict._config.schedules[1].entities = ['climate.other'];
  assert.equal(conflict._scheduleConflict(), null);
  console.log('PASS: seasonal form synchronization, failed-control rollback, repeat days, disabled timeline, device-mode fields');
  console.log('PASS: invalid-draft Off, Revert, deletion undo, unrelated-edit preservation, saved snapshots, schedule conflicts');
})().catch((error) => { console.error(error); process.exitCode = 1; });
