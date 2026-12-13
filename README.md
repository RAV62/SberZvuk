# ZVUK — плагин Volumio

Плагин для Volumio, добавляющий музыку и радио сервиса Звук (zvuk.com):
потоки по жанрам и настроению, FM- и цифровые радиостанции, волна-иконки потоков.

## Установка

> Плагин не проверен Volumio, поэтому установщик предупредит об этом — это нормально.

### 1. Включить SSH

Откройте в браузере `http://volumio.local/dev` и нажмите **Enable SSH**.

### 2. Подключиться к устройству

```bash
ssh volumio@volumio.local
# пароль по умолчанию: volumio
```

### 3. Установить git (в Volumio он не предустановлен)

```bash
sudo apt-get update && sudo apt-get install -y git
```

### 4. Склонировать репозиторий

```bash
cd ~
git clone https://github.com/RAV62/SberZvuk.git
cd SberZvuk
```

### 5. Установить плагин

**Важно:** команда запускается только изнутри папки плагина, без аргументов.
С путём в аргументе (`volumio plugin install /path/to/folder`) установщик ответит
«No package found».

```bash
volumio plugin install
```

На вопрос `Do you want to install this plugin anyway?` ответьте `Yes`.

### 6. Перезапустить Volumio и включить плагин

```bash
volumio vrestart
```

Затем в веб-интерфейсе: **Настройки → Плагины → Установленные плагины** —
включите ZVUK тумблером.

## Обновление плагина

Плагин уже установлен? Команда `plugin install` в этом случае завершится ошибкой
**«Plugin zvuk already exists»** — так и должно быть, это защита от повторной установки.
Для обновления используется другая команда:

```bash
cd ~/SberZvuk
git pull
volumio plugin update
volumio vrestart
```

`plugin update` обновляет файлы плагина, не трогая настройки: они лежат отдельно
в `/data/configuration/music_service/zvuk` и переживают и обновление, и переустановку.

### Если CLI «завис» на 70%

После строки «Плагин успешно обновлён» установщик иногда не завершает сессию сам —
это известная особенность индикатора, файлы уже установлены. Нажмите `Ctrl+C`
и выполните `volumio vrestart`.

## Известные предупреждения при установке

Эти строки не являются ошибкой, установка продолжается:

```
The plugin has no node version dependency information.
The plugin has no Volumio version dependency information.
The plugin may not work on this version of Volumio
```

## Проверка установки

В логе должна появиться строка со штампом версии:

```bash
journalctl -u volumio --no-pager -n 100 | grep -i "ZVUK: плагин"
# ZVUK: плагин v0.0.94 запущен
```
