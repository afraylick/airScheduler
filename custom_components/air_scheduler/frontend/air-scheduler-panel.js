const SCHEDULE_PROFILES = ["home", "away", "sleep"];
const PROFILES = [...SCHEDULE_PROFILES, "vacation"];
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const WEEK_VIEW_DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_LABELS = {
  sun: "Sun",
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
};
const FALLBACK_HVAC_MODES = ["off", "heat", "cool", "heat_cool", "auto", "dry", "fan_only"];
const FALLBACK_FAN_MODES = ["auto", "on", "circulate", "quiet", "low", "medium", "high"];
const NUMBER_FIELDS = ["temperature", "target_temp_low", "target_temp_high", "humidity"];
const TEMPERATURE_FIELDS = ["temperature", "target_temp_low", "target_temp_high"];

class AirSchedulerPanel extends HTMLElement {
  constructor() {
    super();
    this._root = this.attachShadow({ mode: "open" });
    this._config = null;
    this._loading = false;
    this._saving = false;
    this._dirty = false;
    this._savedConfig = null;
    this._undoStack = [];
    this._error = "";
    this._tab = "schedule";
    this._scheduleView = "timeline";
    this._selectedEntity = null;
    this._selectedSchedule = null;
    this._root.addEventListener("click", (event) => this._handleClick(event));
    this._root.addEventListener("input", (event) => this._handleInput(event));
    this._root.addEventListener("change", (event) => this._handleChange(event));
  }

  connectedCallback() {
    if (!this._clockTimer) {
      this._clockTimer = setInterval(() => this._refreshLiveState(), 30000);
    }
    if (this._hass && !this._config && !this._loading) this._loadConfig();
    else this._render();
  }

  disconnectedCallback() {
    clearInterval(this._clockTimer);
    this._clockTimer = null;
  }

  set narrow(value) {
    this.toggleAttribute("narrow", Boolean(value));
  }

  set hass(hass) {
    this._hass = hass;
    this.toggleAttribute("dark", Boolean(hass.themes?.darkMode));
    if (!this._config && !this._loading && !this._error && this.isConnected) this._loadConfig();
    else if (this._config) this._refreshLiveState();
  }

  async _loadConfig() {
    if (!this._hass || this._loading) {
      return;
    }
    this._loading = true;
    try {
      this._config = await this._hass.callWS({ type: "air_scheduler/config/get" });
      this._normalizeConfig();
      this._rememberSaved();
      this._undoStack = [];
      this._dirty = false;
      this._error = "";
      this._render();
    } catch (err) {
      this._error = err.message || String(err);
      this._render();
    } finally {
      this._loading = false;
    }
  }

  async _saveConfig({ sync = true } = {}) {
    if (this._saving || !this._config) return false;
    if (sync) this._syncFormToConfig();
    const invalid = this._validationError();
    if (invalid) {
      this._error = invalid;
      this._render();
      return false;
    }
    this._saving = true;
    this._error = "";
    this._render();
    try {
      this._config = await this._hass.callWS({ type: "air_scheduler/config/save", config: this._config });
      this._normalizeConfig();
      this._rememberSaved();
      this._undoStack = [];
      this._dirty = false;
      return true;
    } catch (err) {
      this._error = err.message || String(err);
      return false;
    } finally {
      this._saving = false;
      this._render();
    }
  }

  async _setControl(key, value) {
    if (this._saving) return;
    if (key === "enabled" && value === false) return this._turnOff();
    this._syncFormToConfig();
    const previous = structuredClone(this._config);
    this._config[key] = value;
    if (key === "season") this._config.profiles = this._config.seasonal_profiles[value];
    const saved = await this._saveConfig({ sync: false });
    if (!saved) {
      // A service error can occur after the backend has persisted the control.
      // Read back its actual value, while keeping the user's unsaved edits.
      this._saving = true;
      this._render();
      try {
        const actual = await this._hass.callWS({ type: "air_scheduler/config/get" });
        this._rememberSaved(actual);
        previous.enabled = actual.enabled !== false;
        previous.season = actual.season || "summer";
        previous.vacation_mode = actual.vacation_mode === true;
      } catch (_) { /* Keep the prior state if the connection is unavailable. */ }
      this._saving = false;
      this._config = previous;
      this._normalizeConfig();
      this._markDirty();
      this._render();
    }
  }

  _rememberSaved(config = this._config) {
    const draft = this._config;
    try {
      this._config = structuredClone(config);
      this._normalizeConfig();
      this._savedConfig = structuredClone(this._config);
    } finally {
      this._config = draft;
    }
  }

  async _turnOff() {
    this._syncFormToConfig();
    const draft = structuredClone(this._config);
    this._saving = true;
    this._error = "";
    this._render();
    try {
      const actual = await this._hass.callWS({ type: "air_scheduler/disable" });
      this._rememberSaved(actual);
      draft.enabled = false;
    } catch (err) {
      this._error = err.message || String(err);
      try {
        const actual = await this._hass.callWS({ type: "air_scheduler/config/get" });
        this._rememberSaved(actual);
        draft.enabled = actual.enabled !== false;
      } catch (_) { /* Leave the switch at its last known state. */ }
    } finally {
      this._config = draft;
      this._saving = false;
      this._markDirty();
      this._render();
    }
  }

  _revertChanges() {
    if (!this._savedConfig || this._saving) return;
    this._config = structuredClone(this._savedConfig);
    this._normalizeConfig();
    this._undoStack = [];
    this._dirty = false;
    this._error = "";
    this._render();
  }

  _scheduleConflict(index) {
    const schedules = this._config.schedules;
    const seconds = (time) => {
      if (this._timeToMinutes(time) === null) return null;
      const [h, m, s = 0] = time.split(":").map(Number);
      return h * 3600 + m * 60 + s;
    };
    for (let a = 0; a < schedules.length; a++) {
      for (let b = a + 1; b < schedules.length; b++) {
        if (index !== undefined && index !== a && index !== b) continue;
        const first = schedules[a], second = schedules[b];
        if (!first.enabled || !second.enabled || first.profile === second.profile) continue;
        const at = seconds(first.time);
        if (at === null || at !== seconds(second.time)) continue;
        const entity = first.entities.find((id) => second.entities.includes(id));
        const days = WEEK_VIEW_DAYS.filter((day) => first.days.includes(day) && second.days.includes(day));
        if (entity && days.length) {
          return { index: index ?? b, entity, message: `“${first.name}” and “${second.name}” use different profiles at ${this._formatMinutes(Math.floor(at / 60))} on ${days.map((day) => DAY_LABELS[day]).join(", ")} for ${this._friendlyName(entity)}. Change the time or repeat days, or disable one segment before saving.` };
        }
      }
    }
    return null;
  }

  _validationError() {
    const invalidInput = this._root.querySelector("input:invalid");
    if (invalidInput) return `Check ${invalidInput.closest("label")?.querySelector("span")?.textContent || "the highlighted field"}: ${invalidInput.validationMessage}`;
    for (const schedule of this._config.schedules) {
      if (this._timeToMinutes(schedule.time) === null) return "Choose a valid start time for every segment.";
      if (!schedule.days.length) return "Choose at least one repeat day for every segment.";
    }
    const conflict = this._scheduleConflict();
    if (conflict) {
      this._conflictError = conflict.message;
      this._tab = "schedule";
      this._selectedEntity = conflict.entity;
      this._selectedSchedule = this._config.schedules[conflict.index].id;
      return conflict.message;
    }
    for (const season of ["summer", "winter"]) {
      for (const profile of PROFILES) {
        for (const [entityId, settings] of Object.entries(this._config.seasonal_profiles[season][profile])) {
          if (NUMBER_FIELDS.some((key) => settings[key] !== undefined && !Number.isFinite(settings[key]))) {
            return `Enter valid numbers for ${this._friendlyName(entityId)} ${profile} (${season}).`;
          }
          if (settings.hvac_mode === "heat_cool" && settings.target_temp_low > settings.target_temp_high) {
            return `The low temperature must not exceed the high temperature for ${this._friendlyName(entityId)} ${profile} (${season}).`;
          }
        }
      }
    }
    if (this._config.enabled && this._config.vacation_mode) {
      const missing = this._config.entities.filter((id) => this._enabledForSeason(id) && !Object.keys(this._config.profiles.vacation[id] || {}).length);
      if (missing.length) {
        this._tab = "profiles";
        this._selectedEntity = missing[0];
        return `Add Vacation settings for ${this._config.season}: ${missing.map((id) => this._friendlyName(id)).join(", ")}. Turn Vacation off first if you need to change seasons before configuring them.`;
      }
    }
    return "";
  }

