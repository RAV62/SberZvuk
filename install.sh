#!/bin/bash
# ZVUK plugin install script.
# Файлы плагина копирует и регистрирует штатный инсталлятор Volumio.
# Здесь только установка npm-зависимостей, если они объявлены.

set -u

PLUGIN_DIR="$(cd "$(dirname "$0")" && pwd)"
LOG=/tmp/zvuk-npm-install.log

echo "ZVUK: устанавливаем зависимости..."

if [ -f "$PLUGIN_DIR/package.json" ] && grep -q '"dependencies"' "$PLUGIN_DIR/package.json"; then
  NPM=""
  if command -v npm >/dev/null 2>&1; then
    NPM="npm"
  elif [ -f /volumio/node_modules/npm/bin/npm-cli.js ]; then
    NPM="node /volumio/node_modules/npm/bin/npm-cli.js"
  fi

  if [ -n "$NPM" ]; then
    cd "$PLUGIN_DIR"
    if ! $NPM install --only=production > "$LOG" 2>&1; then
      echo "ZVUK: ошибка npm, последние строки лога:"
      tail -20 "$LOG"
      exit 1
    fi
    echo "ZVUK: зависимости установлены"
  else
    echo "ZVUK: npm не найден, пропускаем установку зависимостей"
  fi
else
  echo "ZVUK: зависимости не требуются"
fi

# Инсталлятор запускает скрипт от root — возвращаем файлы пользователю volumio,
# чтобы сервер мог их читать.
if id volumio >/dev/null 2>&1; then
  chown -R volumio:volumio "$PLUGIN_DIR" 2>/dev/null || true
fi

echo "ZVUK: install.sh завершён"
echo "plugininstallend"
exit 0
