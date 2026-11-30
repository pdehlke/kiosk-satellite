# Kiosk Satellite

A full-screen wall-tablet dashboard for Home Assistant, built as one Lovelace custom card. It
replicates the design in the r/homeassistant post "Kiosk Satellite Custom Dashboard": a sidebar of
rooms taken from Home Assistant areas, a Home hub, one shared layout for every room, a Scenes page
and a Music Assistant page, plus alarms and timers that ring on the tablet itself.

Design decisions, rejected alternatives and verification are recorded in the homeassistant repo at
`docs/kiosk-satellite/kiosk-satellite-dashboard.md`.

## Files

| Path | What it is |
| --- | --- |
| `dist/kiosk-satellite-card.js` | The card. Vanilla JS, no build step, no dependencies |
| `dist/icons.js` | Lucide icon paths, generated |
| `theme/kiosk-satellite.yaml` | Matching Home Assistant theme, set on the dashboard view |
| `tools/build-icons.py` | Regenerates `dist/icons.js` from lucide-static SVGs |
| `tools/deploy.sh` | SFTP deploy to `/config/www/kiosk-satellite/`, md5 check, resource `?v=` bump |

## Install

1. Copy `dist/*` to `/config/www/kiosk-satellite/` and `theme/kiosk-satellite.yaml` to
   `/config/themes/kiosk-satellite/`, then reload themes.
2. Add the Lovelace resource `/local/kiosk-satellite/kiosk-satellite-card.js?v=<VERSION>` as a
   JavaScript module.
3. Create a dashboard with one `panel` view, `theme: Kiosk Satellite`, holding the card.

## Card config

```yaml
type: custom:kiosk-satellite-card
title: Home Control
rooms: [living_room, kitchen, office]     # area ids in sidebar order; default: areas with lights
favorites:                                 # "Shown on Home" tiles
  - light.kitchen_island
  - entity: light.dinner_only              # tile shows this entity's state
    name: Dinner Lights                    # optional label override
    tap: scene.dinner_lights               # a tap runs this scene or script instead of toggling;
                                           # a scene's members drive the count and state line
climates:                                  # default: every climate entity
  - entity: climate.north
    name: North Zone
    short: North                           # label on the zone switcher
power:                                     # live power card beside "N lights on"; replaces the lock card
  solar: sensor.homie_solar_generation     # kW
  house: sensor.homie_whole_house_load     # kW
  grid: sensor.homie_grid_flow             # kW, negative while exporting
  today: {produced: sensor.produced_today, used: sensor.used_today, exported: sensor.exported_today, imported: sensor.imported_today}
lock: lock.front_door                      # used only when power is unset; the slot is empty if no lock exists
lock_name: Front Door                      # optional label override
weather: weather.openweathermap
aqi: sensor.air_quality_index               # optional; shown on the weather card in EPA band colours
alarm_panel: alarm_control_panel.alarmo    # used when there are no cameras
scenes:                                    # entity ids that just run, or Homie-style entries:
  - script.evening
  - activate: script.scene_dinner
    name: Dinner
    icon: flame
    entities: [light.dinner_lights]        # glows when any is on (every one with all: true)
    off:                                   # a tap while glowing turns entities off, then runs these
      - {service: media_player.media_stop, entity_id: media_player.crestron}
  - activate: script.all_rooms_airplay
    entities: [switch.crestron_kitchen_audio]
    all: true
    activate_only: true                    # glows, but a tap always runs it
battery_entity: sensor.tablet_battery      # optional; default is the browser Battery API
exclude: [light.something]                 # hide entities from room grids
names: {light.x: Better Name}              # display-name overrides
room_icons: {garage: car}                  # Lucide icon name per area id
alarm_presets:                             # default: Work day 07:00 Mon-Fri, Day off 09:00 Sat-Sun
  - {label: Early, time: "06:00", days: [1, 2, 3, 4, 5]}
timer_presets: [5, 20]
av:                                        # A/V page: Crestron audio zones
  link: binary_sensor.crestron_link_aads
  refresh: button.crestron_audio_refresh
  all_on: script.all_rooms_airplay           # called as script.<name>, so the button stays busy until done
  all_off: script.all_av_off
  zones:
    - {name: Kitchen, power: switch.x_audio, source: select.x_source, volume: number.x_volume, mute: switch.x_mute}
tv:                                        # TV page: Harmony on the left, the Samsung set on the right
  harmony: remote.harmony_hub
  volume_device: Integra AV Receiver       # Harmony device that takes VolumeUp/VolumeDown/Mute
  activities: [{name: Watch TV, icon: tv}] # plus an All Off button, always
  player: media_player.living_room_tv      # power and on/off state
  remote: remote.living_room_tv            # pad keys
  pad: {up: KEY_UP, down: KEY_DOWN, left: KEY_LEFT, right: KEY_RIGHT, ok: KEY_ENTER, back: KEY_RETURN, home: KEY_HOME, menu: KEY_MENU}
  shortcuts: []                            # {label, kind: key|source|app, value}; row hidden when empty
irrigation:                                # Irrigation page
  confirm_start: true                      # ask "Start <zone>?" before turning a zone on
  zones: [{name: North, entity: switch.main_irrigation_north}]
nas:                                       # NAS page, shown to admin users only
  health: sensor.nas_health                # Healthy / Attention / Critical / Unknown
  dsm_url: https://192.168.4.106:5001      # Open DSM button, shown unless Healthy
  tiles: [{name: Volume used, entity: sensor.x, format: percent}]
  system: [{name: Fan Mode, entity: select.x, inert: true}]   # inert: no more-info on tap
  checks: [{section: Drive 1}, {name: SMART, entity: sensor.x}]
  # formats: percent, temp, tb, safety (on = Alert), update (on = Available), uptime; default raw state
music:
  default_player: media_player.crestron
  players: [media_player.crestron, media_player.gym]   # default: every Music Assistant player
  names: {media_player.lsx_ii_045089_2: Office KEF}
  pinned: [library://radio/34]                          # shown first, with a pin badge
  config_entry_id: 01ABC...                             # default: looked up
```

Per-tablet settings (rooms to hide, clock format, screen saver delay and style) live in the
tablet Settings dialog, not in the card config. The screen saver defaults to a black screen after
five minutes without a touch.

## Deploy

Bump `VERSION` at the top of `dist/kiosk-satellite-card.js`, and the `?v=` on its `icons.js`
import to the same value, then run `tools/deploy.sh`. The script refuses to deploy if the two differ. It needs
`$HA_EDIT_KEY` and `$HA_TOKEN` and the SSH add-on running.

## License

MIT, see [LICENSE](LICENSE). `dist/icons.js` is generated from [Lucide](https://lucide.dev) icons,
which are under the ISC license; their notice is kept at the top of that file.
