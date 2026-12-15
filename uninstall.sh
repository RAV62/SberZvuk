#!/usr/bin/env bash

python3 - <<'EOF'
import json
import os

PLUGINS_JSON = "/data/configuration/plugins.json"
if os.path.isfile(PLUGINS_JSON):
    with open(PLUGINS_JSON) as f:
        try:
            data = json.load(f)
        except ValueError:
            data = {}
    if "music_service" in data and "zvuk" in data["music_service"]:
        del data["music_service"]["zvuk"]
        with open(PLUGINS_JSON, "w") as f:
            json.dump(data, f, indent=4, ensure_ascii=False)
    print("plugins.json cleaned")
EOF

echo "Zvuk plugin uninstalled"
echo "pluginuninstallend"
