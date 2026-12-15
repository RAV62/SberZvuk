#!/bin/bash
# ZVUK: установка зависимостей. Файлы копирует и регистрирует штатный инсталлятор Volumio.
set -u

PLUGIN_DIR="$(cd "$(dirname "$0")" && pwd)"
LOG=/tmp/zvuk-npm-install.log

# Установщик Volumio запускает этот скрипт через sudo. Даже если npm упадёт,
# возвращаем владельца и права созданным файлам, иначе следующая установка
# упрётся в root-овские node_modules/каталоги.
if id volumio >/dev/null 2>&1; then
  fix_ownership() {
    chown -R volumio:volumio "$PLUGIN_DIR" 2>/dev/null || true
    chmod -R u+rwX "$PLUGIN_DIR" 2>/dev/null || true
  }
  trap fix_ownership EXIT
fi

echo "ZVUK: проверяем зависимости..."

if [ -d "$PLUGIN_DIR/node_modules/kew" ] && [ -d "$PLUGIN_DIR/node_modules/v-conf" ]; then
  echo "ZVUK: зависимости уже на месте, npm не нужен"
else
  NPM=""
  if command -v npm >/dev/null 2>&1; then
    NPM="npm"
  elif command -v node >/dev/null 2>&1; then
    for CLI in /volumio/node_modules/npm/bin/npm-cli.js \
               /usr/local/lib/node_modules/npm/bin/npm-cli.js \
               /usr/lib/node_modules/npm/bin/npm-cli.js; do
      if [ -f "$CLI" ]; then
        NPM="node $CLI"
        break
      fi
    done
  fi

  if [ -z "$NPM" ]; then
    echo "ZVUK: npm не найден, а зависимостей нет"
    exit 1
  fi

  echo "ZVUK: устанавливаем зависимости ($NPM)..."
  cd "$PLUGIN_DIR"
  if ! $NPM install --omit=dev > "$LOG" 2>&1; then
    echo "ZVUK: ошибка npm, лог:"
    tail -25 "$LOG"
    exit 1
  fi
  echo "ZVUK: зависимости установлены"
fi

echo "ZVUK: install.sh завершён"
echo "plugininstallend"
exit 0
