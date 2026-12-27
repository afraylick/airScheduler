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
    hasAttribute() { return false; }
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
  const live = panel();
  live._hass.config = { time_zone: 'America/New_York' };
  const room = 'climate.room';
  live._hass.states[room] = { state: 'cool', attributes: {
    current_temperature: '<img src=x>', target_temp_step: '1" autofocus="true',
  }};
  assert.doesNotMatch(live._renderRooms(), /<img/);
  assert.match(live._renderRooms(), /&lt;img src=x&gt;/);
  assert.doesNotMatch(live._renderProfileCell('home', room), / autofocus="/);
  const morning = live._config.schedules[0];
  live._config.schedules.push(
    { ...morning, days: ['sat'], time: '23:59', profile: 'sleep' },
    { ...morning, time: '06:30:01', profile: 'away' },
    { ...morning, time: '06:30:02', profile: 'home', enabled: false },
  );
  live._weekBlocksForEntity = () => { throw Error("Unexpected timeline rebuild"); };
  const profileAt = date => live._scheduledProfiles(new Date(date)).get(room);
  assert.equal(profileAt('2026-01-04T05:00:00Z'), 'sleep');
  assert.equal(profileAt('2026-01-05T11:30:00Z'), 'home');
  assert.equal(profileAt('2026-01-05T11:30:02Z'), 'away');
  live._hass.config.time_zone = 'UTC';
  assert.equal(profileAt('2026-01-05T06:30:00Z'), 'home');
  live._config.schedules = [{ ...morning, entities: [] }];
  live._normalizeConfig();
  assert.equal(live._config.schedules.length, 0);
  console.log('PASS: escaped thermostat data, time zones, week rollover, seconds and empty targets');

  const seasonal = panel();
  delete seasonal._render;
  seasonal._addEntity("climate.office");
  seasonal._config.seasonal_enabled["climate.office"].summer = false;
  seasonal._config.seasonal_enabled[room].winter = false;
  await seasonal._saveConfig();
  const html = () => seasonal._root.innerHTML.split("</style>").pop();
  function checkRooms(visible, hidden) {
    assert.equal(seasonal._selectedEntity, visible);
    assert.ok(html().includes(`data-room="${visible}"`));
    assert.ok(html().includes(`<option value="${visible}" selected`));
    assert.ok(!html().includes(hidden));
  }
  checkRooms(room, "climate.office");
  assert.equal(seasonal._selectedSchedule, "morning");
  await seasonal._setControl("season", "winter");
  checkRooms("climate.office", room);
  assert.equal(seasonal._selectedSchedule, null);
  seasonal._tab = "profiles";
  seasonal._render();
  checkRooms("climate.office", room);
  seasonal._config.seasonal_enabled["climate.office"].winter = false;
  await seasonal._saveConfig();
  assert.equal(seasonal._selectedEntity, null);
  assert.match(html(), /No thermostats enabled for Winter/);
  assert.doesNotMatch(html(), /data-room-picker|data-room=|data-setting=/);
  seasonal._handleClick({target: {closest: () => ({dataset: {tab: "manage"}})}});
  assert.match(html(), /data-thermostat="climate.room"/);
  assert.match(html(), /data-thermostat="climate.office"/);
  seasonal._tab = "schedule";
  await seasonal._setControl("season", "summer");
  checkRooms(room, "climate.office");
  assert.equal(seasonal._selectedSchedule, "morning");
  assert.equal(seasonal._config.profiles.home[room].temperature, 74);
  console.log("PASS: seasonal desktop and mobile lists, selection fallback, empty season and preserved settings");

  const ui = panel();
  delete ui._render; // Exercise the real markup against the simulated config.
  ui.clientWidth = 980;
  ui._config.schedules.push({ ...ui._config.schedules[0], id: "night", profile: "sleep", time: "22:00" });
  await ui._saveConfig();
  ui._render();
  const markup = () => ui._root.innerHTML.split('</style>').pop();
  const click = dataset => ui._handleClick({ target: { closest: () => ({ dataset, firstElementChild: {}, setAttribute() {} }) } });
  assert.match(markup(), /class="room-cards".*class="room-card"/);
  assert.match(markup(), /data-view="timeline" aria-pressed="true"/);
  assert.equal(markup().match(/class="lane"/g).length, 7);
  assert.match(markup(), /left:27[.]08/); // 06:30 Monday
  assert.match(markup(), /data-select-schedule="0"/);
  click({ view: 'week' });
  assert.equal(markup().match(/class="week-column"/g).length, 7);
  assert.doesNotMatch(markup(), /agenda|repeats every week/i);
  assert.equal(markup().match(/data-view=/g).length, 2);
  assert.equal(ui._dirty, false);
  await ui._turnOff();
  assert.match(markup(), /Air Scheduler is off[\s\S]*class="working-area paused"/);
  assert.doesNotMatch(markup(), /<fieldset disabled/);
  click({ tab: 'profiles' });
  assert.equal(markup().match(/class="panel profile-card"/g).length, 4);
  click({ tab: 'manage' });
  assert.match(markup(), /data-remove-entity/);
  assert.doesNotMatch(markup(), /Weekly scheduling|thermostats? unchanged ·/i);
  assert.match(markup(), /data-remove-entity="climate.room"[^]*data-season-toggle="summer"[^]*data-season-toggle="winter"/);
  assert.equal(ui._config.at_home.enabled, false);
  assert.equal(ui._config.at_home.person, 'anyone');
  assert.match(markup(), /No people configured/);
  ui._hass.states['person.alex'] = { state: 'home', attributes: { friendly_name: 'Alex & Jo' } };
  ui._hass.states['person.sam'] = { state: 'not_home' };
  ui._render();
  assert.match(markup(), /Alex &amp; Jo/);
  click({ action: 'at-home' });
  assert.equal(ui._config.at_home.enabled, true);
  assert.equal(ui._someoneHome(), true);
  const status = {};
  ui._root.querySelector = sel => sel === '[data-home-status]' ? status : null;
  ui._handleInput({ target: { id: 'home-person', dataset: {}, value: 'person.sam' } });
  assert.equal(status.textContent, 'Away');
  assert.equal(ui._someoneHome(), false);
  await ui._saveConfig();
  assert.equal(ui._savedConfig.at_home.person, 'person.sam');
  delete ui._hass.states['person.sam'];
  assert.match(ui._personOptions(), /person.sam .*unavailable/);
  assert.equal(ui._someoneHome(), false);
  click({ action: 'at-home' });
  ui._revertChanges();
  assert.equal(ui._config.at_home.enabled, true);
  console.log('PASS: At Home toggle, person picker, unavailable people, Save and Revert');
  const toggleSummer = () => click({ thermostat: 'climate.room', seasonToggle: 'summer' });
  toggleSummer();
  assert.equal(ui._dirty, true);
  assert.equal(ui._config.seasonal_enabled['climate.room'].summer, false);
  assert.equal(ui._config.seasonal_enabled['climate.room'].winter, true);
  ui._revertChanges();
  assert.equal(ui._enabledForSeason('climate.room'), true);
  toggleSummer();
  ui._removeEntity('climate.room');
  assert.equal(ui._config.seasonal_enabled['climate.room'], undefined);
  ui._undoDelete();
  assert.equal(ui._enabledForSeason('climate.room'), false);
  await ui._saveConfig();
  assert.equal(ui._savedConfig.seasonal_enabled['climate.room'].summer, false);
  await ui._setControl('enabled', true);
  assert.equal(ui._scheduleStatus('climate.room'), 'Off for summer');
  ui._config.vacation_mode = true;
  assert.equal(ui._validationError(), '');
  ui._config.vacation_mode = false;
  toggleSummer();
  await ui._saveConfig();
  assert.equal(ui._enabledForSeason('climate.room'), true);
  console.log('PASS: thermostat season toggles, Revert, Undo, Save and Vacation validation');
  assert.doesNotMatch(markup(), /working-area paused/);
  const phone = panel();
  phone.clientWidth = 320;
  delete phone._render;
  phone._render();
  assert.match(phone._root.innerHTML, /data-view="timeline" aria-pressed="true"/);
  assert.doesNotMatch(phone._root.innerHTML, /agenda|repeats every week/i);
  click({ tab: 'schedule' });
  click({ view: 'timeline' });
  assert.match(markup(), /class="week-view timeline"/);
  ui._config.schedules[1].enabled = false;
  for (const view of ['timeline', 'week']) {
    click({ view });
    assert.match(markup(), /class="disabled-segments"[^]*data-select-schedule="1"/);
  }
  click({ selectSchedule: '1' });
  assert.equal(ui._selectedSchedule, 'night');
  assert.match(markup(), /data-schedule="1" data-schedule-field="enabled"/);
  console.log('PASS: Timeline, Week, disabled segments, mobile default and editable Off state');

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
