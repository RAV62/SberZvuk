#!/usr/bin/env bash
#
# Установка плагина «Звук» для Volumio одной командой:
#   git clone https://github.com/RAV62/SberZvuk.git zvuk && cd zvuk && sudo bash install.sh
#
set -e

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
DST_DIR="/data/plugins/music_service/zvuk"
CONF_DIR="/data/configuration/music_service/zvuk"

echo "ZVUK: копируем плагин..."
sudo mkdir -p /data/plugins/music_service
sudo rm -rf "$DST_DIR"
sudo cp -r "$SRC_DIR" "$DST_DIR"
sudo chown -R volumio:volumio "$DST_DIR"

# --- Зависимости Node.js (kew, v-conf) ---
cd "$DST_DIR"
NPM_BIN=""
if [ -n "$(command -v npm)" ]; then
  NPM_BIN="npm"
elif [ -x /usr/local/bin/npm ]; then
  NPM_BIN="/usr/local/bin/npm"
elif [ -x /volumio/node_modules/npm/bin/npm-cli.js ]; then
  NPM_BIN="node /volumio/node_modules/npm/bin/npm-cli.js"
fi

if [ -n "$NPM_BIN" ]; then
  echo "ZVUK: устанавливаем зависимости..."
  sudo $NPM_BIN install --omit=dev
else
  echo "ZVUK: npm не найден. Выполните 'sudo apt-get install -y npm' и запустите install.sh ещё раз."
  exit 1
fi

# --- Конфигурация: существующий токен при переустановке НЕ затирается ---
if [ ! -f "$CONF_DIR/config.json" ]; then
  sudo mkdir -p "$CONF_DIR"
  sudo cp "$DST_DIR/config.json" "$CONF_DIR/config.json"
  sudo chown volumio:volumio "$CONF_DIR/config.json"
fi

# --- Регистрация в plugins.json с версией из package.json ---
VERSION=$(python3 -c "import json;print(json.load(open('$DST_DIR/package.json'))['version'])")
ZVUK_VERSION="$VERSION" python3 - <<'EOF'
import json, os

PLUGINS_JSON = "/data/plugins/plugins.json"
ENTRY = {
    "type": "music_service",
    "prettyName": "Звук",
    "version": os.environ.get("ZVUK_VERSION", "0.0.8"),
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

data.setdefault("music_service", {})["zvuk"] = ENTRY

with open(PLUGINS_JSON, "w") as f:
    json.dump(data, f, indent=4, ensure_ascii=False)
print("plugins.json updated, version", ENTRY["version"])
EOF

sudo chown -R volumio:volumio "$DST_DIR" "$CONF_DIR"

echo "ZVUK: перезапуск Volumio..."
sudo systemctl restart volumio
echo "ZVUK: плагин установлен, версия ${VERSION}"
echo "plugininstallend"
