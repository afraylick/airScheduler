# Air Scheduler

Air Scheduler is a Home Assistant custom integration for applying Home, Away, and Sleep climate profiles to multiple thermostats on a schedule, with a persistent Vacation override for holding each enabled thermostat at a static setting.

The scheduler runs in the backend, so schedules keep working even when no dashboard is open. The editor is a custom Home Assistant sidebar panel instead of the integration Configure dialog.

## Install

Install with HACS as a custom integration, then restart Home Assistant.

Add the integration from **Settings > Devices & services > Add integration > Air Scheduler**.

After setup, open **Air Scheduler** from the Home Assistant sidebar. The panel, WebSocket commands and direct user calls to `set_config`, `reload` and `apply_profile` require administrator access. Home Assistant automations can still call the actions without a user context.

Home Assistant 2026.3 or newer displays the included Air Scheduler logo in the integrations list, with optimized variants for light and dark themes.

## Configure in the Panel

The Timeline interface has three working areas:

- **Schedule**: choose a thermostat on the left and select a block on the horizontal **Timeline** to edit it below. **Week** shows vertical day columns. Disabled segments appear below either view so you can edit or re-enable them. Phones open in Timeline and use a thermostat dropdown. Add, duplicate, disable or remove segments, then **Save** to activate edits.
- **State settings**: edit Home, Away, Sleep and Vacation settings for the selected thermostat and season. HVAC and fan suggestions come from the entity. Preset mode and humidity are under Advanced settings.
- **Thermostats**: add or remove managed `climate.*` entities and choose which seasons each uses. Removing a thermostat removes its schedule segments and both seasons’ settings when saved.

Thermostat cards show the current temperature and HVAC action from Home Assistant. The scheduled profile label is calculated from the weekly schedule in HA’s configured timezone; it does not claim that a thermostat has confirmed those settings. Live state updates preserve edits in progress. The panel follows the Home Assistant theme and keeps HA’s sidebar menu available on phones.

## Editing Safeguards

**Revert** appears beside Save only while you have unsaved changes. It restores the last saved configuration without sending thermostat commands. If you turned Air Scheduler off, Revert keeps it off.

Deleting a segment or removing a thermostat shows a compact **Undo** message. Undo restores deleted segments, thermostat settings in both seasons, and affected schedules while preserving unrelated edits. You can undo the last 20 deletions until you Save or Revert; it does not recover deletions from earlier sessions.

If two enabled segments assign different profiles to the same thermostat at the same time on overlapping days, an inline warning identifies the conflict. Resolve the time, days or enabled state before saving. Identical-profile duplicates and segments on different days or thermostats are permitted.

The master Off switch works independently of draft validation: it stops scheduling without saving incomplete or conflicting edits. Those edits remain available to fix or Revert.

## Summer and Winter

Summer and Winter share **one weekly schedule**. Each season stores independent Home, Away, Sleep and Vacation settings for every thermostat. For example, Home can cool to 74 in Summer and heat to 68 in Winter, at the same scheduled times.

On **Thermostats**, use the **Summer** and **Winter** switches to the right of **Remove**, then select **Save**. Both switches default to on. You can turn off either season or both. Air Scheduler leaves that thermostat unchanged while disabled, including during Vacation, restarts and manual profile calls. The Schedule and State settings lists hide thermostats disabled for the selected season. Their schedules and settings are preserved. You can re-enable them under **Thermostats**. When the scheduler is on, re-enabling a thermostat for the current season applies its current scheduled profile or Vacation hold.

The season control saves all pending edits and, while Air Scheduler is on, immediately applies the selected season’s currently scheduled profile (or Vacation settings if Vacation mode is on). Seasons are selected manually; they do not change automatically with the calendar.

Upgrading copies existing profiles into both seasons independently, selects Summer, and leaves scheduling enabled. This preserves existing temperatures and HVAC modes; it does not automatically convert either season to heating or cooling. Customize each season in State settings.

## At Home override

In **Thermostats → At Home**, choose **Anyone** or a specific Home Assistant person, turn on the switch and select **Save**. The override is off by default. Anyone matches when at least one `person.*` entity reports `home`. Unknown, unavailable and missing people do not count as home.

During a scheduled Away period, the first matching arrival applies the selected season’s Home settings to participating thermostats. When the last matching person leaves, Away resumes if still scheduled. Changing the selection or disabling the override also takes effect on save. The timeline retains the original schedule. Sleep, Vacation, manual profile calls and disabled thermostats are unaffected.

## Scheduler On / Off

The header switch is the persistent master control for Air Scheduler. **Off stops timers and all scheduler profile actions while leaving thermostats at their current settings.** It does not power off HVAC equipment. Off survives HA restarts, and the manual `apply_profile` service reports an error while off.

Turning Air Scheduler back on immediately applies the selected season’s current scheduled profile, even if Apply current schedule on HA restart is unchecked. If Vacation mode is enabled, it restores the selected season’s Vacation hold instead. You can edit configuration while off.

While off, the workspace below the notice is dimmed and remains editable. Turning Off saves only the power state and keeps unfinished edits in the panel. Turning On, season changes and Vacation controls save pending edits immediately. Ordinary schedule and state-setting edits use the Save button.

## Vacation Mode

Configure the Vacation card for each season under **State settings**, then use **Vacation** in the panel header. Enabling it while Air Scheduler is on immediately applies each enabled thermostat's selected-season Vacation settings, pauses scheduled profile changes, and persists across Home Assistant restarts. Turning Vacation off while Air Scheduler is on resumes the schedule and immediately applies the currently scheduled profile to each enabled thermostat.

HVAC mode is selected from a dropdown. Only temperature fields that apply to the selected HVAC mode are shown and saved. Decimal steps and limits follow the entity when available. Fan mode uses suggestions from Home Assistant when available, but also accepts custom values.

