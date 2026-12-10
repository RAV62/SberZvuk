#!/bin/sh
# ZVUK plugin install script — работает в двух режимах:
#
# 1) Штатный инсталлятор (`volumio plugin install`): файлы уже скопированы
#    Volumio в /data/plugins, здесь только npm-зависимости и права.
# 2) Ручная установка (git clone + sudo bash install.sh): копируем плагин,
#    прописываем его в plugins.json и перезапускаем Volumio.
#
# Автоопределение: если скрипт запущен изнутри папки назначения — это
# инсталлятор, копировать файлы нельзя (иначе установка падает).

set -u

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
DST_DIR="/data/plugins/music_service/zvuk"

find_npm() {
  if command -v npm >/dev/null 2>&1; then
    echo "npm"
  elif [ -x /usr/local/bin/npm ]; then
    echo "/usr/local/bin/npm"
  elif [ -x /volumio/node_modules/npm/bin/npm-cli.js ]; then
    echo "node /volumio/node_modules/npm/bin/npm-cli.js"
  else
    echo ""
  fi
}

install_deps() {
  NPM_BIN="$(find_npm)"
  if [ -z "$NPM_BIN" ]; then
    echo "ZVUK: npm не найден, пропускаем установку зависимостей"
    return 0
  fi
  echo "ZVUK: устанавливаем зависимости..."
  if ! $NPM_BIN install --omit=dev > /tmp/zvuk-npm-install.log 2>&1; then
    echo "ZVUK: ошибка npm, последние строки лога:"
    tail -20 /tmp/zvuk-npm-install.log
    return 1
  fi
  echo "ZVUK: зависимости установлены"
  return 0
}

if [ "$SRC_DIR" = "$DST_DIR" ]; then
  # --- Режим штатного инсталлятора: файлы уже на месте ---
  install_deps || exit 1
  chown -R volumio:volumio "$DST_DIR" 2>/dev/null || true
  echo "ZVUK: install.sh завершён"
  echo "plugininstallend"
  exit 0
fi

# --- Ручной режим: копируем плагин и регистрируем ---
echo "ZVUK: копируем плагин..."
mkdir -p /data/plugins/music_service
rm -rf "$DST_DIR"
cp -r "$SRC_DIR" "$DST_DIR"
chown -R volumio:volumio "$DST_DIR" 2>/dev/null || true

install_deps || exit 1

# Конфигурация: существующий токен при переустановке не затирается
CONF_DIR="/data/configuration/music_service/zvuk"
if [ ! -f "$CONF_DIR/config.json" ]; then
  mkdir -p "$CONF_DIR"
  cp "$DST_DIR/config.json" "$CONF_DIR/config.json"
  chown volumio:volumio "$CONF_DIR/config.json"
fi

# Регистрация в plugins.json с версией из package.json
VERSION=$(python3 -c "import json;print(json.load(open('$DST_DIR/package.json'))['version'])")
ZVUK_VERSION="$VERSION" python3 - <<'EOF'
import json, os

PLUGINS_JSON = "/data/plugins/plugins.json"
ENTRY = {
    "type": "music_service",
    "prettyName": "Звук",
    "version": os.environ.get("ZVUK_VERSION", "0.0.18"),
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

chown -R volumio:volumio "$CONF_DIR" 2>/dev/null || true

echo "ZVUK: перезапуск Volumio..."
systemctl restart volumio || true
echo "ZVUK: плагин установлен, версия ${VERSION}"
echo "plugininstallend"
exit 0
