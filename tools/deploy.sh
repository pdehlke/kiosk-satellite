#!/usr/bin/env bash
# Deploy dist/ and theme/ to the Home Assistant host, then bump the Lovelace resource's ?v= so
# browsers fetch the new card. Uploads go to a temp name and are renamed into place, so a client
# mid-fetch never reads a half-written file.
#
# Requires $HA_EDIT_KEY (SFTP) and $HA_TOKEN (WebSocket), both read by the homeassistant repo's
# skill scripts; neither value is printed.
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
skill=/Users/pde/src/github.com/pdehlke/homeassistant/.claude/skills/home-assistant/scripts
version="$(sed -n 's/^const VERSION = "\(.*\)";$/\1/p' "$repo/dist/kiosk-satellite-card.js")"
grep -q "from \"./icons.js?v=$version\"" "$repo/dist/kiosk-satellite-card.js" \
  || { echo "icons.js import ?v= does not match VERSION $version" >&2; exit 1; }
batch="$(mktemp)"
trap 'rm -f "$batch"' EXIT

cat >"$batch" <<EOF
-mkdir /config/www/kiosk-satellite
-mkdir /config/themes/kiosk-satellite
put $repo/dist/icons.js /config/www/kiosk-satellite/icons.js.tmp
put $repo/dist/kiosk-satellite-card.js /config/www/kiosk-satellite/kiosk-satellite-card.js.tmp
put $repo/theme/kiosk-satellite.yaml /config/themes/kiosk-satellite/kiosk-satellite.yaml.tmp
rename /config/www/kiosk-satellite/icons.js.tmp /config/www/kiosk-satellite/icons.js
rename /config/www/kiosk-satellite/kiosk-satellite-card.js.tmp /config/www/kiosk-satellite/kiosk-satellite-card.js
rename /config/themes/kiosk-satellite/kiosk-satellite.yaml.tmp /config/themes/kiosk-satellite/kiosk-satellite.yaml
EOF
python3 "$skill/ha_ssh.py" sftp "$batch" >/dev/null

remote="$(python3 "$skill/ha_ssh.py" ssh 'md5sum /config/www/kiosk-satellite/kiosk-satellite-card.js' | cut -d' ' -f1)"
local_sum="$(md5 -q "$repo/dist/kiosk-satellite-card.js")"
[[ "$remote" == "$local_sum" ]] || { echo "md5 mismatch: remote $remote local $local_sum" >&2; exit 1; }

haws() { (cd "$skill/.." && uv run --quiet --with aiohttp python3 scripts/haws.py "$1"); }
rid="$(haws '{"type":"lovelace/resources"}' | python3 -c 'import sys,json
for r in json.load(sys.stdin)["result"]:
    if "/local/kiosk-satellite/kiosk-satellite-card.js" in r["url"]: print(r["id"])')"
haws "{\"type\":\"lovelace/resources/update\",\"resource_id\":\"$rid\",\"res_type\":\"module\",\"url\":\"/local/kiosk-satellite/kiosk-satellite-card.js?v=$version\"}" >/dev/null
haws '{"type":"call_service","domain":"frontend","service":"reload_themes"}' >/dev/null
echo "deployed $version (md5 $remote)"