  _normalizeConfig() {
    this._config = this._config || {};
    this._config.enabled = this._config.enabled !== false;
    this._config.season = ["summer", "winter"].includes(this._config.season) ? this._config.season : "summer";
    const legacy = this._config.profiles || {};
    this._config.seasonal_profiles = this._config.seasonal_profiles || {};
    for (const season of ["summer", "winter"]) {
      this._config.seasonal_profiles[season] ||= structuredClone(legacy);
      for (const profile of PROFILES) this._config.seasonal_profiles[season][profile] ||= {};
    }
    this._config.profiles = this._config.seasonal_profiles[this._config.season];
    this._config.apply_on_start = this._config.apply_on_start !== false;
    this._config.vacation_mode = this._config.vacation_mode === true;
    this._config.entities = Array.isArray(this._config.entities)
      ? [...new Set(this._config.entities)]
      : [];
    const atHome = this._config.at_home;
    this._config.at_home = { enabled: atHome?.enabled === true, person: atHome?.person || "anyone" };
    const flags = this._config.seasonal_enabled;
    this._config.seasonal_enabled = Object.fromEntries(this._config.entities.map((id) => [id, {
      summer: flags?.[id]?.summer !== false,
      winter: flags?.[id]?.winter !== false,
    }]));
    this._config.profiles = this._config.profiles || {};
    this._config.schedules = Array.isArray(this._config.schedules)
      ? this._config.schedules
      : [];

    for (const season of ["summer", "winter"]) {
      for (const profile of PROFILES) {
        for (const entityId of this._config.entities) {
          this._config.seasonal_profiles[season][profile][entityId] ||= {};
        }
      }
    }

    const schedules = [];
    const usedScheduleIds = new Set();
    for (const schedule of this._config.schedules) {
      const targetEntities = [...new Set(
        Array.isArray(schedule.entities)
          ? schedule.entities
          : this._config.entities
      )].filter((entityId) => this._config.entities.includes(entityId));

      for (const entityId of targetEntities) {
        const name = schedule.name || "Segment";
        const normalized = {
          ...schedule,
          id: this._uniqueScheduleId(
            targetEntities.length > 1 ? `${schedule.id || name}_${entityId}` : schedule.id || name,
            usedScheduleIds
          ),
          name,
          enabled: schedule.enabled !== false,
          profile: SCHEDULE_PROFILES.includes(schedule.profile) ? schedule.profile : "home",
          time: schedule.time || "06:30",
          days: this._normalizeDays(schedule.days),
          entities: [entityId],
        };
        usedScheduleIds.add(normalized.id);
        schedules.push(normalized);
      }
    }
    this._config.schedules = schedules;
  }

  get _climateEntities() {
    const states = this._hass?.states || {};
    return Object.keys(states)
      .filter((entityId) => entityId.startsWith("climate."))
      .sort((a, b) => this._friendlyName(a).localeCompare(this._friendlyName(b)));
  }

  _friendlyName(entityId) {
    const state = this._hass?.states?.[entityId];
    return state?.attributes?.friendly_name || entityId;
  }

  _hvacModes(entityId) {
    const modes = this._hass?.states?.[entityId]?.attributes?.hvac_modes;
    return Array.isArray(modes) && modes.length ? modes : FALLBACK_HVAC_MODES;
  }

  _fanModes(entityId) {
    const modes = this._hass?.states?.[entityId]?.attributes?.fan_modes;
    return Array.isArray(modes) && modes.length ? modes : FALLBACK_FAN_MODES;
  }

  _addEntity(entityId) {
    if (!entityId || this._config.entities.includes(entityId)) {
      return;
    }
    this._config.entities.push(entityId);
    this._config.seasonal_enabled[entityId] = { summer: true, winter: true };
    for (const season of ["summer", "winter"]) {
      for (const profile of PROFILES) this._config.seasonal_profiles[season][profile][entityId] = {};
    }
    this._selectedEntity = entityId;
    this._markDirty();
    this._render();
  }

  _removeEntity(entityId) {
    this._pushUndo({
      kind: "entity", label: "Thermostat removed", entityId,
      index: this._config.entities.indexOf(entityId),
      seasons: { ...this._config.seasonal_enabled[entityId] },
      profiles: Object.fromEntries(["summer", "winter"].map((season) => [season,
        Object.fromEntries(PROFILES.map((profile) => [profile, structuredClone(this._config.seasonal_profiles[season][profile][entityId] || {})]))
      ])),
      schedules: this._config.schedules.map((schedule, index) => ({ schedule: structuredClone(schedule), index }))
        .filter(({ schedule }) => schedule.entities.includes(entityId)),
    });
    delete this._config.seasonal_enabled[entityId];
    this._config.entities = this._config.entities.filter((item) => item !== entityId);
    for (const season of ["summer", "winter"]) {
      for (const profile of PROFILES) delete this._config.seasonal_profiles[season][profile][entityId];
    }
    this._config.schedules = this._config.schedules.filter(
      (schedule) => !(schedule.entities || []).includes(entityId)
    );
    this._markDirty();
    this._render();
  }

  _setProfileValue(profile, entityId, key, value) {
    const settings = this._config.profiles[profile][entityId];
    if (value === "") {
      delete settings[key];
    } else if (NUMBER_FIELDS.includes(key)) {
      settings[key] = Number(value);
    } else {
      settings[key] = value;
    }
    if (key === "hvac_mode") {
      this._pruneDisabledSettings(profile, entityId);
    }
  }

  _isSettingDisabled(key, hvacMode) {
    if (!TEMPERATURE_FIELDS.includes(key)) {
      return false;
    }
    if (["off", "fan_only"].includes(hvacMode)) {
      return true;
    }
    if (!hvacMode) {
      return false;
    }
    if (hvacMode === "heat_cool") {
      return key === "temperature";
    }
    return key === "target_temp_low" || key === "target_temp_high";
  }

  _pruneDisabledSettings(profile, entityId) {
    const settings = this._config.profiles[profile][entityId];
    const hvacMode = settings.hvac_mode || "";
    for (const key of TEMPERATURE_FIELDS) {
      if (this._isSettingDisabled(key, hvacMode)) {
        delete settings[key];
      }
    }
  }

  _addSchedule(entityId) {
    if (!this._config.entities.includes(entityId)) {
      return;
    }
    const id = this._scheduleId(`${this._friendlyName(entityId)} Segment`);
    this._config.schedules.push({
      id,
      name: "Segment",
      enabled: true,
      profile: "home",
      time: "06:30",
      days: [...DAYS],
      entities: [entityId],
    });
    this._selectedSchedule = id;
    this._markDirty();
    this._render();
  }

  _removeSchedule(index) {
    this._pushUndo({ kind: "schedule", label: "Segment deleted", schedule: structuredClone(this._config.schedules[index]), index });
    this._config.schedules.splice(index, 1);
    this._markDirty();
    this._render();
  }

  _pushUndo(item) {
    this._undoStack.push(item);
    if (this._undoStack.length > 20) this._undoStack.shift();
  }

  _undoDelete() {
    const item = this._undoStack.pop();
    if (!item) return;
    if (item.kind === "entity") {
      const { entityId } = item;
      this._config.seasonal_enabled[entityId] ??= item.seasons;
      if (!this._config.entities.includes(entityId)) this._config.entities.splice(item.index, 0, entityId);
      for (const season of ["summer", "winter"]) {
        for (const profile of PROFILES) {
          const target = this._config.seasonal_profiles[season][profile];
          target[entityId] = { ...item.profiles[season][profile], ...target[entityId] };
        }
      }
      for (const { schedule, index } of item.schedules) {
        if (!this._config.schedules.some((s) => s.id === schedule.id)) this._config.schedules.splice(index, 0, schedule);
      }
      this._selectedEntity = entityId;
    } else if (this._config.entities.includes(item.schedule.entities[0])) {
      if (!this._config.schedules.some((s) => s.id === item.schedule.id)) this._config.schedules.splice(item.index, 0, item.schedule);
      this._selectedEntity = item.schedule.entities[0];
      this._selectedSchedule = item.schedule.id;
    }
    this._markDirty();
    this._render();
  }

  _setScheduleValue(index, key, value) {
    const schedule = this._config.schedules[index];
    if (key === "enabled") {
      schedule.enabled = value;
    } else {
      schedule[key] = value;
    }
  }

  _toggleScheduleDay(index, day) {
    const schedule = this._config.schedules[index];
    const days = new Set(schedule.days || []);
    if (days.has(day)) {
      if (days.size === 1) return;
      days.delete(day);
    } else {
      days.add(day);
    }
    schedule.days = DAYS.filter((item) => days.has(item));
    this._markDirty();
    this._render();
  }

  _scheduleId(label) {
    return this._uniqueScheduleId(label, new Set(this._config.schedules.map((schedule) => schedule.id)));
  }

  _uniqueScheduleId(label, existing) {
    const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "schedule";
    let candidate = base;
    let counter = 2;
    while (existing.has(candidate)) {
      candidate = `${base}_${counter}`;
      counter += 1;
    }
    return candidate;
  }

  _normalizeDays(days) {
    if (!Array.isArray(days) || !days.length) return [...DAYS];
    const aliases = { monday: "mon", tuesday: "tue", tues: "tue", wednesday: "wed", thursday: "thu", thur: "thu", thurs: "thu", friday: "fri", saturday: "sat", sunday: "sun" };
    const selected = new Set(days.map((day) => aliases[String(day).toLowerCase()] || String(day).toLowerCase()));
    const normalized = DAYS.filter((day) => selected.has(day));
    return normalized.length ? normalized : [...DAYS];
  }

  _scheduleEntriesForEntity(entityId) {
    return this._config.schedules
      .map((schedule, index) => ({ schedule, index }))
      .filter(({ schedule }) => (schedule.entities || []).includes(entityId));
  }

