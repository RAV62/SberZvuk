# Плагин «Звук» (zvuk.com) для Volumio

Музыкальный сервис **zvuk.com** для Volumio: подборки (главное, позитив, потоки),
плейлисты пользователя, подписки на артистов, релизы и треки.

Версия: **0.0.17**

- Скачивает плейлисты пользователя, «Главное», «На позитиве», «Поток 1–4»;
- Раздел «Артисты» — подписки из профиля Звука, внутри артиста — релизы, внутри релиза — треки;
- Раздел «Подборки» принимает ссылки вида `https://zvuk.com/artist/<id>`, `https://zvuk.com/playlist/<id>`;
- Все обращения к API — через GraphQL zvuk.com с личным токеном;
- Ни один ответ сервера не может уронить плагин: каждая ветка обёрнута в перехват ошибок.

---

## 1. Что нужно

- Volumio 3.x на устройстве, доступ по SSH (`volumio@volumio`, пароль по умолчанию `volumio`);
- Токен Звука (инструкция в разделе 5);
- Доступ к GitHub с устройства (или с компьютера для варианта Б).

## 2. Установка напрямую с GitHub (основной способ)

Все команды выполняются **на устройстве** по SSH:

```bash
# перейти в рабочую папку
cd /home/volumio

# скачать репозиторий (замените ВАШ_ЛОГИН/ИМЯ_РЕПО один раз на свои значения)
wget -O zvuk-src.zip https://github.com/ВАШ_ЛОГИН/ИМЯ_РЕПО/archive/refs/heads/main.zip
unzip -o zvuk-src.zip

# у unzip папка будет с суффиксом "-main" (например, zvuk-main);
# узнаём точное имя и копируем в плагиновую директорию
SRC=$(ls -d zvuk-src*/ | head -1)
sudo rm -rf /data/plugins/music_service/zvuk
sudo mkdir -p /data/plugins/music_service/zvuk
sudo cp -r "$SRC"index.js "$SRC"package.json "$SRC"ui_config.json   /data/plugins/music_service/zvuk/ 2>/dev/null || true
sudo cp -r "$SRC"i18n /data/plugins/music_service/zvuk/ 2>/dev/null || true

# права и перезапуск
sudo chown -R volumio:volumio /data/plugins/music_service/zvuk
sudo systemctl restart volumio
```

Через 1–2 минуты после перезапуска: **Настройки → Плагины → установленные** —
плагин «Звук», включить, если не включился сам.

> Если на устройстве есть `git`, то же самое можно сделать одной строкой:
> `sudo git clone https://github.com/ВАШ_ЛОГИН/ИМЯ_РЕПО.git /tmp/zvuk-repo` —
> и далее скопировать файлы так же, как выше.

## 3. Установка через zip (вариант Б, с компьютера)

1. На компьютере: склонировать репо, в корне выполнить `volumio plugin package`
   (если CLI нет — упаковать содержимое корня репо в `package.zip`);
2. Скопировать zip на устройство: `scp .\package.zip volumio@volumio:/home/volumio/`;
3. На устройстве: **Настройки → Плагины → Установить из файла** → выбрать zip;
4. Перезапуск: `sudo systemctl restart volumio`.

## 4. Обновление уже установленного плагина

Повторить раздел 2 целиком — он затирает старые файлы. Перед затиранием
при желании сохранить текущую версию в резерв:

```bash
sudo cp -r /data/plugins/music_service/zvuk /home/volumio/zvuk-backup-$(date +%H%M)
```

⚠️ Не держите бэкап внутри `/data/plugins/music_service/` — Volumio просканирует
её как отдельный плагин и покажет призрака-дубликат в списке.

## 5. Токен

Токен берётся из приложения или сайта Звука (значение заголовка `X-Auth-Token`
любого запроса в разделе «для разработчиков» браузера / снифера приложения).

**Способ 1 — через интерфейс:** Настройки → Плагины → «Звук» → «Настройки» →
вставить токен → сохранить.

**Способ 2 — через файл (точно и без интерфейса):**

```bash
sudo nano /data/configuration/music_service/zvuk/config.json
```

содержимое:

```json
{
  "token": { "type": "string", "value": "ВАШ_ТОКЕН" }
}
```

сохранить (Ctrl+O, Enter, Ctrl+X) и перезапустить: `sudo systemctl restart volumio`.

Если есть сохранённый бэкап конфига, можно вернуть его целиком:

```bash
mkdir -p /data/configuration/music_service/zvuk
cp ~/zvuk-config-backup.json /data/configuration/music_service/zvuk/config.json
sudo systemctl restart volumio
```

## 6. Проверка после установки

```bash
# версия на диске
grep '"version"' /data/plugins/music_service/zvuk/package.json
# признак новой ветки (должно быть больше 0)
grep -c "getArtists" /data/plugins/music_service/zvuk/index.js
# журнал загрузки: должна быть строка Loading plugin "zvuk" БЕЗ "failed to load"
sudo journalctl -u volumio --since "5 minutes ago" --no-pager | grep -i zvuk | tail -10
```

В интерфейсе:

- **Звук → Подборки**: «Главное», «На позитиве», «Поток 1–4» — играют;
- **Звук → Плейлисты**: личные плейлисты профиля — на месте;
- **Звук → Артисты**: подписки профиля; внутри артиста — релизы, внутри релиза — треки, играют;
- **Звук → Подборки → Добавить ссылку**: `https://zvuk.com/artist/209634678` — открывается как папка с релизами.

## 7. Если что-то пошло не так

| Симптом | Причина | Лечение |
|---|---|---|
| `Cannot find module 'kew'` в журнале | старая версия 0.0.16 на диске | повторить раздел 2 (обновить файлы) |
| Версия в интерфейсе не совпадает с диском | кэш реестра плагинов | `sudo sed -i 's/"version": "0\.0\.X"/"version": "0.0.17"/' /data/plugins/plugins.json && sudo systemctl restart volumio` |
| «Не удалось записать файлы» при обновлении через интерфейс | сбой обновлялки, файлы часто уже записаны | проверить раздел 6; если файлы на месте — только перезапуск |
| Дубликат плагина в списке | лишняя папка рядом с zvuk в `/data/plugins/music_service/` | `ls -la /data/plugins/music_service/` — лишнее перенести: `sudo mv <папка> /home/volumio/` |
| Раздел «Артисты» пуст | нет подписок в профиле Звука | подписаться в приложении Звука, обновить страницу |

**Быстрый откат:** если перед обновлением сделан бэкап —

```bash
sudo rm -rf /data/plugins/music_service/zvuk
sudo cp -r /home/volumio/zvuk-backup-XXXX /data/plugins/music_service/zvuk
sudo systemctl restart volumio
```

## 8. История версий

- **0.0.17** — раздел «Артисты» (подписки → релизы → треки),ссылки на артистов в «Подборках»,
  все запросы обёрнуты в перехват ошибок; без внешних зависимостей (только встроенный `https`);
- **0.0.15** — последняя стабильная до «Артистов»: подборки, плейлисты, REST-фолбэк в explodeUri;
- **0.0.16** — дефектная (падала при загрузке: отсутствующий модуль `kew`); не использовать.
