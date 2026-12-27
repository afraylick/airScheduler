"""Air Scheduler integration."""

from __future__ import annotations

from asyncio import Lock
from collections.abc import Callable, Mapping
from datetime import datetime, time, timedelta
from pathlib import Path
import logging
import math
import re
from typing import Any

import voluptuous as vol

from homeassistant.components import frontend, websocket_api
try:
    from homeassistant.components.http import StaticPathConfig
except ImportError:  # pragma: no cover - compatibility with older HA cores
    StaticPathConfig = None
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import ATTR_ENTITY_ID, EVENT_STATE_CHANGED, STATE_HOME
from homeassistant.core import Event, HomeAssistant, ServiceCall, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.event import async_track_point_in_time
from homeassistant.helpers.service import async_register_admin_service
from homeassistant.helpers.storage import Store
import homeassistant.util.dt as dt_util

from .const import (
    CONF_APPLY_ON_START,
    CONF_AT_HOME,
    CONF_PERSON,
    CONF_CONFIG,
    CONF_DAYS,
    CONF_ENABLED,
    CONF_ENTITIES,
    CONF_HVAC_MODE,
    CONF_PROFILE,
    CONF_PROFILES,
    CONF_SCHEDULES,
    CONF_SEASON,
    CONF_SEASONAL_ENABLED,
    CONF_SEASONAL_PROFILES,
    CONF_TIME,
    CONF_VACATION_MODE,
    DAY_ALIASES,
    DOMAIN,
    NAME,
    SERVICE_APPLY_PROFILE,
    SERVICE_RELOAD,
    SERVICE_SET_CONFIG,
    STORE_KEY,
    STORE_VERSION,
)

_LOGGER = logging.getLogger(__name__)

DATA_SCHEDULER = "scheduler"
PANEL_URL_PATH = "air-scheduler"
PROFILES = ("home", "away", "sleep", "vacation")
SEASONS = ("summer", "winter")
FRONTEND_PATH = Path(__file__).parent / "frontend"
FRONTEND_URL = f"/{DOMAIN}/frontend/air-scheduler-panel.js?v=0.5.3"

DEFAULT_CONFIG: dict[str, Any] = {
    CONF_ENABLED: True,
    CONF_AT_HOME: {CONF_ENABLED: False, CONF_PERSON: "anyone"},
    CONF_SEASON: "summer",
    CONF_SEASONAL_ENABLED: {},
    CONF_APPLY_ON_START: True,
    CONF_VACATION_MODE: False,
    CONF_ENTITIES: [],
    CONF_PROFILES: {
        "home": {},
        "away": {},
        "sleep": {},
        "vacation": {},
    },
    CONF_SCHEDULES: [],
}