  _timeToMinutes(time) {
    const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(time || "");
    if (!match) {
      return null;
    }
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours > 23 || minutes > 59 || Number(match[3] || 0) > 59) {
      return null;
    }
    return hours * 60 + minutes;
  }

  _formatMinutes(minutes) {
    const normalized = minutes % 1440;
    const hours = Math.floor(normalized / 60);
    const mins = normalized % 60;
    const suffix = hours >= 12 ? "PM" : "AM";
    const hour = hours % 12 || 12;
    return `${hour}:${String(mins).padStart(2, "0")} ${suffix}`;
  }

  _hourLabel(hour) {
    const suffix = hour >= 12 ? "PM" : "AM";
    return `${hour % 12 || 12} ${suffix}`;
  }

  _profileLabel(profile) {
    return `${profile.charAt(0).toUpperCase()}${profile.slice(1)}`;
  }

  _temperatureSummary(entityId, profile) {
    const settings = this._config.profiles?.[profile]?.[entityId] || {};
    if (settings.hvac_mode === "off") {
      return "Off";
    }
    const unit =
      this._hass?.states?.[entityId]?.attributes?.temperature_unit ||
      this._hass?.config?.unit_system?.temperature ||
      "°";
    const formatTemp = (value) => `${value}${unit}`;
    if (settings.target_temp_low !== undefined && settings.target_temp_high !== undefined) {
      return `${settings.target_temp_low}–${formatTemp(settings.target_temp_high)}`;
    }
    if (settings.temperature !== undefined) {
      return formatTemp(settings.temperature);
    }
    if (settings.target_temp_low !== undefined) {
      return `Low ${formatTemp(settings.target_temp_low)}`;
    }
    if (settings.target_temp_high !== undefined) {
      return `High ${formatTemp(settings.target_temp_high)}`;
    }
    return settings.hvac_mode ? this._profileLabel(settings.hvac_mode.replace(/_/g, " ")) : "No temp";
  }

  _weekBlocksForEntity(entityId) {
    const transitions = [];
    for (const { schedule, index } of this._scheduleEntriesForEntity(entityId)) {
      if (schedule.enabled === false) {
        continue;
      }
      const minutes = this._timeToMinutes(schedule.time);
      if (minutes === null) {
        continue;
      }
      for (const day of schedule.days || []) {
        const dayIndex = WEEK_VIEW_DAYS.indexOf(day);
        if (dayIndex === -1) {
          continue;
        }
        transitions.push({
          day,
          dayIndex,
          minutes,
          absolute: dayIndex * 1440 + minutes,
          schedule,
          index,
        });
      }
    }

    const blocksByDay = new Map(WEEK_VIEW_DAYS.map((day) => [day, []]));
    if (!transitions.length) {
      return blocksByDay;
    }

    transitions.sort((a, b) => a.absolute - b.absolute || a.index - b.index);
    const findActiveTransition = (minute) => {
      let active = transitions[transitions.length - 1];
      for (const transition of transitions) {
        if (transition.absolute <= minute) {
          active = transition;
        } else {
          break;
        }
      }
      return active;
    };

    WEEK_VIEW_DAYS.forEach((day, dayIndex) => {
      const dayStart = dayIndex * 1440;
      const dayEnd = dayStart + 1440;
      const dayTransitions = transitions.filter((transition) => transition.dayIndex === dayIndex);
      const points = [...new Set([
        dayStart,
        ...dayTransitions
          .map((transition) => transition.absolute)
          .filter((minute) => minute > dayStart && minute < dayEnd),
        dayEnd,
      ])].sort((a, b) => a - b);

      for (let pointIndex = 0; pointIndex < points.length - 1; pointIndex += 1) {
        const start = points[pointIndex];
        const end = points[pointIndex + 1];
        if (end <= start) {
          continue;
        }
        const active = findActiveTransition(start);
        const profile = SCHEDULE_PROFILES.includes(active.schedule.profile) ? active.schedule.profile : "home";
        const blocks = blocksByDay.get(day);
        const previousBlock = blocks[blocks.length - 1];
        if (
          previousBlock &&
          previousBlock.index === active.index &&
          previousBlock.profile === profile &&
          previousBlock.endMinute === start - dayStart
        ) {
          previousBlock.endMinute = end - dayStart;
          previousBlock.height = ((end - dayStart - previousBlock.startMinute) / 1440) * 100;
          continue;
        }
        blocks.push({
          index: active.index,
          profile,
          temperature: this._temperatureSummary(entityId, profile),
          startMinute: start - dayStart,
          endMinute: end - dayStart,
          time: active.schedule.time || "06:30",
          top: ((start - dayStart) / 1440) * 100,
          height: ((end - start) / 1440) * 100,
        });
      }
    });

    return blocksByDay;
  }

  async _setVacationMode(enabled) {
    await this._setControl("vacation_mode", enabled);
  }

  _syncFormToConfig() {
    this._root.querySelectorAll("[data-profile][data-entity][data-setting]").forEach((input) => {
      if (input.disabled) {
        return;
      }
      this._setProfileValue(
        input.dataset.profile,
        input.dataset.entity,
        input.dataset.setting,
        input.value
      );
    });
    this._root.querySelectorAll("[data-schedule-field]").forEach((input) => {
      const value = input.type === "checkbox" ? input.checked : input.value;
      this._setScheduleValue(Number(input.dataset.schedule), input.dataset.scheduleField, value);
    });
    const restart = this._root.querySelector("#apply-on-start");
    if (restart) this._config.apply_on_start = restart.checked;
  }

  _icon(name) {
    return `<ha-icon icon="mdi:${name}" aria-hidden="true"></ha-icon>`;
  }

  _markDirty() {
    if (this._error === this._conflictError) this._error = "";
    const sorted = (value) => Array.isArray(value) ? value.map(sorted) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value;
    this._dirty = !this._savedConfig || JSON.stringify(sorted(this._config)) !== JSON.stringify(sorted(this._savedConfig)) || Boolean(this._root.querySelector("input:invalid"));
    const status = this._root.querySelector("[data-save-status]");
    if (status) status.textContent = this._dirty ? "Unsaved changes" : "All changes saved";
    const save = this._root.querySelector("#save");
    if (save) save.disabled = this._saving || !this._dirty;
    const revert = this._root.querySelector("[data-action=revert]");
    if (revert) revert.hidden = !this._dirty;
  }

  _visibleRooms() {
    return this._config.entities.filter((id) => this._enabledForSeason(id));
  }

  _selectValidItems(rooms) {
    if (!rooms.includes(this._selectedEntity)) {
      this._selectedEntity = rooms[0] || null;
    }
    const entries = this._scheduleEntriesForEntity(this._selectedEntity);
    if (!entries.some(({ schedule }) => schedule.id === this._selectedSchedule)) {
      this._selectedSchedule = entries[0]?.schedule.id || null;
    }
  }

  _selectedEntry() {
    return this._scheduleEntriesForEntity(this._selectedEntity)
      .find(({ schedule }) => schedule.id === this._selectedSchedule);
  }

  _unit(entityId) {
    return this._hass?.states?.[entityId]?.attributes?.temperature_unit ||
      this._hass?.config?.unit_system?.temperature || "°";
  }

  _liveTemperature(entityId) {
    const state = this._hass?.states?.[entityId];
    if (!state || ["unavailable", "unknown"].includes(state.state)) return "—";
    const value = state.attributes.current_temperature;
    return value == null ? "—" : `${value}°`;
  }

  _liveAction(entityId) {
    const state = this._hass?.states?.[entityId];
    if (!state || ["unavailable", "unknown"].includes(state.state)) return "Unavailable";
    return this._profileLabel(String(state.attributes.hvac_action || state.state).replace(/_/g, " "));
  }

  _scheduledProfiles(now = new Date()) {
    // Resolve all room labels in one pass, without constructing timeline blocks.
    const profiles = new Map();
    if (!this._config.enabled || this._config.vacation_mode) return profiles;
    const timeZone = this._hass.config?.time_zone;
    if (!timeZone) return profiles;
    if (this._clockZone !== timeZone) {
      try {
        this._clockFormat = new Intl.DateTimeFormat("en-US", {
          timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
        });
      } catch (_) {
        return profiles;
      }
      this._clockZone = timeZone;
    }
    const parts = this._clockFormat.formatToParts(now);
    const part = (type) => parts.find((p) => p.type === type).value;
    const today = WEEK_VIEW_DAYS.indexOf(part("weekday").toLowerCase());
    const current = today * 86400 + Number(part("hour")) * 3600 + Number(part("minute")) * 60 + Number(part("second"));
    const ages = new Map();
    for (const schedule of this._config.schedules) {
      if (!schedule.enabled) continue;
      const minutes = this._timeToMinutes(schedule.time);
      if (minutes === null) continue;
      const start = minutes * 60 + Number(schedule.time.split(":")[2] || 0);
      for (const day of schedule.days) {
        const age = (current - WEEK_VIEW_DAYS.indexOf(day) * 86400 - start + 604800) % 604800;
        for (const id of schedule.entities) {
          if (age <= (ages.get(id) ?? Infinity)) {
            ages.set(id, age);
            profiles.set(id, schedule.profile);
          }
        }
      }
    }
    return profiles;
  }

  _refreshLiveState() {
    if (!this._config) return;
    const picker = this._root.querySelector("#home-person");
    if (picker) {
      const options = this._personOptions();
      if (options !== this._lastPersonOptions) {
        picker.innerHTML = options;
        this._lastPersonOptions = options;
      }
      this._root.querySelector("[data-home-status]").textContent = this._presenceStatus();
    }
    this._root.querySelectorAll("[data-live-temperature]").forEach((node) => {
      node.textContent = this._liveTemperature(node.dataset.liveTemperature);
    });
    this._root.querySelectorAll("[data-live-action]").forEach((node) => {
      node.textContent = this._liveAction(node.dataset.liveAction);
    });
    const rooms = this._root.querySelectorAll("[data-scheduled]");
    if (!rooms.length) return;
    const profiles = this._scheduledProfiles();
    rooms.forEach((node) => {
      node.textContent = this._scheduleStatus(node.dataset.scheduled, profiles);
    });
  }

  _enabledForSeason(id) {
    return this._config.seasonal_enabled[id][this._config.season];
  }

  _scheduleStatus(entityId, profiles = this._scheduledProfiles()) {
    if (!this._config.enabled) return "Scheduler off";
    if (!this._enabledForSeason(entityId)) return `Off for ${this._config.season}`;
    if (this._config.vacation_mode) return "Vacation hold";
    const profile = profiles.get(entityId);
    if (profile === "away" && this._config.at_home.enabled && this._someoneHome()) return "Home (Away overridden)";
    return profile ? `Scheduled: ${this._profileLabel(profile)}` : "No active segments";
  }

  _render() {
    if (!this._config) {
      this._root.innerHTML = `${this._style()}<header class="topbar">${this._menuButton()}<strong>Air Scheduler</strong></header><main><div class="notice" role="${this._error ? "alert" : "status"}">${this._escape(this._error || "Loading Air Scheduler…")}${this._error ? '<button data-action="reload">Retry</button>' : ""}</div></main>`;
      return;
    }
    const rooms = this._visibleRooms();
    this._selectValidItems(rooms);
    const config = this._config;
    const selected = this._selectedEntry();
    const inlineConflict = this._tab === "schedule" && selected ? this._scheduleConflict(selected.index) : null;
    this._root.innerHTML = `${this._style()}
      <header class="topbar">
        ${this._menuButton()}<strong>Air Scheduler</strong>
        <div class="top-actions">
          <button class="power-switch" role="switch" aria-checked="${config.enabled}" aria-label="Air Scheduler" data-action="power" ${this._saving ? "disabled" : ""}>
            ${this._icon("power")}<span>${config.enabled ? "On" : "Off"}</span><span class="switch-track"><span></span></span>
          </button>
          <span class="save-status" data-save-status role="status" aria-live="polite">${this._saving ? "Saving…" : this._dirty ? "Unsaved changes" : "All changes saved"}</span>
          <button class="quiet revert" data-action="revert" ${!this._dirty ? "hidden" : ""} ${this._saving ? "disabled" : ""}>Revert</button>
          <button class="primary" id="save" data-action="save" ${this._saving || !this._dirty ? "disabled" : ""}>${this._icon("check")}${this._saving ? "Saving…" : "Save"}</button>
        </div>
      </header>
      <main>
        ${this._error && this._error !== inlineConflict?.message ? `<div class="notice error" role="alert">${this._escape(this._error)}</div>` : ""}
        <fieldset ${this._saving ? "disabled" : ""}>
          <div class="heading">
            <nav class="tabs" aria-label="Working area">
              ${[["schedule", "calendar-month", "Schedule"], ["profiles", "tune", "State settings"], ["manage", "cog-outline", "Thermostats"]].map(([tab, icon, label]) => `<button data-tab="${tab}" aria-pressed="${this._tab === tab}">${this._icon(icon)}${label}</button>`).join("")}
            </nav>
            <div class="mode-controls">
              <div class="season-switch" role="group" aria-label="Active season">
                ${["summer", "winter"].map((season) => `<button data-season="${season}" aria-pressed="${config.season === season}">${this._icon(season === "summer" ? "white-balance-sunny" : "snowflake")}${this._profileLabel(season)}</button>`).join("")}
              </div>
              <button data-action="vacation" class="${config.vacation_mode ? "vacation-selected" : ""}" aria-pressed="${config.vacation_mode}" ${!config.entities.length ? "disabled" : ""}>${this._icon("airplane")}Vacation</button>
            </div>
          </div>
          ${!config.enabled ? `<div class="notice off-notice" role="status">${this._icon("power")}<div><strong>Air Scheduler is off</strong>Scheduled changes and manual profile actions are stopped. Thermostats keep their current settings.${config.vacation_mode ? " Vacation hold will resume when you turn Air Scheduler on." : ""}</div></div>` : config.vacation_mode ? `<div class="notice vacation-notice"><div><strong>Vacation mode is on</strong>Each enabled thermostat holds its ${config.season} Vacation settings. Scheduled changes are paused.</div><button data-action="vacation">Resume schedule</button></div>` : ""}
          <div class="working-area${config.enabled ? "" : " paused"}">
          ${this._tab === "manage" ? this._renderManage() : rooms.length ? `
            <div class="room-layout">
              ${this._renderRooms(rooms)}
              <div class="room-content">
                ${this._tab === "profiles" ? this._renderProfileGrid() : this._renderSchedules()}</div>
            </div>
          ` : config.entities.length ? `
            <section class="panel empty"><h2>No thermostats enabled for ${this._profileLabel(config.season)}</h2>
              <p>Enable a thermostat for this season or switch seasons.</p>
              <button data-tab="manage">Manage thermostats</button>
            </section>
          ` : `<section class="panel empty"><h2>Start with a thermostat</h2><p>Add a climate entity, then build your weekly schedule.</p>${this._entityPicker()}</section>`}
          <footer><label class="check"><input type="checkbox" id="apply-on-start" ${config.apply_on_start ? "checked" : ""}>Apply current schedule on HA restart</label><span>One weekly schedule · ${this._profileLabel(config.season)} profile settings</span></footer>
          </div>
        </fieldset>
        ${this._undoStack.length ? `<div class="edit-feedback" role="status"><span>${this._escape(this._undoStack.at(-1).label)}</span><button class="quiet" data-action="undo" ${this._saving ? "disabled" : ""}>Undo</button></div>` : ""}
      </main>`;
  }

  _menuButton() {
    return `<button class="menu-button quiet" data-action="menu" aria-label="Open Home Assistant sidebar">${this._icon("menu")}</button>`;
  }

  _renderRooms(rooms = this._visibleRooms()) {
    const profiles = this._scheduledProfiles();
    return `<div class="room-cards" aria-label="Thermostats">${rooms.map((id) => {
      const scheduled = this._scheduleStatus(id, profiles);
      return `<button class="room-card" data-room="${this._escape(id)}" aria-pressed="${id === this._selectedEntity}"><span class="room-head"><strong>${this._escape(this._friendlyName(id))}</strong>${this._icon("thermostat")}</span><span class="room-temperature"><span data-live-temperature="${this._escape(id)}">${this._escape(this._liveTemperature(id))}</span><small>${this._escape(this._unit(id).replace("°", ""))}</small></span><span class="room-foot"><span data-live-action="${this._escape(id)}">${this._escape(this._liveAction(id))}</span> · <span data-scheduled="${this._escape(id)}">${scheduled}</span></span></button>`;
    }).join("")}</div><label class="mobile-room field"><span>Thermostat</span><select data-room-picker>${rooms.map((id) => `<option value="${this._escape(id)}" ${id === this._selectedEntity ? "selected" : ""}>${this._escape(this._friendlyName(id))}</option>`).join("")}</select></label>`;
  }

  _renderSchedules() {
    const entries = this._scheduleEntriesForEntity(this._selectedEntity);
    const disabled = entries.filter(({ schedule }) => !schedule.enabled);
    return `<div class="workspace"><section class="panel schedule-panel">
      <div class="panel-head"><div class="view-switch" role="group" aria-label="Weekly schedule view">${["timeline", "week"].map((key) =>
        `<button data-view="${key}" aria-pressed="${this._scheduleView === key}">${this._profileLabel(key)}</button>`).join("")}</div><button class="quiet" data-action="add-segment">${this._icon("plus")}<span>Segment</span></button></div>
      ${entries.length ? `<div class="legend">${SCHEDULE_PROFILES.map((p) => `<span><i class="swatch profile-${p}"></i>${this._profileLabel(p)}</span>`).join("")}</div>${this._renderWeekView(this._selectedEntity)}<p class="calendar-caption">Select a block to edit its repeating segment. Temperatures use ${this._config.season} settings.</p>` : '<div class="empty"><p>No segments yet. Add a segment to get started.</p></div>'}
      ${disabled.length ? `<div class="disabled-segments" role="group" aria-label="Disabled segments">
        <small>Disabled</small>${disabled.map(({ schedule, index }) =>
          `<button data-select-schedule="${index}" aria-pressed="${schedule.id === this._selectedSchedule}">${this._escape(schedule.name)} · ${this._escape(schedule.time)}</button>`
        ).join("")}
      </div>` : ""}
      ${entries.length && disabled.length === entries.length ? '<div class="empty">All segments are disabled. The scheduler will leave this thermostat unchanged.</div>' : ""}
    </section>${this._renderInspector()}</div>`;
  }

  _blockDescription(day, b, schedule) {
    return `${DAY_LABELS[day]} ${this._formatMinutes(b.startMinute)} to ${this._formatMinutes(b.endMinute)}: ${this._profileLabel(b.profile)} ${b.temperature}. Edit ${schedule.name}`;
  }

  _renderWeekView(entityId) {
    const blocks = this._weekBlocksForEntity(entityId);
    if (this._scheduleView === "timeline") {
      return `<div class="week-view timeline" aria-label="${this._escape(this._friendlyName(entityId))} weekly timeline">
        <div class="axis">${[0, 6, 12, 18, 24].map(h => `<span>${this._hourLabel(h % 24)}</span>`).join("")}</div>
        ${WEEK_VIEW_DAYS.map(day => `<div class="lane"><strong>${DAY_LABELS[day]}</strong><div class="track">
          ${blocks.get(day).map(b => {
            const schedule = this._config.schedules[b.index];
            const label = this._profileLabel(b.profile);
            const description = this._blockDescription(day, b, schedule);
            return `<button class="week-block profile-${b.profile} ${schedule.id === this._selectedSchedule ? "selected-block" : ""}"
              data-select-schedule="${b.index}" style="left:${b.top}%;width:${b.height}%"
              aria-label="${this._escape(description)}" title="${this._escape(description)}">
              <strong>${label}</strong><small> · ${this._escape(b.temperature)}</small>
            </button>`;
          }).join("")}
        </div></div>`).join("")}
      </div>`;
    }
    return `<div class="week-view" aria-label="${this._escape(this._friendlyName(entityId))} weekly schedule"><div class="week-header"><div></div>${WEEK_VIEW_DAYS.map((day) => `<div>${DAY_LABELS[day]}</div>`).join("")}</div><div class="week-body"><div class="time-rail">${[0, 6, 12, 18, 24].map((h) => `<span style="top:${h / 24 * 100}%">${h === 24 ? "12 AM" : this._hourLabel(h)}</span>`).join("")}</div>${WEEK_VIEW_DAYS.map((day) => `<div class="week-column">${blocks.get(day).map((b) => {
      const schedule = this._config.schedules[b.index];
      const description = this._blockDescription(day, b, schedule);
      return `<button class="week-block profile-${b.profile} ${schedule.id === this._selectedSchedule ? "selected-block" : ""}" data-select-schedule="${b.index}" style="top:${b.top}%;height:calc(${b.height}% - 2px)" aria-label="${this._escape(description)}" title="${this._escape(description)}"><strong>${this._profileLabel(b.profile)}</strong>${b.height >= 13 ? `<small>${this._escape(b.temperature)}</small>` : ""}</button>`;
    }).join("")}</div>`).join("")}</div></div>`;
  }

  _renderInspector() {
    const entry = this._selectedEntry();
    if (!entry) return `<aside class="panel inspector empty"><h2>No segment selected</h2><p>Add a segment to set its time, profile and repeat days.</p></aside>`;
    const { schedule: s, index } = entry;
    const conflict = this._scheduleConflict(index);
    return `<aside class="panel inspector" aria-label="Segment editor"><div class="eyebrow">Edit segment</div><h2 data-editor-heading>${this._escape(s.name)}</h2>
      <label class="field"><span>Name</span><input data-schedule="${index}" data-schedule-field="name" value="${this._escape(s.name)}"></label>
      <label class="field"><span>Starts at</span><input type="time" step="${s.time.split(":").length === 3 ? 1 : 60}" data-schedule="${index}" data-schedule-field="time" value="${this._escape(s.time)}" required></label>
      <label class="field"><span>Profile</span><select data-schedule="${index}" data-schedule-field="profile">${SCHEDULE_PROFILES.map((p) => `<option value="${p}" ${s.profile === p ? "selected" : ""}>${this._profileLabel(p)}</option>`).join("")}</select></label>
      <small class="edit-warning" data-conflict-warning role="${this._error && this._error === conflict?.message ? "alert" : "status"}" ${conflict ? "" : "hidden"}>${this._escape(conflict?.message || "")}</small>
      <div class="repeat"><span class="field-caption">Repeat on</span><div class="days">${WEEK_VIEW_DAYS.map((d) => `<button data-schedule-day="${index}:${d}" aria-pressed="${s.days.includes(d)}" aria-label="${DAY_LABELS[d]}" ${s.days.length === 1 && s.days.includes(d) ? "disabled" : ""}>${DAY_LABELS[d].slice(0, 1)}</button>`).join("")}</div>
      </div>
      <div class="profile-summary"><strong>${this._escape(this._temperatureSummary(this._selectedEntity, s.profile))}</strong><small>${this._profileLabel(s.profile)} settings · ${this._profileLabel(this._config.season)}</small></div>
      <label class="check"><input type="checkbox" data-schedule="${index}" data-schedule-field="enabled" ${s.enabled ? "checked" : ""}>Segment enabled</label>
      <div class="inspector-actions"><button class="quiet danger" data-action="delete-segment">${this._icon("trash-can-outline")}Delete</button><button data-action="duplicate-segment">${this._icon("content-copy")}Duplicate</button></div>
      <small class="editor-help">Edits update the preview. Save to activate them.</small>
    </aside>`;
  }

  _renderProfileGrid() {
    return `<div class="profile-intro"><h2>${this._escape(this._friendlyName(this._selectedEntity))} · ${this._profileLabel(this._config.season)} settings</h2><small>Season changes use these settings with the same weekly schedule. Changing seasons saves immediately and applies while Air Scheduler is on.</small></div><div class="profile-grid">${PROFILES.map((profile) => this._renderProfileCell(profile, this._selectedEntity)).join("")}</div>`;
  }

  _settingField(profile, entityId, key, label) {
    const settings = this._config.profiles[profile][entityId];
    const attrs = `data-profile="${profile}" data-entity="${this._escape(entityId)}" data-setting="${key}"`;
    let control;
    if (key === "hvac_mode") {
      const modes = [...new Set([...this._hvacModes(entityId), ...(settings[key] ? [settings[key]] : [])])];
      control = `<select ${attrs}><option value="">Do not change</option>${modes.map((mode) => `<option value="${this._escape(mode)}" ${settings[key] === mode ? "selected" : ""}>${this._escape(this._profileLabel(mode.replace(/_/g, " ")))}</option>`).join("")}</select>`;
    } else {
      const numeric = NUMBER_FIELDS.includes(key);
      const climate = this._hass.states[entityId]?.attributes || {};
      const limits = TEMPERATURE_FIELDS.includes(key) ? `step="${this._escape(climate.target_temp_step || "any")}" ${climate.min_temp != null ? `min="${Number(climate.min_temp)}"` : ""} ${climate.max_temp != null ? `max="${Number(climate.max_temp)}"` : ""}` : key === "humidity" ? 'min="0" max="100" step="1"' : "";
      control = `<input ${attrs} type="${numeric ? "number" : "text"}" value="${this._escape(settings[key] ?? "")}" ${limits} ${key === "fan_mode" ? `list="fan-${profile}"` : ""}>${key === "fan_mode" ? `<datalist id="fan-${profile}">${this._fanModes(entityId).map((mode) => `<option value="${this._escape(mode)}"></option>`).join("")}</datalist>` : ""}`;
    }
    return `<label class="field"><span>${label}</span>${control}</label>`;
  }

  _renderProfileCell(profile, entityId) {
    const settings = this._config.profiles[profile][entityId];
    const mode = settings.hvac_mode || "";
    const unit = this._escape(this._unit(entityId));
    const temperatures = TEMPERATURE_FIELDS.filter((key) => !this._isSettingDisabled(key, mode));
    return `<section class="panel profile-card"><div class="profile-head"><h2>${this._icon({ home: "home-outline", away: "exit-run", sleep: "weather-night", vacation: "airplane" }[profile])}${this._profileLabel(profile)}</h2><span class="pill profile-${profile === "vacation" ? "away" : profile}">${this._escape(this._temperatureSummary(entityId, profile))}</span></div>
      ${this._settingField(profile, entityId, "hvac_mode", "HVAC mode")}
      ${temperatures.length ? `<div class="temperature-fields">${temperatures.map((key) => this._settingField(profile, entityId, key, `${{ temperature: "Target", target_temp_low: "Heat to", target_temp_high: "Cool to" }[key]} · ${unit}`)).join("")}</div>` : '<div class="profile-summary"><small>No temperature target for this mode</small></div>'}
      ${this._settingField(profile, entityId, "fan_mode", "Fan mode")}
      <details><summary>Advanced settings</summary>${this._settingField(profile, entityId, "preset_mode", "Preset mode")}${this._settingField(profile, entityId, "humidity", "Humidity · %")}</details>
      <small class="profile-note">${profile === "vacation" ? "Held until Vacation mode is turned off" : "Applied by scheduled segments"}</small>
    </section>`;
  }

  _entityPicker() {
    const available = this._climateEntities.filter((id) => !this._config.entities.includes(id));
    return `<div class="entity-add"><label class="field"><span>Add thermostat</span><select id="entity-picker" ${available.length ? "" : "disabled"}><option value="">${available.length ? "Choose a climate entity…" : "No additional climate entities"}</option>${available.map((id) => `<option value="${this._escape(id)}">${this._escape(this._friendlyName(id))}</option>`).join("")}</select></label><button data-action="add-entity" ${available.length ? "" : "disabled"}>${this._icon("plus")}Add</button></div>`;
  }

  _personIds() {
    return Object.keys(this._hass.states).filter(id => id.startsWith("person."));
  }

  _someoneHome() {
    const person = this._config.at_home.person;
    const ids = person === "anyone" ? this._personIds() : [person];
    return ids.some(id => this._hass.states[id]?.state === "home");
  }

  _personOptions() {
    const selected = this._config.at_home.person;
    const ids = this._personIds().sort((a, b) => this._friendlyName(a).localeCompare(this._friendlyName(b)));
    if (selected !== "anyone" && !ids.includes(selected)) ids.push(selected);
    return ["anyone", ...ids].map(id => {
      const label = id === "anyone" ? "Anyone" : this._hass.states[id] ? this._friendlyName(id) : `${id} (unavailable)`;
      return `<option value="${this._escape(id)}" ${id === selected ? "selected" : ""}>${this._escape(label)}</option>`;
    }).join("");
  }

  _presenceStatus() {
    const { person } = this._config.at_home;
    if (person === "anyone") {
      if (!this._personIds().length) return "No people configured in Home Assistant";
      return this._someoneHome() ? "Someone is home" : "Nobody detected at home";
    }
    const state = this._hass.states[person]?.state;
    if (!state || ["unknown", "unavailable"].includes(state)) return "Presence unavailable";
    return state === "home" ? "Home" : "Away";
  }

  _renderAtHome() {
    const { enabled } = this._config.at_home;
    this._lastPersonOptions = this._personOptions();
    return `<section class="panel at-home" aria-label="At Home override">
      <div><h2>At Home</h2>
        <small>Use Home instead of scheduled Away while the selected person is home. Anyone includes all Home Assistant people.</small>
      </div>
      <label class="field"><span>Person</span><select id="home-person">${this._lastPersonOptions}</select>
        <small data-home-status aria-live="polite">${this._presenceStatus()}</small>
      </label>
      <button role="switch" aria-label="At Home override" data-action="at-home" aria-checked="${enabled}">
        <span>${enabled ? "On" : "Off"}</span><span class="switch-track" aria-hidden="true"><span></span></span>
      </button>
    </section>`;
  }

  _renderManage() {
    const rows = this._config.entities.map((id) => {
      const name = this._escape(this._friendlyName(id));
      const entity = this._escape(id);
      const switches = ["summer", "winter"].map((season) => {
        const label = this._profileLabel(season);
        return `<button class="season-toggle" role="switch" data-thermostat="${entity}" data-season-toggle="${season}"
          aria-label="${label} for ${name}" aria-checked="${this._config.seasonal_enabled[id][season]}">
          ${label}<span class="switch-track" aria-hidden="true"><span></span></span>
        </button>`;
      }).join("");
      return `<div class="managed-row">
        <div><strong>${name}</strong><small>${entity}</small></div>
        <button class="danger" data-remove-entity="${entity}">Remove</button>
        ${switches}
      </div>`;
    }).join("");
    return `<section class="panel manage-panel">
      <div class="panel-head"><div><h2>Managed thermostats</h2>
        <small>Choose when Air Scheduler controls each thermostat. Save to apply changes. Disabled thermostats keep their current settings.</small>
        <small>Removing a thermostat removes its segments and both seasons’ settings.</small>
      </div></div>
      <div class="manage-body">${this._entityPicker()}${rows}</div>
    </section>${this._renderAtHome()}<div class="settings-note"><p>Turning off saves only the power state and keeps your draft. Turning on, season and Vacation changes save all edits immediately.</p><p>Summer and Winter each keep their own Home, Away, Sleep and Vacation settings. Turning Air Scheduler off leaves thermostats unchanged.</p></div>`;
  }

  _handleClick(event) {
    const button = event.target.closest("button");
    if (!button || button.disabled) return;
    if (button.dataset.action === "menu") {
      this.dispatchEvent(new CustomEvent("hass-toggle-menu", { bubbles: true, composed: true }));
      return;
    }
    if (this._saving) return;
    const data = button.dataset;
    if (data.action === "reload") { this._loadConfig(); return; }
    if (!this._config) return;
    this._syncFormToConfig();
    if (data.seasonToggle) {
      const flags = this._config.seasonal_enabled[data.thermostat];
      flags[data.seasonToggle] = !flags[data.seasonToggle];
      button.setAttribute("aria-checked", String(flags[data.seasonToggle]));
      this._markDirty();
    } else if (data.view) {
      this._scheduleView = data.view;
      this._render();
    } else if (data.season) {
      if (data.season !== this._config.season) this._setControl("season", data.season);
    } else if (data.tab) {
      this._tab = data.tab;
      this._render();
    } else if (data.room) {
      this._selectedEntity = data.room;
      this._selectedSchedule = null;
      this._render();
    } else if (data.selectSchedule !== undefined) {
      this._selectedSchedule = this._config.schedules[Number(data.selectSchedule)].id;
      this._render();
      const editor = this._root.querySelector(".inspector");
      if (editor && (this.clientWidth <= 760 || this.hasAttribute("narrow") || editor.getBoundingClientRect().top >= this.getBoundingClientRect().bottom)) {
        editor.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
      }
    } else if (data.scheduleDay) {
      const [index, day] = data.scheduleDay.split(":");
      this._toggleScheduleDay(Number(index), day);
    } else if (data.removeEntity) {
      this._removeEntity(data.removeEntity);
    } else {
      switch (data.action) {
        case "at-home": {
          const override = this._config.at_home;
          override.enabled = !override.enabled;
          button.setAttribute("aria-checked", String(override.enabled));
          button.firstElementChild.textContent = override.enabled ? "On" : "Off";
          this._markDirty();
          break;
        }
        case "revert": this._revertChanges(); break;
        case "undo": this._undoDelete(); break;
        case "save": this._saveConfig(); break;
        case "power": this._setControl("enabled", !this._config.enabled); break;
        case "vacation": this._setVacationMode(!this._config.vacation_mode); break;
        case "add-entity": this._addEntity(this._root.querySelector("#entity-picker")?.value); break;
        case "add-segment": this._addSchedule(this._selectedEntity); break;
        case "delete-segment": {
          const entry = this._selectedEntry();
          if (entry) this._removeSchedule(entry.index);
          break;
        }
        case "duplicate-segment": {
          const entry = this._selectedEntry();
          if (!entry) break;
          const copy = structuredClone(entry.schedule);
          copy.id = this._scheduleId(copy.name);
          copy.name += " copy";
          this._config.schedules.push(copy);
          this._selectedSchedule = copy.id;
          this._markDirty();
          this._render();
          break;
        }
      }
    }
  }

  _handleInput(event) {
    const input = event.target;
    if (this._saving || !this._config) return;
    if (input.dataset.setting) {
      this._setProfileValue(input.dataset.profile, input.dataset.entity, input.dataset.setting, input.value);
      this._markDirty();
    } else if (input.dataset.scheduleField) {
      this._setScheduleValue(Number(input.dataset.schedule), input.dataset.scheduleField, input.type === "checkbox" ? input.checked : input.value);
      this._markDirty();
      const heading = this._root.querySelector("[data-editor-heading]");
      if (heading && input.dataset.scheduleField === "name") heading.textContent = input.value;
    } else if (input.id === "home-person") {
      this._config.at_home.person = input.value;
      this._root.querySelector("[data-home-status]").textContent = this._presenceStatus();
      this._markDirty();
    } else if (input.id === "apply-on-start") {
      this._config.apply_on_start = input.checked;
      this._markDirty();
    }
  }

  _handleChange(event) {
    const input = event.target;
    if (this._saving || !this._config) return;
    this._handleInput(event);
    const warning = this._root.querySelector("[data-conflict-warning]");
    if (warning) {
      const conflict = this._scheduleConflict(this._selectedEntry()?.index);
      warning.textContent = conflict?.message || "";
      warning.hidden = !conflict;
    }
    if (input.dataset.scheduleField === "enabled") {
      this._render();
    } else if (input.matches("[data-room-picker]")) {
      this._selectedEntity = input.value;
      this._selectedSchedule = null;
      this._render();
    } else if (input.dataset.setting === "hvac_mode") {
      this._render();
    } else if (input.dataset.setting || input.dataset.scheduleField) {
      // Update dependent previews without replacing the focused form control.
      if (this._tab === "schedule") {
        const calendar = this._root.querySelector(".week-view");
        if (calendar) calendar.outerHTML = this._renderWeekView(this._selectedEntity);
        const entry = this._selectedEntry();
        if (entry && !entry.schedule.enabled) {
          const button = this._root.querySelector(`.disabled-segments [data-select-schedule="${entry.index}"]`);
          if (button) button.textContent = `${entry.schedule.name} · ${entry.schedule.time}`;
        }
        const summary = this._root.querySelector(".profile-summary strong");
        const caption = this._root.querySelector(".profile-summary small");
        const s = entry?.schedule;
        if (summary && s) summary.textContent = this._temperatureSummary(this._selectedEntity, s.profile);
        if (caption && s) caption.textContent = `${this._profileLabel(s.profile)} settings · ${this._profileLabel(this._config.season)}`;
      } else if (input.dataset.profile) {
        const summary = input.closest(".profile-card")?.querySelector(".pill");
        if (summary) summary.textContent = this._temperatureSummary(this._selectedEntity, input.dataset.profile);
      }
    }
  }

  _escape(value) {
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  _style() {
    return `<style>
      :host {
        --as-bg:var(--primary-background-color,#f4f6f8); --as-surface:var(--card-background-color,#fff);
        --as-text:var(--primary-text-color,#202e3c); --as-muted:var(--secondary-text-color,#637385);
        --as-line:var(--divider-color,#e1e7ed); --as-accent:var(--air-scheduler-accent-color,#087e8b);
        --as-accent-bg:color-mix(in srgb,var(--as-accent) 12%,var(--as-surface));
        --as-soft:color-mix(in srgb,var(--as-text) 3%,var(--as-surface)); --as-on:#fff;
        --as-home:color-mix(in srgb,#42a886 19%,var(--as-surface));
        --as-away:color-mix(in srgb,#dba74b 23%,var(--as-surface));
        --as-sleep:color-mix(in srgb,#9580cb 21%,var(--as-surface));
        display:block; width:100%; min-width:0; height:100%; overflow:auto;
        color:var(--as-text); background:var(--as-bg); font:14px/1.45 var(--paper-font-body1_-_font-family,Roboto,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);
        container:air-panel / inline-size; box-sizing:border-box;
      }
      :host([dark]) {--as-accent:var(--air-scheduler-accent-color,#69d3dc);--as-on:#102b30;}
      * {box-sizing:border-box;}
      [hidden] {display:none !important;}
      button,input,select {font:inherit;color:inherit;}
      button {display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:38px;padding:8px 12px;border:1px solid var(--as-line);border-radius:7px;background:var(--as-surface);cursor:pointer;line-height:1.3;}
      button:hover:not(:disabled) {background:var(--as-soft);}
      button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible {outline:2px solid var(--as-accent);outline-offset:3px;}
      button:disabled {opacity:.5;cursor:default;}
      button.primary {background:var(--as-accent);border-color:var(--as-accent);color:var(--as-on);}
      button.quiet {background:transparent;border-color:transparent;}
      button.danger {color:var(--error-color,#c43b38);}
      ha-icon {display:inline-flex;align-items:center;justify-content:center;--mdc-icon-size:18px;width:18px;height:18px;flex-shrink:0;}
      h1,h2,p {margin:0;}
      h1 {font-size:27px;line-height:1.2;letter-spacing:-.7px;font-weight:600;}
      h2 {font-size:16px;line-height:1.4;letter-spacing:-.2px;font-weight:600;}
      small {font-size:12px;color:var(--as-muted);}
      .topbar {position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:12px;min-height:66px;padding:12px 24px;background:var(--as-surface);border-bottom:1px solid var(--as-line);}
      .topbar>strong {font-size:18px;font-weight:600;letter-spacing:-.3px;white-space:nowrap;}
      .top-actions {display:flex;align-items:center;gap:14px;margin-left:auto;}
      .save-status {font-size:12px;color:var(--as-muted);}
      .revert {font-size:12px;padding:8px;}
      .edit-warning {display:block;color:var(--error-color,#c43b38);margin-bottom:14px;}
      .edit-feedback {position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:10;display:flex;align-items:center;gap:20px;max-width:calc(100% - 24px);padding:8px 14px;border:1px solid var(--as-line);border-radius:8px;background:var(--as-surface);box-shadow:0 4px 20px #0002;font-size:13px;}
      .edit-feedback button {color:var(--as-accent);}
      .menu-button {padding:8px;}
      .power-switch {padding:5px 9px;border:0;background:transparent;gap:7px;}
      .switch-track {display:flex;align-items:center;width:32px;height:19px;background:var(--as-muted);border-radius:20px;padding:3px;}
      .switch-track>span {width:13px;height:13px;border-radius:50%;background:var(--as-surface);}
      [role=switch][aria-checked=true] .switch-track {background:var(--as-accent);justify-content:flex-end;}
      main {max-width:1540px;margin:0 auto;padding:26px;}
      fieldset {border:0;padding:0;margin:0;min-width:0;}
      .heading {display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px;}
      .mode-controls {display:flex;gap:10px;flex-wrap:wrap;}
      .season-switch {display:flex;border:1px solid var(--as-line);border-radius:8px;padding:3px;gap:3px;background:var(--as-surface);}
      .season-switch button {border:0;background:transparent;min-height:32px;padding:6px 10px;color:var(--as-muted);}
      .season-switch button[aria-pressed=true] {color:var(--as-accent);background:var(--as-accent-bg);}
      .vacation-selected {background:var(--as-away);}
      .tabs {display:flex;gap:20px;border-bottom:1px solid var(--as-line);}
      .tabs button {background:transparent;border:0;border-bottom:2px solid transparent;border-radius:0;padding:10px 0;color:var(--as-muted);}
      .tabs button[aria-pressed=true] {color:var(--as-accent);border-bottom-color:var(--as-accent);}
      .room-layout {display:grid;grid-template-columns:clamp(164px,18cqi,220px) minmax(0,1fr);gap:16px;align-items:start;}
      .room-cards {display:grid;grid-template-columns:minmax(0,1fr);gap:10px;}
      .room-content {min-width:0;}
      .working-area.paused {filter:grayscale(78%);opacity:.86;--as-muted:color-mix(in srgb,var(--as-text) 82%,var(--as-surface));}
      .working-area.paused:focus-within {opacity:.92;}
      .notice.off-notice {justify-content:flex-start;background:var(--as-surface);border-left:4px solid var(--as-muted);}
      .power-switch[aria-checked=false] {background:var(--as-soft);border:1px solid var(--as-line);font-weight:600;}
      .view-switch {display:flex;flex-wrap:wrap;gap:2px;}
      .view-switch button {padding:6px 10px;min-height:32px;border:none;font-size:13px;color:var(--as-muted);}
      .view-switch button[aria-pressed=true],.disabled-segments button[aria-pressed=true],.room-card[aria-pressed=true] {background:var(--as-accent-bg);color:var(--as-accent);}
      .schedule-panel .panel-head {flex-wrap:wrap;padding:12px 16px;gap:6px;}
      .schedule-panel .panel-head button.quiet {color:var(--as-accent);}
      .week-view.timeline {padding:12px 16px 16px;--day:40px;}
      .axis {margin-left:var(--day);display:grid;grid-template-columns:1fr 2fr 2fr 2fr 1fr;font-size:11px;text-align:center;color:var(--as-muted);}
      .axis span:first-child {text-align:left;}
      .axis span:last-child {text-align:right;}
      .lane {display:grid;grid-template-columns:var(--day) 1fr;align-items:center;margin-top:5px;font-size:12px;}
      .track {position:relative;height:clamp(36px,4cqi,46px);background:var(--as-soft);}
      .track button.week-block {container:segment / inline-size;height:100%;min-height:0;padding:0;flex-direction:row;align-items:center;justify-content:center;border-radius:6px;border-inline:1px solid var(--as-surface);white-space:nowrap;}
      .track button.week-block small {display:block;overflow:hidden;text-overflow:ellipsis;}
      @container segment (max-width:108px) {.track button.week-block small {display:none;}}
      @container segment (max-width:40px) {.track button.week-block strong {display:none;}}
      .track button.week-block:hover {box-shadow:inset 0 0 0 1px var(--as-accent);}
      .track button.selected-block {box-shadow:inset 0 0 0 2px var(--as-accent);}
      .track button.week-block:focus-visible {outline-offset:-3px;}
      @container air-panel (min-width:761px) {
        .inspector:not(.empty) {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;align-items:center;}
        .inspector .field,.inspector .days,.inspector .profile-summary {margin:0;}
        .inspector .eyebrow,.inspector [data-editor-heading] {display:none;}
        .inspector .repeat,.inspector .inspector-actions {grid-column:span 2;}
        .inspector .editor-help,.inspector .edit-warning {grid-column:1/-1;margin:0;}
        .inspector .inspector-actions {justify-content:flex-end;margin:0;padding:0;border:none;}
        .inspector .profile-summary {padding:8px;}
      }
      button.room-card {display:block;text-align:left;padding:15px 16px;min-width:0;}
      .room-card[aria-pressed=true] {border-color:var(--as-accent);box-shadow:inset 0 0 0 1px var(--as-accent);}
      .room-head {display:flex;justify-content:space-between;gap:10px;margin-bottom:6px;}
      .room-head strong {font-weight:500;overflow-wrap:anywhere;}
      .room-head ha-icon {color:var(--as-muted);}
      .room-temperature {font-size:25px;letter-spacing:-.5px;font-variant-numeric:tabular-nums;}
      .room-temperature small {font-size:12px;letter-spacing:0;margin-left:2px;}
      .room-foot {display:block;margin-top:6px;font-size:12px;color:var(--as-muted);}
      .mobile-room.field {display:none;}
      .workspace {display:grid;grid-template-columns:minmax(0,1fr);gap:14px;}
      .panel {min-width:0;background:var(--as-surface);border:1px solid var(--as-line);border-radius:10px;}
      .panel-head {display:flex;align-items:center;justify-content:space-between;gap:14px;padding:17px 18px;border-bottom:1px solid var(--as-line);}
      .panel-head small {display:block;margin-top:3px;}
      .legend {display:flex;gap:14px;font-size:11px;color:var(--as-muted);padding:14px 18px 0;}
      .legend>span {display:inline-flex;align-items:center;gap:6px;}
      .swatch {width:9px;height:9px;border-radius:3px;}
      .profile-home {background:var(--as-home);}
      .profile-away {background:var(--as-away);}
      .profile-sleep {background:var(--as-sleep);}
      .week-view {padding:16px 14px 22px 6px;}
      .week-header,.week-body {display:grid;grid-template-columns:42px repeat(7,minmax(0,1fr));gap:3px;}
      .week-header {min-height:34px;align-items:center;text-align:center;font-size:12px;color:var(--as-muted);}
      .week-body {height:408px;}
      .time-rail,.week-column {position:relative;min-width:0;}
      .time-rail span {position:absolute;right:6px;transform:translateY(-50%);white-space:nowrap;font-size:11px;color:var(--as-muted);}
      .week-column {background:repeating-linear-gradient(to bottom,var(--as-line) 0,var(--as-line) 1px,transparent 1px,transparent 25%);}
      button.week-block {position:absolute;left:0;right:0;min-height:0;width:100%;padding:5px 5px;display:flex;flex-direction:column;align-items:flex-start;justify-content:flex-start;gap:3px;border:0;border-radius:4px;text-align:left;overflow:hidden;font-size:12px;}
      button.week-block.profile-home {background:var(--as-home);}
      button.week-block.profile-away {background:var(--as-away);}
      button.week-block.profile-sleep {background:var(--as-sleep);}
      .week-block strong {font-weight:500;}
      .week-block small {font-size:11px;color:inherit;overflow-wrap:anywhere;}
      button.selected-block {box-shadow:inset 0 0 0 2px var(--as-accent);}
      .calendar-caption {padding:0 18px 16px;font-size:12px;color:var(--as-muted);}
      .inspector .field {min-width:0;}
      .inspector {padding:18px;scroll-margin-top:85px;}
      .eyebrow {font-size:11px;color:var(--as-muted);text-transform:uppercase;letter-spacing:1px;margin-bottom:6px;}
      .inspector h2 {font-size:18px;margin-bottom:20px;overflow-wrap:anywhere;}
      .field {display:block;margin-bottom:15px;}
      .field>span,.field-caption {display:block;font-size:12px;color:var(--as-muted);margin-bottom:6px;}
      input:not([type=checkbox]),select {min-width:0;width:100%;min-height:38px;border:1px solid var(--as-line);border-radius:6px;background:var(--as-soft);padding:8px 10px;}
      input:invalid {border-color:var(--error-color,#c43b38);}
      input[type=checkbox] {accent-color:var(--as-accent);width:16px;height:16px;flex-shrink:0;}
      .check {display:flex;align-items:center;gap:7px;min-height:34px;font-size:12px;}
      .days {display:flex;gap:4px;margin-bottom:16px;}
      .days button {flex:1;min-width:0;padding:4px 0;min-height:32px;font-size:11px;border-radius:4px;}
      .days button[aria-pressed=true] {color:var(--as-accent);background:var(--as-accent-bg);border-color:transparent;opacity:1;}
      .profile-summary {background:var(--as-soft);padding:13px;border-radius:7px;margin-bottom:14px;}
      .profile-summary strong {display:block;font-size:20px;font-weight:500;margin-bottom:3px;overflow-wrap:anywhere;}
      .profile-summary small {display:block;}
      .inspector-actions {display:flex;align-items:center;justify-content:space-between;gap:4px;margin-top:12px;padding-top:12px;border-top:1px solid var(--as-line);}
      .inspector-actions button {font-size:12px;padding:7px;}
      .editor-help {display:block;margin-top:13px;}
      .disabled-segments {display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:0 16px 16px;}
      .disabled-segments button {font-size:12px;overflow-wrap:anywhere;}
      .pill {display:inline-flex;align-items:center;padding:4px 8px;border-radius:5px;font-size:11px;white-space:nowrap;}
      .profile-intro {margin:0 0 18px;}
      .profile-intro small {display:block;margin-top:5px;}
      .profile-grid {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;}
      .profile-card {padding:20px;}
      .profile-head {display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:19px;flex-wrap:wrap;}
      .profile-head h2 {display:flex;align-items:center;gap:7px;}
      .temperature-fields {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,110px),1fr));gap:10px;}
      details {margin-bottom:15px;}
      summary {cursor:pointer;color:var(--as-muted);font-size:12px;padding:8px 0;}
      details[open] summary {margin-bottom:8px;}
      .profile-note {display:block;}
      footer {display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-top:20px;font-size:12px;color:var(--as-muted);}
      .notice {display:flex;align-items:center;justify-content:space-between;gap:14px;padding:14px 16px;margin-bottom:18px;border-radius:8px;background:var(--as-soft);border:1px solid var(--as-line);font-size:13px;}
      .notice strong {display:block;margin-bottom:3px;}
      .vacation-notice {background:var(--as-away);border-color:transparent;}
      .error {color:var(--error-color,#c43b38);border-color:var(--error-color,#c43b38);background:var(--as-surface);}
      .empty {padding:28px 20px;color:var(--as-muted);}
      .empty h2 {color:var(--as-text);margin-bottom:8px;}
      .empty p {margin:0 0 14px;}
      .entity-add {display:flex;align-items:flex-end;gap:10px;max-width:580px;margin-bottom:18px;}
      .entity-add .field {flex:1;min-width:0;margin:0;}
      .manage-body {padding:20px;}
      .at-home {display:grid;grid-template-columns:1fr minmax(160px,25%) auto;align-items:center;gap:18px;padding:16px 20px;margin-top:16px;}
      .at-home .field {margin:0;min-width:0;}
      .at-home small {display:block;margin-top:4px;}
      .at-home button {min-width:88px;}
      @container air-panel (max-width:620px) {
        .at-home {grid-template-columns:minmax(0,1fr) auto;gap:12px;padding:14px;}
        .at-home>div {grid-column:1/-1;}
      }
      .managed-row {display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;align-items:center;gap:12px;padding:16px 0;border-top:1px solid var(--as-line);}
      .managed-row>div {min-width:0;overflow-wrap:anywhere;}
      .season-toggle {background:transparent;border:0;padding:6px;font-size:13px;}
      .season-toggle[aria-checked=true] {color:var(--as-accent);}
      @container air-panel (max-width:620px) {
        .manage-body {padding:12px;}
        .managed-row {grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;}
        .managed-row>div {grid-column:1/-1;}
        .managed-row button {padding-inline:3px;font-size:13px;}
        .season-toggle {flex-direction:column;gap:4px;}
      }
      .managed-row small {display:block;margin-top:4px;}
      .settings-note {margin-top:18px;color:var(--as-muted);font-size:12px;}
      .settings-note p {margin-bottom:7px;}
      @container air-panel (max-width:1000px) {
        .room-layout {gap:12px;}
        button.week-block {font-size:11px;padding:5px 3px;}
        .week-block small {display:none;}
        main {padding:22px;}
      }
      @container air-panel (min-width:761px) and (max-width:840px) {
        .tabs {gap:14px;}
        .tabs ha-icon {display:none;}
      }
      @container air-panel (max-width:760px) {
        .topbar {padding:10px 14px;gap:7px;flex-wrap:wrap;}
        .topbar>strong {font-size:16px;}
        .top-actions {gap:8px;}
        .save-status {display:none;}
        .power-switch ha-icon {display:none;}
        main {padding:20px 14px;}
        h1 {font-size:24px;}
        .heading {gap:12px;margin-bottom:16px;}
        .mode-controls {width:100%;justify-content:space-between;gap:8px;}
        .tabs {gap:12px;width:100%;justify-content:space-between;}
        .tabs button {font-size:13px;gap:5px;}
        .room-cards {display:none;}
        .mobile-room.field {display:block;margin-bottom:18px;}
        .room-layout {display:block;}
        .week-view.timeline {--day:30px;padding-inline:8px;}
        .axis span {white-space:nowrap;}
        .week-header,.week-body {grid-template-columns:38px repeat(7,minmax(0,1fr));gap:2px;}
        .week-column button.week-block {align-items:center;padding-inline:0;}
        .inspector-actions {flex-wrap:wrap;}
        .profile-grid {grid-template-columns:1fr;}
        .notice {align-items:flex-start;flex-direction:column;}
        .days button {min-height:40px;font-size:12px;}
        input:not([type=checkbox]),select {font-size:16px;min-height:42px;}
      }
      :host([narrow]) .room-layout {display:block;}
      :host([narrow]) .room-cards {display:none;}
      :host([narrow]) .mobile-room.field {display:block;margin-bottom:16px;}
      @container air-panel (max-width:450px) {
        .week-column strong {writing-mode:vertical-rl;}
        .mode-controls button {padding-inline:6px;}
        .tabs {gap:10px;justify-content:space-between;}
        .tabs ha-icon {display:none;}
        .notice.off-notice {flex-direction:row;}
      }
      @container air-panel (max-width:380px) {
        .topbar {padding:9px 8px;gap:4px;}
        .topbar>strong {font-size:14px;}
        .top-actions {gap:3px;}
        .power-switch {padding:5px;gap:4px;}
        .power-switch[aria-checked=true]>span:first-of-type {display:none;}
        .topbar #save {padding:8px;}
        .topbar #save ha-icon {display:none;}
        .schedule-panel .panel-head {padding:8px;}
        .view-switch button,.schedule-panel .panel-head button.quiet {padding-inline:6px;}
        .tabs {gap:12px;}
        .tabs ha-icon {display:none;}
      }
      @media(pointer:coarse) {button,.days button {min-height:44px;}button.week-block {min-height:0;}.check {min-height:44px;}}
      @media(prefers-reduced-motion:no-preference) {.switch-track {transition:background .15s;}}
    </style>`;
  }
}

customElements.define("air-scheduler-panel", AirSchedulerPanel);
