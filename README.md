# Air Scheduler

Air Scheduler is a Home Assistant custom integration for applying Home, Away, and Sleep climate profiles to multiple thermostats on a schedule, with a persistent Vacation override for holding every thermostat at a static setting.

The scheduler runs in the backend, so schedules keep working even when no dashboard is open. The editor is a custom Home Assistant sidebar panel instead of the integration Configure dialog.

## Install

Install with HACS as a custom integration, then restart Home Assistant.

Add the integration from **Settings > Devices & services > Add integration > Air Scheduler**.

After setup, open **Air Scheduler** from the Home Assistant sidebar.

Home Assistant 2026.3 or newer displays the included Air Scheduler logo in the integrations list, with optimized variants for light and dark themes.

## Configure in the Panel

The Air Scheduler panel has two working areas:

- **Schedule**: add managed `climate.*` entities, then add schedule segments inside each thermostat section.
- **State settings**: define Home, Away, Sleep, and Vacation settings per thermostat.

Home, Away, Sleep, and Vacation are global state names, but each state can have different settings for each thermostat. For example, Bedroom Home can be 68-74 while Downstairs Home can be 66-75.

## Vacation Mode

Configure the Vacation column under **State settings**, then use **Turn on vacation mode** in the panel header. Enabling it immediately applies each thermostat's Vacation settings, pauses scheduled profile changes, and persists across Home Assistant restarts. Turning it off resumes the schedule and immediately applies the currently scheduled profile to each thermostat.

HVAC mode is selected from a dropdown. Temperature fields that do not apply to the selected HVAC mode are disabled, shaded, and are not saved. Fan mode uses suggestions from Home Assistant when available, but also accepts custom values.

Compatibility notes:

- Frigidaire AC units from `bm1549/home-assistant-frigidaire` expose `off`, `cool`, `auto`, `fan_only`, and `dry`, with single target temperature and fan modes. Use `Temp` rather than `Low`/`High`.
- Ecobee through HomeKit can expose `heat`, `cool`, `heat_cool`, and `off` depending on HomeKit characteristics. Use `Temp` for `heat`/`cool`, and `Low`/`High` for `heat_cool`.

Schedule segments choose:

- which profile to apply,
- what time to apply it,
- which days it runs.

Each schedule segment belongs to the thermostat section where it was created.

Each thermostat also shows a Sunday-through-Saturday vertical week view. The view treats a segment as active from its start time until the next enabled segment for that thermostat, so you can quickly scan which Home, Away, or Sleep profile is active throughout the week.

## Config Shape

The panel stores a config like this:

```json
{
  "apply_on_start": true,
  "vacation_mode": false,
  "entities": ["climate.bedroom", "climate.downstairs"],
  "profiles": {
    "home": {
      "climate.bedroom": {
        "hvac_mode": "heat_cool",
        "target_temp_low": 68,
        "target_temp_high": 74
      },
      "climate.downstairs": {
        "hvac_mode": "heat_cool",
        "target_temp_low": 66,
        "target_temp_high": 75
      }
    },
    "away": {
      "climate.bedroom": {
        "hvac_mode": "heat_cool",
        "target_temp_low": 62,
        "target_temp_high": 80
      },
      "climate.downstairs": {
        "hvac_mode": "heat_cool",
        "target_temp_low": 60,
        "target_temp_high": 82
      }
    },
    "sleep": {
      "climate.bedroom": {
        "hvac_mode": "heat_cool",
        "target_temp_low": 64,
        "target_temp_high": 76
      },
      "climate.downstairs": {
        "hvac_mode": "heat_cool",
        "target_temp_low": 65,
        "target_temp_high": 78
      }
    },
    "vacation": {
      "climate.bedroom": {
        "hvac_mode": "heat_cool",
        "target_temp_low": 58,
        "target_temp_high": 82
      },
      "climate.downstairs": {
        "hvac_mode": "heat_cool",
        "target_temp_low": 58,
        "target_temp_high": 82
      }
    }
  },
  "schedules": [
    {
      "id": "weekday_morning_home",
      "name": "Weekday morning",
      "enabled": true,
      "days": ["mon", "tue", "wed", "thu", "fri"],
      "time": "06:30",
      "profile": "home",
      "entities": ["climate.bedroom"]
    },
    {
      "id": "downstairs_weekday_morning_home",
      "name": "Weekday morning",
      "enabled": true,
      "days": ["mon", "tue", "wed", "thu", "fri"],
      "time": "06:30",
      "profile": "home",
      "entities": ["climate.downstairs"]
    }
  ]
}
```

## Manual Override

Call `air_scheduler.apply_profile` to apply a profile immediately:

```yaml
profile: sleep
entity_id:
  - climate.bedroom
  - climate.downstairs
```

## Upgrade Notes

Version 0.4.1 adds local light- and dark-theme branding for the Home Assistant integrations list.

Version 0.4.0 adds persistent Vacation settings and vacation mode. Existing stored configurations are upgraded automatically with vacation mode off.

Version 0.3.0 replaces the integration Configure-menu editor with the Air Scheduler sidebar panel and restores one global schedule config with per-thermostat settings.

Current panel builds schedule segments under each thermostat. Older schedule entries that target multiple thermostats are split into one segment per thermostat when edited in the panel.
