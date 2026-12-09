ZVUK PLUGIN 0.0.6 — установка на чистый Volumio

Что внутри:
  index.js        — навигация + воспроизведение (v0.0.6)
  package.json    — ИСПРАВЛЕН (блок volumio_info с boot_priority; без него
                    Volumio падает на старте: 'Cannot read boot_priority')
  config.json     — настройки по умолчанию (token, quality)
  UIConfig.json   — страница настроек (токен, качество)
  i18n/           — переводы
  icons/zvuk.png  — иконка источника
  install.sh      — регистрация плагина в plugins.json
  uninstall.sh    — снятие с регистрации

Установка на свежий Volumio:
  1) Папку zvuk целиком скопировать на малину, например в /tmp:
       scp -r zvuk volumio@volumio:/tmp/
  2) Установить:
       sudo mkdir -p /data/plugins/music_service
       sudo cp -r /tmp/zvuk /data/plugins/music_service/
       sudo bash /data/plugins/music_service/zvuk/install.sh
       sudo systemctl restart volumio
  3) В веб-интерфейсе Ctrl+F5, затем: Настройки -> Плагины -> иконка "Звук"
     -> вставить токен (страница zvuk.com/api/tiny/profile, поле token) -> Сохранить.

Проверка:
  Главная -> Звук -> Плейлисты / Избранное -> Play на треке.

Качество звука (в настройках):
  high  — 320 kbps (может требовать подписку; если недоступно, плагин
          автоматически возьмёт следующее доступное)
  mid   — 128 kbps
  flac  — только по подписке; плагин вернётся на mp3, если FLAC недоступен.

Как это играет: при нажатии Play плагин спрашивает у Звука прямую ссылку
на поток (GraphQL getMedia -> stream; при сбое REST api/tiny/tracks) и
отдаёт её mpd — плеер, очередь и звук ведёт сам mpd.
