# plugin-update

Общий код самообновления Volumio-плагинов RAV62.

Модуль не требует `.git` в установленном плагине:

1. берёт список файлов из GitHub API (`git/trees/<branch>?recursive=1`);
2. скачивает только отличающиеся файлы с `raw.githubusercontent.com`;
3. проверяет git-blob SHA-1 каждого файла;
4. проверяет JS-синтаксис и JSON через `update_guard.js`;
5. сохраняет `.bak`, пишет файлы и откатывает их при ошибке;
6. при необходимости запускает `install.sh` и перезапускает Volumio.

## Использование

Исходник лежит здесь, а в каждый плагин копируется скриптом:

```bash
node scripts/sync-plugin-update.js
```

Проверка синхронности:

```bash
node scripts/sync-plugin-update.js --check
```

Плагин создаёт обновлятор:

```js
const PluginUpdater = require('./plugin-update');

const updater = PluginUpdater.createUpdater({
  repo: 'RAV62/volumio',
  repoPath: 'plugins/radio-for-me',
  branch: 'main',
  root: __dirname,
  skipFiles: ['config.json', 'stations.json'],
  skipPrefixes: ['images/']
});
```

`checkForUpdate(cb)` возвращает версию и дату релиза с GitHub.

`update(cb)` обновляет изменившиеся файлы. Политика `skipFiles` /
`skipPrefixes` / `binaryPrefixes` задаётся плагином. Пользовательские данные
и изображения в обновление не попадают, если они исключены политикой.