def _plain_data(value: Any) -> Any:
    """Convert Home Assistant read-only config data into plain containers."""
    if isinstance(value, Mapping):
        return {key: _plain_data(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_plain_data(item) for item in value]
    if isinstance(value, tuple):
        return [_plain_data(item) for item in value]
    return value


def _normalized_config(config: Mapping[str, Any] | None) -> dict[str, Any]:
    """Normalize stored config into the global scheduler shape."""
    source = _plain_data(config or {})
    if not isinstance(source, dict):
        raise HomeAssistantError("Expected a configuration object.")
    normalized = _plain_data(DEFAULT_CONFIG)
    normalized.update(source)
    normalized[CONF_ENABLED] = normalized.get(CONF_ENABLED) is not False
    override = source.get(CONF_AT_HOME)
    override = override if isinstance(override, dict) else {}
    person = override.get(CONF_PERSON, "anyone")
    valid = isinstance(person, str) and (person == "anyone" or person.startswith("person."))
    normalized[CONF_AT_HOME] = {
        CONF_ENABLED: valid and override.get(CONF_ENABLED) is True,
        CONF_PERSON: person if valid else "anyone",
    }
    season = normalized.get(CONF_SEASON)
    normalized[CONF_SEASON] = season if season in SEASONS else "summer"
    normalized[CONF_VACATION_MODE] = bool(normalized.get(CONF_VACATION_MODE, False))

    entity_id = normalized.pop(ATTR_ENTITY_ID, None)
    raw_entities = normalized.get(CONF_ENTITIES) or []
    if isinstance(raw_entities, str):
        raw_entities = [raw_entities]
    if not isinstance(raw_entities, list):
        raise HomeAssistantError("Expected a list of climate entities.")
    if entity_id and entity_id not in raw_entities:
        raw_entities.append(entity_id)
    if any(
        not isinstance(item, str) or not re.fullmatch(r"climate\.[a-z0-9_]+", item)
        for item in raw_entities
    ):
        raise HomeAssistantError("Only individual climate entities can be managed.")
    normalized[CONF_ENTITIES] = list(dict.fromkeys(raw_entities))

    # Missing flags keep existing and newly managed thermostats active by default.
    flags = source.get(CONF_SEASONAL_ENABLED)
    normalized[CONF_SEASONAL_ENABLED] = {}
    for entity in normalized[CONF_ENTITIES]:
        choices = flags.get(entity) if isinstance(flags, dict) else None
        choices = choices if isinstance(choices, dict) else {}
        normalized[CONF_SEASONAL_ENABLED][entity] = {
            item: choices.get(item) is not False for item in SEASONS
        }

    # Existing installations start with identical, independent seasonal settings.
    # The seasonal map is authoritative; profiles remains an active-season view
    # for callers using the original configuration format.
    legacy_profiles = normalized.get(CONF_PROFILES) or {}
    if not isinstance(legacy_profiles, dict):
        legacy_profiles = {}
    raw_seasons = normalized.get(CONF_SEASONAL_PROFILES) or {}
    if not isinstance(raw_seasons, dict):
        raw_seasons = {}
    seasonal_profiles = {}
    for item in SEASONS:
        raw_profiles = raw_seasons.get(item, legacy_profiles)
        if not isinstance(raw_profiles, dict):
            raw_profiles = {}
        seasonal_profiles[item] = {
            profile: _normalized_profile_settings(
                raw_profiles.get(profile, {}), normalized[CONF_ENTITIES]
            )
            for profile in PROFILES
        }
    normalized[CONF_SEASONAL_PROFILES] = seasonal_profiles
    normalized[CONF_PROFILES] = seasonal_profiles[normalized[CONF_SEASON]]

    schedules = normalized.get(CONF_SCHEDULES) or []
    if not isinstance(schedules, list) or any(not isinstance(item, dict) for item in schedules):
        raise HomeAssistantError("Expected a list of schedule objects.")
    normalized[CONF_SCHEDULES] = [
        _normalized_schedule(schedule, normalized[CONF_ENTITIES])
        for schedule in schedules
    ]
    return normalized


def _active_entities(config: dict[str, Any]) -> set[str]:
    """Return managed thermostats participating in the selected season."""
    return {
        entity for entity in config[CONF_ENTITIES]
        if config[CONF_SEASONAL_ENABLED][entity][config[CONF_SEASON]]
    }


def _normalized_profile_settings(
    raw_settings: Any,
    entities: list[str],
) -> dict[str, dict[str, Any]]:
    """Normalize profile settings to entity_id -> settings."""
    if not isinstance(raw_settings, dict):
        return {}

    if any(entity_id in raw_settings for entity_id in entities) or "default" in raw_settings:
        default_settings = raw_settings.get("default", {})
        return {
            entity_id: _plain_data(raw_settings.get(entity_id) or default_settings or {})
            for entity_id in entities
        }

    # v0.2 per-entry settings or service data for one thermostat.
    if len(entities) == 1:
        return {entities[0]: _plain_data(raw_settings)}

    return {entity_id: {} for entity_id in entities}


def _normalized_schedule(
    schedule: dict[str, Any],
    entities: list[str],
) -> dict[str, Any]:
    """Normalize one schedule."""
    normalized = _plain_data(schedule)
    raw_entities = normalized.get(CONF_ENTITIES)
    if raw_entities is None:
        normalized[CONF_ENTITIES] = list(entities)
    elif isinstance(raw_entities, str):
        normalized[CONF_ENTITIES] = [raw_entities]
    else:
        if not isinstance(raw_entities, list) or not all(isinstance(e, str) for e in raw_entities):
            raise HomeAssistantError("Expected a list of schedule targets.")
        normalized[CONF_ENTITIES] = list(dict.fromkeys(raw_entities))
    normalized.setdefault(CONF_ENABLED, True)
    return normalized


def _validated_draft(config: Mapping[str, Any]) -> dict[str, Any]:
    """Check controls before normalization can replace invalid switches with defaults."""
    for key in (CONF_ENABLED, CONF_APPLY_ON_START, CONF_VACATION_MODE):
        if key in config and not isinstance(config[key], bool):
            raise HomeAssistantError(f"Expected a boolean for {key}.")
    if config.get(CONF_SEASON, "summer") not in SEASONS:
        raise HomeAssistantError("Unknown season.")
    flags = config.get(CONF_SEASONAL_ENABLED, {})
    if not isinstance(flags, Mapping) or any(
        not isinstance(choices, Mapping)
        or any(not isinstance(choices.get(season, True), bool) for season in SEASONS)
        for choices in flags.values()
    ):
        raise HomeAssistantError("Expected boolean Summer and Winter switches.")
    override = config.get(CONF_AT_HOME, {})
    if not isinstance(override, Mapping) or not isinstance(override.get(CONF_ENABLED, False), bool):
        raise HomeAssistantError("Expected a boolean At Home switch.")
    person = override.get(CONF_PERSON, "anyone")
    if person != "anyone" and (
        not isinstance(person, str) or not re.fullmatch(r"person\.[a-z0-9_]+", person)
    ):
        raise HomeAssistantError("Choose Anyone or an individual person.")
    normalized = _normalized_config(config)
    _validate_config(normalized)
    return normalized


def _validate_config(config: dict[str, Any]) -> None:
    """Reject invalid service and panel drafts before changing storage or timers."""
    managed = set(config[CONF_ENTITIES])
    for schedule in config[CONF_SCHEDULES]:
        if schedule.get(CONF_PROFILE) not in PROFILES:
            raise HomeAssistantError("Unknown schedule profile.")
        value = schedule.get(CONF_TIME)
        if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,2}:[0-5][0-9](?::[0-5][0-9])?", value):
            raise HomeAssistantError("Expected a schedule time in HH:MM or HH:MM:SS.")
        try:
            AirScheduler._parse_time(value)
        except ValueError as err:
            raise HomeAssistantError("Invalid schedule time.") from err
        days = schedule.get(CONF_DAYS)
        if CONF_DAYS in schedule and (
            not isinstance(days, list) or not days
            or any(str(day).lower() not in DAY_ALIASES for day in days)
        ):
            raise HomeAssistantError("Expected one or more valid weekdays.")
        if not isinstance(schedule[CONF_ENABLED], bool):
            raise HomeAssistantError("Expected a boolean schedule switch.")
        if not managed.issuperset(schedule[CONF_ENTITIES]):
            raise HomeAssistantError("Schedule targets must be managed thermostats.")

    for season in config[CONF_SEASONAL_PROFILES].values():
        for profile in season.values():
            for entity, settings in profile.items():
                if not isinstance(settings, dict):
                    raise HomeAssistantError(f"Invalid profile settings for {entity}.")
                for key in ("temperature", "target_temp_low", "target_temp_high", "humidity"):
                    if key in settings:
                        value = settings[key]
                        if type(value) not in (int, float) or not -math.inf < value < math.inf:
                            raise HomeAssistantError(f"Invalid {key} for {entity}.")
                if "humidity" in settings and not 0 <= settings["humidity"] <= 100:
                    raise HomeAssistantError(f"Invalid humidity for {entity}.")
                if settings.get("target_temp_low", -math.inf) > settings.get("target_temp_high", math.inf):
                    raise HomeAssistantError(f"Low temperature exceeds high for {entity}.")
                for key in (CONF_HVAC_MODE, "fan_mode", "preset_mode"):
                    if key in settings and not isinstance(settings[key], str):
                        raise HomeAssistantError(f"Invalid {key} for {entity}.")


