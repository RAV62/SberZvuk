#!/usr/bin/env bash

PLUGIN_DIR="/data/plugins/music_service/zvuk"
CONF_DIR="/data/configuration/music_service/zvuk"

# Первичная настройка конфигурации
if [ ! -f "$CONF_DIR/config.json" ]; then
  mkdir -p "$CONF_DIR"
  cp "$PLUGIN_DIR/config.json" "$CONF_DIR/config.json"
fi

# Регистрация в plugins.json
python3 - <<'EOF'
import json
import os

PLUGINS_JSON = "/data/plugins/plugins.json"
ENTRY = {
    "type": "music_service",
    "prettyName": "Zvuk",
    "version": "0.0.2",
    "icon": "fa-music",
    "isUpdated": False
}

data = {}
if os.path.isfile(PLUGINS_JSON):
    with open(PLUGINS_JSON) as f:
        try:
            data = json.load(f)
        except ValueError:
            data = {}

cat = data.setdefault("music_service", {})
cat["zvuk"] = ENTRY

with open(PLUGINS_JSON, "w") as f:
    json.dump(data, f, indent=4, ensure_ascii=False)
print("plugins.json updated")
EOF

echo "Zvuk plugin installed"
echo "plugininstallend"
