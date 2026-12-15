# Откат версий ZVUK

## Git

Актуальные стабильные версии — теги `v*-stable`. Посмотреть последние:

```bash
git tag -l 'v*-stable' --sort=-v:refname | head -n 5
```

Каждый этап ведётся отдельно:

1. изменения собираются в ветке `stage/v0.1.x`;
2. перед проверкой ветка вливается в `main` и ставится тег `v0.1.x-rc`;
3. вы обновляетесь штатной кнопкой из `main`;
4. после успешной проверки ставится стабильный тег `v0.1.x-stable`.

Force-push не используется. На время проверки `main` содержит проверяемую версию; предыдущая стабильная версия всегда доступна по тегу и в резервной копии устройства. При провале изменения откатываются коммитом `git revert` и `main` возвращается к предыдущей версии.

Локально вернуться на базовую версию:

```bash
git checkout <нужный-стабильный-тег>
```

Вернуться назад коммитом в `main`:

```bash
git revert <sha-коммита>
git push origin main
```

Встроенный updater сравнивает файлы с `main` и не блокирует понижение версии, поэтому после revert можно снова нажать кнопку обновления. Но надёжнее сначала восстановить архив устройства из раздела ниже.

## Резервная копия устройства

Перед установкой новой версии сохраните установленный плагин и настройки:

```bash
sudo tar czf /home/volumio/zvuk-backup-$(date +%Y%m%d-%H%M).tar.gz \
  /data/plugins/music_service/zvuk \
  /data/configuration/music_service/zvuk
```

Архив содержит токен и пользовательские настройки. Не публикуйте его и не добавляйте в git.

Проверить содержимое архива:

```bash
tar tzf /home/volumio/zvuk-backup-*.tar.gz | head
```

## Восстановление на устройстве

1. Отключите плагин ZVUK в веб-интерфейсе Volumio.
2. Распакуйте нужный архив от root:

```bash
sudo tar xzf /home/volumio/zvuk-backup-YYYYMMDD-HHMM.tar.gz -C /
```

3. Перезапустите Volumio:

```bash
volumio vrestart
```

4. Включите плагин и проверьте воспроизведение.

## Если сломалось обновление из GitHub

Если кнопка обновления не работает, установите предыдущую версию из git-тега вручную:

```bash
cd /home/volumio/SberZvuk
sudo chown -R volumio:volumio /home/volumio/SberZvuk
git fetch --tags
STABLE=$(git tag -l 'v*-stable' --sort=-v:refname | head -n 1)
git checkout "$STABLE"
volumio plugin update
volumio vrestart
```