SET_CONFIG_SCHEMA = vol.Schema(
    {
        vol.Required(CONF_CONFIG): dict,
    }
)

APPLY_PROFILE_SCHEMA = vol.Schema(
    {
        vol.Required(CONF_PROFILE): cv.string,
        vol.Optional(ATTR_ENTITY_ID): cv.entity_ids,
    }
)


async def async_setup(hass: HomeAssistant, config: dict[str, Any]) -> bool:
    """Set up Air Scheduler."""
    store = Store(hass, STORE_VERSION, STORE_KEY)
    scheduler = AirScheduler(hass, store, loaded=False)
    hass.data[DOMAIN] = {DATA_SCHEDULER: scheduler, "entries": set(), "entry_lock": Lock()}

    await _async_register_frontend(hass)
    _register_websocket_commands(hass)
    _register_services(hass, scheduler)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up Air Scheduler from a config entry."""
    data = hass.data[DOMAIN]
    scheduler: AirScheduler = data[DATA_SCHEDULER]
    async with data["entry_lock"]:
        first = not data["entries"]
        try:
            if first:
                await scheduler.async_reload(activate=True)
            await scheduler.async_import_entry_config(entry.options or entry.data)
            data["entries"].add(entry.entry_id)
        finally:
            if not data["entries"]:
                await scheduler.async_stop()
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Stop the global scheduler when the final entry unloads."""
    data = hass.data[DOMAIN]
    async with data["entry_lock"]:
        data["entries"].discard(entry.entry_id)
        if not data["entries"]:
            await data[DATA_SCHEDULER].async_stop()
    return True


