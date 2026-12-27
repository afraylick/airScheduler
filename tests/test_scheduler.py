"""Scheduler regression tests with HA's storage, clock and services replaced by fakes.

Run with python3 -m unittest discover -s tests -v. No HA installation is required.
These exercise the real integration module, not a reimplementation of its logic.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import datetime, timezone
import importlib.util
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch


class HAError(Exception):
    pass


def load_integration():
    modules = {}
    names = [
        "homeassistant", "homeassistant.components", "homeassistant.components.frontend",
        "homeassistant.components.websocket_api", "homeassistant.components.http",
        "homeassistant.config_entries", "homeassistant.const", "homeassistant.core",
        "homeassistant.exceptions", "homeassistant.helpers", "homeassistant.helpers.config_validation",
        "homeassistant.helpers.event", "homeassistant.helpers.service", "homeassistant.helpers.storage", "homeassistant.util",
        "homeassistant.util.dt", "voluptuous",
    ]
    for name in names:
        modules[name] = ModuleType(name)
    modules["homeassistant.helpers.service"].async_register_admin_service = lambda *args, **kwargs: None
    modules["voluptuous"].Invalid = ValueError
    modules["voluptuous"].Schema = lambda value: value
    modules["voluptuous"].Required = lambda value: value
    modules["voluptuous"].Optional = lambda value: value
    modules["homeassistant.const"].ATTR_ENTITY_ID = "entity_id"
    modules["homeassistant.const"].EVENT_STATE_CHANGED = "state_changed"
    modules["homeassistant.const"].STATE_HOME = "home"
    modules["homeassistant.core"].Event = object
    modules["homeassistant.core"].callback = lambda fn: fn
    modules["homeassistant.core"].HomeAssistant = object
    modules["homeassistant.core"].ServiceCall = object
    modules["homeassistant.config_entries"].ConfigEntry = object
    modules["homeassistant.exceptions"].HomeAssistantError = HAError
    modules["homeassistant.helpers.config_validation"].string = str
    modules["homeassistant.helpers.config_validation"].entity_ids = list
    modules["homeassistant.helpers.storage"].Store = object
    modules["homeassistant.helpers.event"].async_track_point_in_time = lambda *args: None
    modules["homeassistant.util.dt"].DEFAULT_TIME_ZONE = timezone.utc
    modules["homeassistant.util.dt"].now = lambda: datetime(2026, 10, 22, 18, 0, tzinfo=timezone.utc)
    path = Path(__file__).resolve().parents[1] / "custom_components/air_scheduler/__init__.py"
    spec = importlib.util.spec_from_file_location("air_scheduler_under_test", path, submodule_search_locations=[str(path.parent)])
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, modules | {spec.name: module}):
        spec.loader.exec_module(module)
    return module


integration = load_integration()


def legacy_config():
    return {
        "apply_on_start": True,
        "entities": ["climate.room"],
        "profiles": {
            "home": {"climate.room": {"hvac_mode": "cool", "temperature": 74}},
            "sleep": {"climate.room": {"hvac_mode": "cool", "temperature": 70}},
            "vacation": {"climate.room": {"hvac_mode": "cool", "temperature": 82}},
        },
        "schedules": [
            {"id": "morning", "profile": "home", "time": "06:30", "days": ["mon", "tue", "wed", "thu", "fri"]},
            {"id": "night", "profile": "sleep", "time": "22:00"},
        ],
    }


class Store:
    def __init__(self, config):
        self.value = deepcopy(config)
        self.fail_save = False

    async def async_load(self):
        return deepcopy(self.value)

    async def async_save(self, value):
        if self.fail_save:
            raise OSError("storage unavailable")
        self.value = deepcopy(value)


class SchedulerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.calls = []
        self.timers = []
        self.cancelled = []

        async def service(domain, name, data, **kwargs):
            self.calls.append((domain, name, deepcopy(data)))

        def track(hass, callback, when):
            self.timers.append((callback, when))
            return lambda: self.cancelled.append(when)

        self.timer_patch = patch.object(integration, "async_track_point_in_time", track)
        self.timer_patch.start()
        self.addCleanup(self.timer_patch.stop)
        self.store = Store(legacy_config())
        self.scheduler = integration.AirScheduler(SimpleNamespace(services=SimpleNamespace(async_call=service)), self.store)

    async def setup_presence(self, person="anyone"):
        self.states = {}
        self.listeners = []
        self.tasks = []

        def listen(event, fn):
            self.assertEqual(event, "state_changed")
            self.listeners.append(fn)
            return lambda: self.listeners.remove(fn)

        hass = self.scheduler.hass
        hass.bus = SimpleNamespace(async_listen=listen)
        hass.async_create_task = lambda coro: self.tasks.append(asyncio.create_task(coro))
        hass.states = SimpleNamespace(
            is_state=lambda key, value: self.states.get(key) == value,
            async_all=lambda domain: [SimpleNamespace(state=v) for k, v in self.states.items()
                                      if k.startswith(domain + ".")],
        )
        config = legacy_config()
        config["at_home"] = {"enabled": True, "person": person}
        config["profiles"]["away"] = {"climate.room": {"temperature": 79}}
        config["schedules"][0]["profile"] = "away"
        self.store.value = config
        await self.scheduler.async_reload()
        self.assertEqual(self.calls[-1][2]["temperature"], 79)
        self.calls.clear()

    async def change_presence(self, entity, state):
        old = self.states.pop(entity, None)
        if state is not None:
            self.states[entity] = state
        for listener in self.listeners:
            listener(SimpleNamespace(data={
                "entity_id": entity,
                "old_state": SimpleNamespace(state=old) if old else None,
                "new_state": SimpleNamespace(state=state) if state else None,
            }))
        await asyncio.gather(*self.tasks)
        self.tasks.clear()

    async def test_anyone_first_arrival_last_departure_and_reload(self):
        await self.setup_presence()
        await self.change_presence("device_tracker.phone", "home")
        await self.change_presence("person.alex", "unknown")
        self.assertFalse(self.calls)
        await self.change_presence("person.alex", "home")
        self.assertEqual(self.calls[-1][2]["temperature"], 74)
        self.calls.clear()
        await self.change_presence("person.sam", "home")
        await self.change_presence("person.alex", "work")
        self.assertFalse(self.calls)
        await self.scheduler.async_reload()
        self.assertEqual(len(self.listeners), 1)
        self.assertEqual(self.calls[-1][2]["temperature"], 74)
        await self.change_presence("person.sam", None)
        self.assertEqual(self.calls[-1][2]["temperature"], 79)
        self.assertEqual(self.scheduler.config["schedules"][0]["profile"], "away")

    async def test_specific_person_and_config_changes(self):
        await self.setup_presence("person.sam")
        await self.change_presence("person.alex", "home")
        self.assertFalse(self.calls)
        config = self.scheduler.config
        config["at_home"]["person"] = "person.alex"
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls[-1][2]["temperature"], 74)
        await self.scheduler._async_fire(integration.dt_util.now().replace(hour=6, minute=30))
        self.assertEqual(self.calls[-1][2]["temperature"], 74)
        await self.scheduler.async_apply_profile("away")
        self.assertEqual(self.calls[-1][2]["temperature"], 79)
        self.calls.clear()
        config["at_home"]["enabled"] = False
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls[-1][2]["temperature"], 79)
        self.assertFalse(self.listeners)

    async def test_presence_respects_sleep_vacation_seasons_and_off(self):
        await self.setup_presence()
        config = self.scheduler.config
        config["schedules"][0]["profile"] = "sleep"
        await self.scheduler.async_set_config(config)
        await self.change_presence("person.alex", "home")
        self.assertFalse(self.calls)
        config["schedules"][0]["profile"] = "away"
        config["seasonal_enabled"]["climate.room"]["summer"] = False
        await self.scheduler.async_set_config(config)
        await self.change_presence("person.alex", "not_home")
        self.assertFalse(self.calls)
        config["seasonal_enabled"]["climate.room"]["summer"] = True
        config["vacation_mode"] = True
        await self.scheduler.async_set_config(config)
        self.assertFalse(self.listeners)
        await self.change_presence("person.alex", "home")
        self.assertEqual(self.calls[-1][2]["temperature"], 82)
        config["vacation_mode"] = False
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls[-1][2]["temperature"], 74)
        await self.scheduler.async_disable()
        self.assertFalse(self.listeners)
        self.calls.clear()
        await self.change_presence("person.alex", "not_home")
        self.assertFalse(self.calls)

    async def test_migration_preserves_schedule_and_independent_seasons(self):
        source = legacy_config()
        config = integration._normalized_config(source)
        self.assertTrue(config["enabled"])
        self.assertEqual(config["season"], "summer")
        self.assertEqual(config["seasonal_profiles"]["summer"], config["seasonal_profiles"]["winter"])
        config["seasonal_profiles"]["winter"]["home"]["climate.room"]["temperature"] = 68
        self.assertEqual(config["seasonal_profiles"]["summer"]["home"]["climate.room"]["temperature"], 74)
        self.assertNotIn("season", source)
        await self.scheduler.async_reload()
        self.assertEqual(self.calls[-1][2]["temperature"], 74)
        self.assertEqual(len(self.scheduler.config["schedules"]), 2)

    async def test_season_flags_block_all_control_paths_and_resume(self):
        await self.scheduler.async_reload()
        config = self.scheduler.config
        flags = config["seasonal_enabled"]["climate.room"]
        self.assertEqual(flags, {"summer": True, "winter": True})
        flags["summer"] = False
        callback, when = self.timers[-1]
        self.calls.clear()
        await self.scheduler.async_set_config(config)
        self.assertIn(when, self.cancelled)
        await callback(when)
        await self.scheduler.async_reload()
        await self.scheduler.async_apply_current()
        await self.scheduler.async_apply_profile("home")
        await self.scheduler.async_apply_profile("home", ["climate.room"])
        self.assertIsNone(self.scheduler._unsub_timer)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.scheduler.config["seasonal_enabled"]["climate.room"], flags)
        config["season"] = "winter"
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls[-1][2]["temperature"], 74)
        self.assertIsNotNone(self.scheduler._unsub_timer)
        self.calls.clear()
        config["season"] = "summer"
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.scheduler.config["schedules"], config["schedules"])

    async def test_shared_schedules_and_resuming_only_one_thermostat(self):
        config = legacy_config()
        config["entities"].append("climate.office")
        for profile in config["profiles"].values():
            profile["climate.office"] = deepcopy(profile["climate.room"])
        config["seasonal_enabled"] = {"climate.room": {"summer": False}}
        self.store.value = config
        await self.scheduler.async_reload()
        self.assertTrue(self.calls)
        self.assertEqual({call[2]["entity_id"] for call in self.calls}, {"climate.office"})
        self.calls.clear()
        await self.scheduler._async_fire(integration.dt_util.now().replace(hour=22, minute=0))
        self.assertEqual({call[2]["entity_id"] for call in self.calls}, {"climate.office"})
        config = self.scheduler.config
        config["seasonal_enabled"]["climate.room"]["summer"] = True
        self.calls.clear()
        await self.scheduler.async_set_config(config)
        self.assertEqual({call[2]["entity_id"] for call in self.calls}, {"climate.room"})
        config["seasonal_enabled"]["climate.office"]["winter"] = False
        self.calls.clear()
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls, [])

    async def test_vacation_skips_disabled_thermostat_and_checks_reenable(self):
        config = legacy_config()
        config["entities"].append("climate.office")
        config["seasonal_enabled"] = {"climate.office": {"summer": False}}
        config["vacation_mode"] = True
        await self.scheduler.async_set_config(config)
        await self.scheduler.async_reload()
        self.assertEqual({call[2]["entity_id"] for call in self.calls}, {"climate.room"})
        self.assertEqual(self.calls[-1][2]["temperature"], 82)
        config = self.scheduler.config
        config["seasonal_enabled"]["climate.office"]["summer"] = True
        with self.assertRaisesRegex(HAError, "climate.office"):
            await self.scheduler.async_set_config(config)
        self.assertFalse(self.scheduler.config["seasonal_enabled"]["climate.office"]["summer"])
        config["seasonal_profiles"]["summer"]["vacation"]["climate.office"] = {"temperature": 80}
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls[-1][2], {"entity_id": "climate.office", "temperature": 80})

    async def test_season_switch_applies_new_profile_with_same_schedule(self):
        await self.scheduler.async_reload()
        config = self.scheduler.config
        shared = deepcopy(config["schedules"])
        config["seasonal_profiles"]["winter"]["home"]["climate.room"] = {"hvac_mode": "heat", "temperature": 68}
        config["season"] = "winter"
        config["apply_on_start"] = False
        self.calls.clear()
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls, [("climate", "set_hvac_mode", {"entity_id": "climate.room", "hvac_mode": "heat"}), ("climate", "set_temperature", {"temperature": 68, "entity_id": "climate.room"})])
        self.assertEqual(self.scheduler.config["schedules"], shared)
        await self.scheduler.async_reload()
        self.assertEqual(self.scheduler.config["season"], "winter")
        self.assertEqual(self.scheduler.config["profiles"]["home"]["climate.room"]["temperature"], 68)

    async def test_off_cancels_timer_and_blocks_every_apply_path(self):
        await self.scheduler.async_reload()
        config = self.scheduler.config
        config["enabled"] = False
        self.calls.clear()
        await self.scheduler.async_set_config(config)
        self.assertTrue(self.cancelled)
        self.assertIsNone(self.scheduler._unsub_timer)
        await self.scheduler._async_fire(integration.dt_util.now().replace(hour=22, minute=0))
        await self.scheduler.async_apply_current()
        with self.assertRaisesRegex(HAError, "off"):
            await self.scheduler.async_apply_profile("home")
        await self.scheduler.async_reload()
        self.assertEqual(self.calls, [])
        self.assertFalse(self.scheduler.config["enabled"])

    async def test_reenable_applies_current_even_without_startup_apply(self):
        await self.scheduler.async_reload()
        config = self.scheduler.config
        config.update(enabled=False, apply_on_start=False)
        await self.scheduler.async_set_config(config)
        config = self.scheduler.config
        config["enabled"] = True
        self.calls.clear()
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls[-1][2]["temperature"], 74)
        self.assertIsNotNone(self.scheduler._unsub_timer)

    async def test_vacation_survives_off_and_uses_selected_season(self):
        await self.scheduler.async_reload()
        config = self.scheduler.config
        config["vacation_mode"] = True
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls[-1][2]["temperature"], 82)
        self.assertIsNone(self.scheduler._unsub_timer)
        config = self.scheduler.config
        config.update(enabled=False, season="winter")
        config["seasonal_profiles"]["winter"]["vacation"]["climate.room"] = {"hvac_mode": "heat", "temperature": 58}
        self.calls.clear()
        await self.scheduler.async_set_config(config)
        await self.scheduler.async_reload()
        self.assertEqual(self.calls, [])
        config = self.scheduler.config
        config["enabled"] = True
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls[-1][2]["temperature"], 58)
        self.assertIsNone(self.scheduler._unsub_timer)
        config = self.scheduler.config
        config["vacation_mode"] = False
        await self.scheduler.async_set_config(config)
        self.assertEqual(self.calls[-1][2]["temperature"], 74)

    async def test_vacation_requires_all_entities_in_selected_season(self):
        await self.scheduler.async_reload()
        config = self.scheduler.config
        config.update(season="winter", vacation_mode=True)
        config["seasonal_profiles"]["winter"]["vacation"] = {}
        with self.assertRaisesRegex(HAError, "Vacation"):
            await self.scheduler.async_set_config(config)
        self.assertEqual(self.scheduler.config["season"], "summer")
        self.assertFalse(self.scheduler.config["vacation_mode"])

    async def test_failed_save_does_not_activate_new_controls(self):
        await self.scheduler.async_reload()
        config = self.scheduler.config
        config["enabled"] = False
        self.store.fail_save = True
        self.calls.clear()
        with self.assertRaises(OSError):
            await self.scheduler.async_set_config(config)
        self.assertTrue(self.scheduler.config["enabled"])
        self.assertIsNotNone(self.scheduler._unsub_timer)
        self.assertEqual(self.calls, [])

    async def test_disable_preserves_saved_config_and_blocks_stale_timer(self):
        await self.scheduler.async_reload()
        before = self.scheduler.config
        self.calls.clear()
        await self.scheduler.async_disable()
        after = self.scheduler.config
        self.assertFalse(after.pop("enabled"))
        before.pop("enabled")
        self.assertEqual(after, before)
        self.assertIsNone(self.scheduler._unsub_timer)
        await self.scheduler._async_fire(integration.dt_util.now().replace(hour=22))
        self.assertEqual(self.calls, [])
        self.assertFalse(self.store.value["enabled"])

    async def test_failed_disable_keeps_scheduler_enabled(self):
        await self.scheduler.async_reload()
        self.store.fail_save = True
        with self.assertRaises(OSError):
            await self.scheduler.async_disable()
        self.assertTrue(self.scheduler.config["enabled"])
        self.assertIsNotNone(self.scheduler._unsub_timer)

    async def test_fire_uses_winter_settings(self):
        await self.scheduler.async_reload()
        config = self.scheduler.config
        config["season"] = "winter"
        config["seasonal_profiles"]["winter"]["sleep"]["climate.room"] = {"hvac_mode": "heat", "temperature": 65}
        await self.scheduler.async_set_config(config)
        self.calls.clear()
        await self.scheduler._async_fire(integration.dt_util.now().replace(hour=22, minute=0))
        self.assertEqual(self.calls[-1][2]["temperature"], 65)

    async def test_controls_wait_for_inflight_event_then_stop_future_actions(self):
        await self.scheduler.async_reload()
        entered = asyncio.Event()
        release = asyncio.Event()
        original = self.scheduler.hass.services.async_call

        async def delayed(*args, **kwargs):
            entered.set()
            await release.wait()
            await original(*args, **kwargs)

        self.scheduler.hass.services.async_call = delayed
        fire = asyncio.create_task(self.scheduler._async_fire(integration.dt_util.now().replace(hour=22, minute=0)))
        await entered.wait()
        config = self.scheduler.config
        config["enabled"] = False
        off = asyncio.create_task(self.scheduler.async_set_config(config))
        await asyncio.sleep(0)
        self.assertFalse(off.done())
        release.set()
        await asyncio.gather(fire, off)
        self.calls.clear()
        await self.scheduler._async_fire(integration.dt_util.now().replace(hour=22, minute=0))
        self.assertEqual(self.calls, [])

    async def test_climate_mode_payloads_stay_compatible(self):
        cases = [
            ({"hvac_mode": "off", "temperature": 70}, {}),
            ({"hvac_mode": "fan_only", "temperature": 70}, {}),
            ({"hvac_mode": "cool", "temperature": 72, "target_temp_low": 68}, {"temperature": 72}),
            ({"hvac_mode": "heat_cool", "temperature": 72, "target_temp_low": 68, "target_temp_high": 75}, {"target_temp_low": 68, "target_temp_high": 75}),
        ]
        for settings, expected in cases:
            self.assertEqual(self.scheduler._temperature_data_for_mode(settings), expected)

    async def test_equal_time_segments_use_last_match_on_resume_and_fire(self):
        config = legacy_config()
        config["schedules"] = [
            {"id": "first", "profile": "home", "time": "18:00"},
            {"id": "second", "profile": "sleep", "time": "18:00"},
        ]
        self.store.value = config
        await self.scheduler.async_reload()
        self.assertEqual(self.calls[-1][2]["temperature"], 70)
        self.calls.clear()
        await self.scheduler._async_fire(integration.dt_util.now())
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.calls[-1][2]["temperature"], 70)

    async def test_admin_only_endpoints(self):
        registrations = []
        with patch.object(integration, "async_register_admin_service") as register:
            integration._register_services(self.scheduler.hass, self.scheduler)
            self.assertEqual({call.args[2] for call in register.call_args_list},
                             {"set_config", "apply_profile", "reload"})

        def require_admin(fn):
            fn.admin = True
            return fn

        api = SimpleNamespace(
            websocket_command=lambda schema: lambda fn: fn,
            require_admin=require_admin, async_response=lambda fn: fn,
            async_register_command=lambda hass, fn: registrations.append(fn),
        )
        with patch.object(integration, "websocket_api", api):
            integration._register_websocket_commands(self.scheduler.hass)
        self.assertEqual(len(registrations), 4)
        self.assertTrue(all(getattr(fn, "admin", False) for fn in registrations))

    async def test_invalid_config_cannot_replace_running_schedule(self):
        await self.scheduler.async_reload()
        saved = deepcopy(self.store.value)
        for edit in (
            {"entities": ["all"]}, {"entities": ["light.room"]},
            {"enabled": "false"}, {"season": "fall"},
            {"seasonal_enabled": {"climate.room": {"summer": "false"}}},
            {"at_home": {"enabled": True, "person": "sensor.room"}},
            {"profiles": {"home": {"temperature": float("nan")}}},
            {"profiles": {"home": {"humidity": 101}}},
            {"profiles": {"home": {"target_temp_low": 80, "target_temp_high": 72}}},
            *({"schedules": [saved["schedules"][0] | fields]} for fields in (
                {"days": ["noday"]}, {"days": []}, {"days": 7}, {"time": "24:30"},
                {"profile": []}, {"entities": [[]]}, {"entities": ["climate.other"]},
            )),
        ):
            with self.subTest(edit=edit), self.assertRaises(HAError):
                await self.scheduler.async_set_config(saved | edit)
            self.assertEqual(self.store.value, saved)
            self.assertEqual(len(self.timers), 1)
            self.assertFalse(self.cancelled)

    async def test_second_precision_and_superseded_timer(self):
        config = legacy_config()
        config["schedules"] = [
            {"time": "18:00:01", "profile": "home"},
            {"time": "18:00:02", "profile": "sleep"},
        ]
        await self.scheduler.async_set_config(config)
        callback, when = self.timers[-1]
        self.assertEqual(self.scheduler._next_fire_after(when.replace(second=0, microsecond=999999)), when)
        await self.scheduler.async_set_config(config)
        await callback(when)
        self.assertFalse(self.calls)
        self.assertEqual(len(self.timers), 2)
        await self.timers[-1][0](when)
        self.assertEqual(self.timers[-1][1], when.replace(second=2))
        self.assertEqual(self.calls[-1][2]["temperature"], 74)

    async def test_failed_dispatch_leaves_other_rooms_and_timer_running(self):
        config = legacy_config()
        config["entities"].append("climate.office")
        config["profiles"]["sleep"]["climate.office"] = {"temperature": 72}
        await self.scheduler.async_set_config(config)
        original = self.scheduler.hass.services.async_call

        async def service(domain, name, data, **kwargs):
            if data["entity_id"] == "climate.room":
                raise HAError("Unavailable")
            await original(domain, name, data, **kwargs)

        self.scheduler.hass.services.async_call = service
        callback, when = self.timers[-1]
        with self.assertLogs(integration._LOGGER, level="ERROR"):
            await callback(when)
        self.assertEqual(self.calls[-1][2]["entity_id"], "climate.office")
        self.assertGreater(self.timers[-1][1], when)
        with self.assertLogs(integration._LOGGER, level="ERROR"), self.assertRaises(HAError):
            await self.scheduler.async_apply_profile("sleep")

    async def test_last_entry_unload_and_reload(self):
        await self.setup_presence()
        hass = self.scheduler.hass
        hass.data = {integration.DOMAIN: {
            "scheduler": self.scheduler, "entries": {"a", "b"}, "entry_lock": asyncio.Lock(),
        }}
        entry = SimpleNamespace(entry_id="b", options={}, data={})
        callback, when = self.timers[-1]
        await integration.async_unload_entry(hass, SimpleNamespace(entry_id="a"))
        self.assertEqual(len(self.listeners), 1)
        await integration.async_unload_entry(hass, entry)
        self.assertFalse(self.listeners)
        self.assertIsNone(self.scheduler._unsub_timer)
        with self.assertRaises(HAError):
            await self.scheduler.async_reload()
        await callback(when)
        self.assertFalse(self.calls)
        await integration.async_setup_entry(hass, entry)
        self.assertEqual(len(self.listeners), 1)
        self.assertEqual(self.calls[-1][2]["temperature"], 79)
        self.assertIsNotNone(self.scheduler._unsub_timer)

    async def test_example_round_trip(self):
        import json
        path = Path(__file__).resolve().parents[1] / "examples/schedule.json"
        await self.scheduler.async_set_config(json.loads(path.read_text()))
        saved = self.scheduler.config
        await self.scheduler.async_reload()
        self.assertEqual(self.scheduler.config, saved)

    async def test_active_projection_does_not_overwrite_other_season(self):
        config = integration._normalized_config(legacy_config())
        config["seasonal_profiles"]["winter"]["home"]["climate.room"] = {"hvac_mode": "heat", "temperature": 67}
        config["season"] = "winter"
        normalized = integration._normalized_config(config)
        self.assertEqual(normalized["profiles"]["home"]["climate.room"]["temperature"], 67)
        self.assertEqual(normalized["seasonal_profiles"]["summer"]["home"]["climate.room"]["temperature"], 74)


if __name__ == "__main__":
    unittest.main()