Compatibility notes:

- Frigidaire AC units from `bm1549/home-assistant-frigidaire` expose `off`, `cool`, `auto`, `fan_only`, and `dry`, with single target temperature and fan modes. Use the single Target field.
- Ecobee through HomeKit can expose `heat`, `cool`, `heat_cool`, and `off` depending on HomeKit characteristics. Use Target for `heat`/`cool`, and Heat to / Cool to for `heat_cool`.

Schedule segments choose:

- which profile to apply,
- what time to apply it,
- which days it runs.

Each schedule segment belongs to the thermostat selected when it was created.

Each thermostat also shows a Sunday-through-Saturday vertical week view. The view treats a segment as active from its start time until the next enabled segment for that thermostat, so you can quickly scan which Home, Away, or Sleep profile is active throughout the week.

## Config Shape

Use the shared `schedules` array and the seasonal profile map. A complete two-thermostat example is in [examples/schedule.json](examples/schedule.json).

```json
{
  "enabled": true,
  "season": "summer",
  "at_home": {"enabled": false, "person": "anyone"},
  "apply_on_start": true,
  "vacation_mode": false,
  "entities": [
    "climate.bedroom"
  ],
  "seasonal_enabled": {
    "climate.bedroom": {"summer": true, "winter": false}
  },
  "seasonal_profiles": {
    "summer": {
      "home": {
        "climate.bedroom": {
          "hvac_mode": "cool",
          "temperature": 74
        }
      },
      "away": {
        "climate.bedroom": {
          "hvac_mode": "cool",
          "temperature": 80
        }
      },
      "sleep": {
        "climate.bedroom": {
          "hvac_mode": "cool",
          "temperature": 72
        }
      },
      "vacation": {
        "climate.bedroom": {
          "hvac_mode": "cool",
          "temperature": 82
        }
      }
    },
    "winter": {
      "home": {
        "climate.bedroom": {
          "hvac_mode": "heat",
          "temperature": 68
        }
      },
      "away": {
        "climate.bedroom": {
          "hvac_mode": "heat",
          "temperature": 62
        }
      },
      "sleep": {
        "climate.bedroom": {
          "hvac_mode": "heat",
          "temperature": 65
        }
      },
      "vacation": {
        "climate.bedroom": {
          "hvac_mode": "heat",
          "temperature": 58
        }
      }
    }
  },
  "schedules": [
    {
      "id": "bedroom_morning",
      "name": "Morning at home",
      "enabled": true,
      "days": [
        "mon",
        "tue",
        "wed",
        "thu",
        "fri"
      ],
      "time": "06:30",
      "profile": "home",
      "entities": [
        "climate.bedroom"
      ]
    }
  ]
}
```

For a single person, replace `"anyone"` with their entity ID, such as `"person.alex"`.

Configuration responses also contain `profiles`, an active-season projection retained for compatibility. When `seasonal_profiles` is supplied it is authoritative; edit that map, not the derived `profiles` projection. Legacy configs containing only `profiles` remain accepted and are copied into both seasons.

## Manual Override

While Air Scheduler is on, call `air_scheduler.apply_profile` to immediately apply a profile from the selected season:

```yaml
profile: sleep
entity_id:
  - climate.bedroom
  - climate.downstairs
```

## Upgrade Notes

Version 0.5.3 hides thermostats disabled for the active season in the desktop sidebar and mobile picker. If the selected thermostat is hidden, the panel selects the first enabled thermostat. Restart Home Assistant and refresh the browser after updating.

Version 0.5.2 adds the At Home override and per-thermostat Summer and Winter switches. Existing thermostats stay enabled for both seasons by default. Direct user calls to all three actions now require admin access. Restart Home Assistant and refresh the browser after updating.

Unloading the last Air Scheduler entry stops timers and presence monitoring without changing the saved power switch. If a climate command fails during dispatch, check the Home Assistant log. The scheduler continues with the remaining thermostats and future events.

Version 0.5.1 moves thermostats to the left of the horizontal Timeline, retains the vertical Week view, and dims the editable workspace while the scheduler is off. Restart Home Assistant and refresh the browser after updating.

Version 0.5.0 adds the responsive Timeline panel, separate Summer/Winter profiles with one shared schedule, and a persistent master on/off switch. Existing profiles are copied to both seasons; existing schedules and Vacation mode are retained. Restart Home Assistant and refresh the browser after updating.


Version 0.4.1 adds local light- and dark-theme branding for the Home Assistant integrations list.

Version 0.4.0 adds persistent Vacation settings and vacation mode. Existing stored configurations are upgraded automatically with vacation mode off.

Version 0.3.0 replaces the integration Configure-menu editor with the Air Scheduler sidebar panel and restores one global schedule config with per-thermostat settings.

Current panel builds schedule segments under each thermostat. Older schedule entries that target multiple thermostats are split into one segment per thermostat when edited in the panel.

## Local Validation

Run `python3 -m unittest discover -s tests -v`, `node tests/frontend.test.cjs` and `node --check custom_components/air_scheduler/frontend/air-scheduler-panel.js`.

The scheduler tests load the real integration with fake HA clock, storage and services. They cover seasonal migration, profile selection, restart/off/Vacation behavior, timer callbacks, persistence failure, concurrent controls, admin registration, invalid drafts, service failures, unloading and the example configuration. They do not replace testing on a live HA installation.

For a browser preview, run `python3 -m http.server 8767 --bind 127.0.0.1` from the repository and open `http://127.0.0.1:8767/tools/panel-preview.html`. This runs the production panel against demo data; it does not connect to HA or real thermostats. The preview includes theme, live-update and failed-save controls.