async def _async_register_frontend(hass: HomeAssistant) -> None:
    """Register the Air Scheduler frontend panel."""
    if StaticPathConfig is not None:
        await hass.http.async_register_static_paths(
            [
                StaticPathConfig(
                    f"/{DOMAIN}/frontend",
                    str(FRONTEND_PATH),
                    False,
                )
            ]
        )
    else:
        hass.http.register_static_path(
            f"/{DOMAIN}/frontend",
            str(FRONTEND_PATH),
            cache_headers=False,
        )

    frontend.async_register_built_in_panel(
        hass,
        component_name="custom",
        sidebar_title=NAME,
        sidebar_icon="mdi:calendar-clock",
        frontend_url_path=PANEL_URL_PATH,
        require_admin=True,
        config={
            "_panel_custom": {
                "name": "air-scheduler-panel",
                "module_url": FRONTEND_URL,
                "embed_iframe": False,
                "trust_external_script": False,
            }
        },
    )


def _register_services(hass: HomeAssistant, scheduler: AirScheduler) -> None:
    """Register integration services."""

    async def async_set_config(call: ServiceCall) -> None:
        await scheduler.async_set_config(call.data[CONF_CONFIG])

    async def async_apply_profile(call: ServiceCall) -> None:
        await scheduler.async_apply_profile(
            call.data[CONF_PROFILE],
            call.data.get(ATTR_ENTITY_ID),
        )

    async def async_reload(call: ServiceCall) -> None:
        await scheduler.async_reload()

    async_register_admin_service(
        hass,
        DOMAIN,
        SERVICE_SET_CONFIG,
        async_set_config,
        schema=SET_CONFIG_SCHEMA,
    )
    async_register_admin_service(
        hass,
        DOMAIN,
        SERVICE_APPLY_PROFILE,
        async_apply_profile,
        schema=APPLY_PROFILE_SCHEMA,
    )
    async_register_admin_service(
        hass,
        DOMAIN,
        SERVICE_RELOAD,
        async_reload,
    )


def _register_websocket_commands(hass: HomeAssistant) -> None:
    """Register websocket commands used by the custom panel."""

    @websocket_api.websocket_command(
        {vol.Required("type"): f"{DOMAIN}/disable"}
    )
    @websocket_api.require_admin
    @websocket_api.async_response
    async def websocket_disable(
        hass: HomeAssistant,
        connection: websocket_api.ActiveConnection,
        msg: dict[str, Any],
    ) -> None:
        scheduler: AirScheduler = hass.data[DOMAIN][DATA_SCHEDULER]
        await scheduler.async_disable()
        connection.send_result(msg["id"], scheduler.config)

    @websocket_api.websocket_command(
        {
            vol.Required("type"): f"{DOMAIN}/config/get",
        }
    )
    @websocket_api.require_admin
    @websocket_api.async_response
    async def websocket_get_config(
        hass: HomeAssistant,
        connection: websocket_api.ActiveConnection,
        msg: dict[str, Any],
    ) -> None:
        scheduler: AirScheduler = hass.data[DOMAIN][DATA_SCHEDULER]
        connection.send_result(msg["id"], scheduler.config)

    @websocket_api.websocket_command(
        {
            vol.Required("type"): f"{DOMAIN}/config/save",
            vol.Required(CONF_CONFIG): dict,
        }
    )
    @websocket_api.require_admin
    @websocket_api.async_response
    async def websocket_save_config(
        hass: HomeAssistant,
        connection: websocket_api.ActiveConnection,
        msg: dict[str, Any],
    ) -> None:
        scheduler: AirScheduler = hass.data[DOMAIN][DATA_SCHEDULER]
        await scheduler.async_set_config(msg[CONF_CONFIG])
        connection.send_result(msg["id"], scheduler.config)

    @websocket_api.websocket_command(
        {
            vol.Required("type"): f"{DOMAIN}/profile/apply",
            vol.Required(CONF_PROFILE): cv.string,
            vol.Optional(ATTR_ENTITY_ID): cv.entity_ids,
        }
    )
    @websocket_api.require_admin
    @websocket_api.async_response
    async def websocket_apply_profile(
        hass: HomeAssistant,
        connection: websocket_api.ActiveConnection,
        msg: dict[str, Any],
    ) -> None:
        scheduler: AirScheduler = hass.data[DOMAIN][DATA_SCHEDULER]
        await scheduler.async_apply_profile(msg[CONF_PROFILE], msg.get(ATTR_ENTITY_ID))
        connection.send_result(msg["id"], {"applied": True})

    websocket_api.async_register_command(hass, websocket_get_config)
    websocket_api.async_register_command(hass, websocket_disable)
    websocket_api.async_register_command(hass, websocket_save_config)
    websocket_api.async_register_command(hass, websocket_apply_profile)


