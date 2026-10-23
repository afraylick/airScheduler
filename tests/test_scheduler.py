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
        "homeassistant.helpers.event", "homeassistant.helpers.storage", "homeassistant.util",
        "homeassistant.util.dt", "voluptuous",
    ]
    for name in names:
        modules[name] = ModuleType(name)
    modules["voluptuous"].Schema = lambda value: value
    modules["voluptuous"].Required = lambda value: value
    modules["voluptuous"].Optional = lambda value: value
    modules["homeassistant.const"].ATTR_ENTITY_ID = "entity_id"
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
        self.assertEqual(self.calls[-1][2]["temperature"], 70)

    async def test_active_projection_does_not_overwrite_other_season(self):
        config = integration._normalized_config(legacy_config())
        config["seasonal_profiles"]["winter"]["home"]["climate.room"] = {"hvac_mode": "heat", "temperature": 67}
        config["season"] = "winter"
        normalized = integration._normalized_config(config)
        self.assertEqual(normalized["profiles"]["home"]["climate.room"]["temperature"], 67)
        self.assertEqual(normalized["seasonal_profiles"]["summer"]["home"]["climate.room"]["temperature"], 74)


if __name__ == "__main__":
    unittest.main()