class AirScheduler:
    """Schedule climate profile changes."""

    def __init__(self, hass: HomeAssistant, store: Store, *, loaded: bool = True) -> None:
        """Initialize the scheduler."""
        self.hass = hass
        self._store = store
        self._loaded = loaded
        self._config = _plain_data(DEFAULT_CONFIG)
        self._unsub_timer: Callable[[], None] | None = None
        self._lock = Lock()
        self._unsub_presence: Callable[[], None] | None = None
        self._home_active = False
        self._timer_generation = 0

    def _someone_home(self) -> bool:
        """Only a matching HA person explicitly at home overrides Away."""
        override = self._config[CONF_AT_HOME]
        if not self._enabled or self._vacation_mode or not override[CONF_ENABLED]:
            return False
        person = override[CONF_PERSON]
        if person == "anyone":
            return any(state.state == STATE_HOME for state in self.hass.states.async_all("person"))
        return self.hass.states.is_state(person, STATE_HOME)

    @callback
    def _person_changed(self, event: Event) -> None:
        """Watch person additions and removals as well as ordinary transitions."""
        entity = event.data.get(ATTR_ENTITY_ID, "")
        if not entity.startswith("person."):
            return
        if self._config[CONF_AT_HOME][CONF_PERSON] not in ("anyone", entity):
            return
        old = event.data.get("old_state")
        new = event.data.get("new_state")
        if (getattr(old, "state", None) == STATE_HOME) != (getattr(new, "state", None) == STATE_HOME):
            self.hass.async_create_task(self._async_presence_changed())

    async def _async_presence_changed(self) -> None:
        """Recheck after acquiring the lock, including any intervening control changes."""
        async with self._lock:
            active = self._someone_home()
            if active == self._home_active:
                return
            self._home_active = active
            await self._async_apply_current(only=set(), refresh_away=True)

    def _sync_presence(self) -> None:
        """Keep one listener for this global scheduler only while it is needed."""
        watch = self._enabled and not self._vacation_mode and self._config[CONF_AT_HOME][CONF_ENABLED]
        if watch and self._unsub_presence is None:
            self._unsub_presence = self.hass.bus.async_listen(EVENT_STATE_CHANGED, self._person_changed)
        elif not watch and self._unsub_presence is not None:
            self._unsub_presence()
            self._unsub_presence = None
        self._home_active = self._someone_home()

    def _scheduled_profile(self, profile: str) -> str:
        """Leave explicit manual service calls and the stored schedule intact."""
        return "home" if profile == "away" and self._someone_home() else profile

    @property
    def config(self) -> dict[str, Any]:
        """Return the active scheduler config."""
        return _plain_data(self._config)

    async def async_stop(self) -> None:
        """Release callbacks without changing the persistent power switch."""
        async with self._lock:
            self._loaded = False
            self._sync_presence()
            self._schedule_next()

    def _require_loaded(self) -> None:
        if not self._loaded:
            raise HomeAssistantError("Air Scheduler is not loaded.")

    async def async_reload(self, *, activate: bool = False) -> None:
        """Reload configuration from storage."""
        async with self._lock:
            if not activate:
                self._require_loaded()
            stored = await self._store.async_load()
            self._config = _normalized_config(stored or DEFAULT_CONFIG)
            self._loaded = True
            self._sync_presence()
            self._schedule_next()
            if not self._enabled:
                return
            if self._vacation_mode:
                await self._async_apply_profile("vacation")
            elif self._config.get(CONF_APPLY_ON_START, True):
                await self._async_apply_current()

    async def async_import_entry_config(self, config: Mapping[str, Any] | None) -> None:
        """Import old config-entry options into the global storage config."""
        if not config:
            return

        stored = await self._store.async_load()
        if not stored or not stored.get(CONF_ENTITIES):
            imported = _normalized_config(config)
            if imported.get(CONF_ENTITIES):
                await self.async_set_config(imported)
            return

        imported = _normalized_config(config)
        imported_entities = imported.get(CONF_ENTITIES, [])
        if not imported_entities:
            return

        merged = _normalized_config(stored)
        changed = False
        for entity_id in imported_entities:
            if entity_id not in merged[CONF_ENTITIES]:
                merged[CONF_ENTITIES].append(entity_id)
                merged[CONF_SEASONAL_ENABLED][entity_id] = imported[CONF_SEASONAL_ENABLED][entity_id]
                changed = True
            for season in SEASONS:
                for profile in PROFILES:
                    settings = imported[CONF_SEASONAL_PROFILES][season][profile].get(entity_id)
                    target = merged[CONF_SEASONAL_PROFILES][season][profile]
                    if settings and not target.get(entity_id):
                        target[entity_id] = settings
                        changed = True

        existing_schedule_ids = {
            schedule.get("id")
            for schedule in merged.get(CONF_SCHEDULES, [])
            if isinstance(schedule, dict)
        }
        for schedule in imported.get(CONF_SCHEDULES, []):
            if not isinstance(schedule, dict):
                continue
            schedule_id = schedule.get("id")
            if not schedule_id and schedule in merged[CONF_SCHEDULES]:
                continue
            if schedule_id and schedule_id in existing_schedule_ids:
                continue
            merged[CONF_SCHEDULES].append(schedule)
            if schedule_id:
                existing_schedule_ids.add(schedule_id)
            changed = True

        if changed:
            await self.async_set_config(merged)

    async def async_disable(self) -> None:
        """Stop scheduling without accepting or validating a panel's draft edits."""
        async with self._lock:
            self._require_loaded()
            disabled = self.config
            disabled[CONF_ENABLED] = False
            await self._store.async_save(disabled)
            self._config = disabled
            self._sync_presence()
            self._schedule_next()

    async def async_set_config(self, config: Mapping[str, Any]) -> None:
        """Persist and activate scheduler config."""
        async with self._lock:
            self._require_loaded()
            normalized = _validated_draft(config)
            active = _active_entities(normalized)
            resumed = (active & set(self._config[CONF_ENTITIES])) - _active_entities(self._config)
            if normalized[CONF_ENABLED] and normalized[CONF_VACATION_MODE]:
                missing = [
                    entity for entity in sorted(active)
                    if not normalized[CONF_PROFILES]["vacation"].get(entity)
                ]
                if missing:
                    raise HomeAssistantError(
                        "Configure Vacation settings for every enabled thermostat in the selected "
                        f"season first. Missing: {', '.join(missing)}"
                    )
            vacation_was_active = self._vacation_mode
            enabled_was_active = self._enabled
            season_changed = self._config.get(CONF_SEASON) != normalized[CONF_SEASON]
            # Do not activate a draft if persistence fails. Serializing controls and
            # callbacks also prevents an in-flight old-season event from applying later.
            await self._store.async_save(normalized)
            was_home = self._home_active
            self._config = normalized
            self._sync_presence()
            self._schedule_next()
            if not self._enabled:
                return
            if self._vacation_mode:
                await self._async_apply_profile("vacation")
            elif vacation_was_active or not enabled_was_active or season_changed:
                await self._async_apply_current()
            elif resumed or was_home != self._home_active:
                await self._async_apply_current(resumed, refresh_away=was_home != self._home_active)

    async def async_apply_current(self) -> None:
        """Apply the most recent scheduled profile for each climate entity."""
        async with self._lock:
            await self._async_apply_current()

    async def _async_apply_current(
        self, only: set[str] | None = None, *, refresh_away: bool = False
    ) -> None:
        """Apply current settings while holding the scheduler lock."""
        if not self._enabled:
            return
        if self._vacation_mode:
            await self._async_apply_profile("vacation")
            return

        now = dt_util.now()
        latest_by_entity: dict[str, dict[str, Any]] = {}

        for schedule in self._enabled_schedules():
            last_fire = self._last_fire_before(schedule, now)
            if last_fire is None:
                continue

            for entity_id in self._schedule_entities(schedule):
                current = latest_by_entity.get(entity_id)
                if current is None or last_fire >= current["last_fire"]:
                    latest_by_entity[entity_id] = {
                        "last_fire": last_fire,
                        "profile": schedule[CONF_PROFILE],
                    }

        for entity_id, item in latest_by_entity.items():
            profile = item["profile"]
            if only is None or entity_id in only or (refresh_away and profile == "away"):
                await self._async_apply_profile(self._scheduled_profile(profile), [entity_id])

    async def async_apply_profile(
        self,
        profile: str,
        entity_ids: list[str] | None = None,
    ) -> None:
        """Apply a named profile to selected climate entities."""
        async with self._lock:
            if not self._enabled:
                raise HomeAssistantError("Air Scheduler is off. Turn it on before applying a profile.")
            if profile not in PROFILES:
                raise HomeAssistantError("Unknown Air Scheduler profile.")
            await self._async_apply_profile(profile, entity_ids, manual=True)

    async def _async_apply_profile(
        self, profile: str, entity_ids: list[str] | None = None, *, manual: bool = False
    ) -> None:
        """Apply a profile while holding the scheduler lock."""
        if not self._enabled:
            return
        profiles = self._config.get(CONF_PROFILES, {})
        profile_settings = profiles.get(profile)
        if not isinstance(profile_settings, dict):
            _LOGGER.warning("Unknown Air Scheduler profile: %s", profile)
            return

        failed = []
        targets = self._config[CONF_ENTITIES] if entity_ids is None else entity_ids
        for entity_id in targets:
            flags = self._config[CONF_SEASONAL_ENABLED].get(entity_id)
            if not flags or not flags[self._config[CONF_SEASON]]:
                continue
            settings = profile_settings.get(entity_id)
            if not isinstance(settings, dict) or not settings:
                _LOGGER.warning(
                    "Profile %s has no settings for %s",
                    profile,
                    entity_id,
                )
                continue
            try:
                await self._async_apply_climate_settings(entity_id, settings)
            except (HomeAssistantError, vol.Invalid, ValueError):
                failed.append(entity_id)
                _LOGGER.exception("Could not dispatch %s for %s", profile, entity_id)
        if manual and failed:
            raise HomeAssistantError(f"Could not dispatch {profile} for {', '.join(failed)}.")

    async def _async_apply_climate_settings(
        self,
        entity_id: str,
        settings: dict[str, Any],
    ) -> None:
        """Call climate services for one entity."""
        hvac_mode = settings.get(CONF_HVAC_MODE)
        if hvac_mode:
            await self.hass.services.async_call(
                "climate",
                "set_hvac_mode",
                {
                    ATTR_ENTITY_ID: entity_id,
                    CONF_HVAC_MODE: hvac_mode,
                },
                blocking=False,
            )
            if hvac_mode == "off":
                return

        temperature_data = self._temperature_data_for_mode(settings)
        if temperature_data:
            temperature_data[ATTR_ENTITY_ID] = entity_id
            await self.hass.services.async_call(
                "climate",
                "set_temperature",
                temperature_data,
                blocking=False,
            )

        for service, setting_key in (
            ("set_preset_mode", "preset_mode"),
            ("set_fan_mode", "fan_mode"),
            ("set_humidity", "humidity"),
        ):
            if setting_key not in settings:
                continue
            await self.hass.services.async_call(
                "climate",
                service,
                {
                    ATTR_ENTITY_ID: entity_id,
                    setting_key: settings[setting_key],
                },
                blocking=False,
            )

    @staticmethod
    def _temperature_data_for_mode(settings: dict[str, Any]) -> dict[str, Any]:
        """Return temperature fields valid for the configured HVAC mode."""
        hvac_mode = settings.get(CONF_HVAC_MODE)
        if hvac_mode in ("off", "fan_only"):
            return {}
        if hvac_mode == "heat_cool":
            return {
                key: settings[key]
                for key in ("target_temp_low", "target_temp_high")
                if key in settings
            }
        if hvac_mode:
            return {
                "temperature": settings["temperature"]
            } if "temperature" in settings else {}

        return {
            key: settings[key]
            for key in ("temperature", "target_temp_low", "target_temp_high")
            if key in settings
        }

    async def _async_fire(self, now: datetime, generation: int | None = None) -> None:
        """Ignore superseded callbacks, even if already waiting on the lock."""
        async with self._lock:
            if generation is not None and generation != self._timer_generation:
                return
            if not self._enabled or self._vacation_mode:
                return
            try:
                pending = {}
                for schedule in self._enabled_schedules():
                    if self._schedule_matches(schedule, now):
                        for entity in schedule[CONF_ENTITIES]:
                            pending[entity] = schedule[CONF_PROFILE]
                for entity, profile in pending.items():
                    await self._async_apply_profile(self._scheduled_profile(profile), [entity])
            finally:
                self._schedule_next(now)

    def _schedule_next(self, after: datetime | None = None) -> None:
        """Schedule the next matching profile change."""
        self._timer_generation += 1
        if self._unsub_timer:
            self._unsub_timer()
            self._unsub_timer = None

        if not self._enabled or self._vacation_mode:
            _LOGGER.debug("Air Scheduler timers paused while off or in vacation mode")
            return

        next_fire = self._next_fire_after(after or dt_util.now())
        if next_fire is None:
            return

        generation = self._timer_generation

        async def fire(_now: datetime) -> None:
            await self._async_fire(next_fire, generation)

        self._unsub_timer = async_track_point_in_time(
            self.hass,
            fire,
            next_fire,
        )
        _LOGGER.debug("Next Air Scheduler fire time: %s", next_fire)

    @property
    def _enabled(self) -> bool:
        """Return whether Air Scheduler may control thermostats."""
        return self._loaded and self._config.get(CONF_ENABLED, True) is not False

    @property
    def _vacation_mode(self) -> bool:
        """Return whether vacation mode is active."""
        return bool(self._config.get(CONF_VACATION_MODE, False))

    def _next_fire_after(self, after: datetime) -> datetime | None:
        """Return the next schedule datetime after the provided local time."""
        candidates = [
            fire_time
            for schedule in self._enabled_schedules()
            for fire_time in self._fire_times_between(
                schedule,
                after.replace(microsecond=0) + timedelta(seconds=1),
                after + timedelta(days=8),
            )
        ]
        return min(candidates) if candidates else None

    def _last_fire_before(
        self,
        schedule: dict[str, Any],
        before: datetime,
    ) -> datetime | None:
        """Return the latest schedule datetime before the provided local time."""
        candidates = list(
            self._fire_times_between(
                schedule,
                before - timedelta(days=8),
                before,
            )
        )
        return max(candidates) if candidates else None

    def _fire_times_between(
        self,
        schedule: dict[str, Any],
        start: datetime,
        end: datetime,
    ) -> list[datetime]:
        """Return fire times for one schedule inside a datetime window."""
        schedule_time = self._parse_time(schedule[CONF_TIME])
        days = self._schedule_days(schedule)
        fire_times: list[datetime] = []
        cursor = start.date()

        while cursor <= end.date():
            candidate = datetime.combine(
                cursor,
                schedule_time,
                tzinfo=dt_util.DEFAULT_TIME_ZONE,
            )
            if start <= candidate <= end and candidate.weekday() in days:
                fire_times.append(candidate)
            cursor += timedelta(days=1)

        return fire_times

    def _schedule_matches(self, schedule: dict[str, Any], when: datetime) -> bool:
        """Return whether a schedule should fire at the provided datetime."""
        schedule_time = self._parse_time(schedule[CONF_TIME])
        return (
            when.weekday() in self._schedule_days(schedule)
            and when.hour == schedule_time.hour
            and when.minute == schedule_time.minute
            and when.second == schedule_time.second
        )

    def _enabled_schedules(self) -> list[dict[str, Any]]:
        """Return enabled, minimally valid schedules."""
        schedules = self._config.get(CONF_SCHEDULES, [])
        if not isinstance(schedules, list):
            return []

        active = _active_entities(self._config)
        valid_schedules = []
        for schedule in schedules:
            if not isinstance(schedule, dict) or not schedule.get(CONF_ENABLED, True):
                continue
            if schedule.get(CONF_PROFILE) not in PROFILES or CONF_TIME not in schedule:
                _LOGGER.warning("Skipping invalid Air Scheduler entry: %s", schedule)
                continue
            try:
                self._parse_time(schedule[CONF_TIME])
            except ValueError as err:
                _LOGGER.warning("Skipping Air Scheduler entry: %s", err)
                continue
            if active.intersection(self._schedule_entities(schedule)):
                valid_schedules.append(schedule)
        return valid_schedules

    def _schedule_entities(self, schedule: dict[str, Any]) -> list[str]:
        """Return entities targeted by a schedule."""
        entities = schedule.get(CONF_ENTITIES)
        if entities is None:
            return list(self._config.get(CONF_ENTITIES, []))
        if isinstance(entities, str):
            return [entities]
        return list(entities)

    def _schedule_days(self, schedule: dict[str, Any]) -> set[int]:
        """Return active weekdays for a schedule."""
        raw_days = schedule.get(CONF_DAYS)
        if not raw_days:
            return set(range(7))

        if not isinstance(raw_days, list):
            return set()
        days = set()
        for raw_day in raw_days:
            day = DAY_ALIASES.get(str(raw_day).lower())
            if day is None:
                _LOGGER.warning("Ignoring unknown Air Scheduler day: %s", raw_day)
                continue
            days.add(day)
        return days

    @staticmethod
    def _parse_time(value: str) -> time:
        """Parse HH:MM or HH:MM:SS."""
        parts = [int(part) for part in str(value).split(":")]
        if len(parts) == 2:
            hour, minute = parts
            second = 0
        elif len(parts) == 3:
            hour, minute, second = parts
        else:
            raise ValueError(f"Invalid schedule time: {value}")
        return time(hour, minute, second)
