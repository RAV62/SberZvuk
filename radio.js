'use strict';

// v0.0.26: ветка «Радио» — каталог станций Звука
// v0.0.59: запрос выровнен с книжным gql (формат+UA), 401/403, атомарный кеш, повтор выкачки, счётчик логотипов и воспроизведение их потоков.
// Прямые потоки (ICY) MPD играет нативно; для HLS поднимается локальный ffmpeg-мост:
// ffmpeg декодирует HLS и раздаёт MP3-поток на 127.0.0.1, который MPD ест без вопросов.

var spawn = require('child_process').spawn;
var fs = require('fs');
var path = require('path');
var https = require('https');
var http = require('http');
var libQ = require('kew');

// v0.0.28: мост нативный Promise → kew. index.js вешает на промисы радио kew-методы
// (.then/.fail), которых у нативного Promise нет — публичные методы отдают kew-промисы.
function toKew(p) {
  var d = libQ.defer();
  p.then(function (v) { d.resolve(v); }, function (e) { d.reject(e); });
  return d.promise;
}

function Radio(logger, plugin) {
  this.logger = logger || console;
  this.plugin = plugin;
  this.cachePath = '/data/plugins/music_service/zvuk/radio_catalog.json';
  this.seedPath = path.join(__dirname, 'radio_catalog_seed.json');
  this.catalog = null;
  this.catalogFetched = false; // выкачка из сети уже пробовалась
  this.catalogLoading = false; // v0.1.34: статус для индикатора загрузки в списке радио
  this.bridges = {};           // id станции -> { child, port }
  this.nextPort = 9901;
  this.bookBridge = null;      // v0.0.38: мост главы книги
  // v0.0.64: конвейер белой подложки — локальные лого в icons/
  this.iconsDir = path.join(__dirname, 'icons');
  this.logoQueue = [];
  this.logoActive = 0; // v0.0.69: параллельный конвейер — до 4 одновременно
  this.logoDirty = false;
  // v0.0.39: отпечаток версии — мгновенно видно, какая сборка на устройстве
  this.logger.info('ZVUK-RADIO: модуль v' + require('./package.json').version + ' (каталог fm + digital, белая подложка логотипов; параллельная очередь лого)')
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* ---------- GraphQL с защитой от антибот-заглушек ---------- */

Radio.prototype.gql = function (query, tries) {
  var self = this;
  tries = tries || 4;
  function attempt(n) {
    return new Promise(function (resolve, reject) {
      var body = JSON.stringify({ query: query, operationName: null, variables: {} }); // v0.0.59: полный формат — как книжный gql
      var req = https.request({
        hostname: 'zvuk.com', path: '/api/v1/graphql', method: 'POST',
        headers: {
          'X-Auth-Token': self.plugin.token || '',
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/plain, */*',
          'Referer': 'https://zvuk.com/', 'Origin': 'https://zvuk.com',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', // v0.0.59: тот же UA, что у книжных выкачек
          'Content-Length': Buffer.byteLength(body)
        }
      }, function (res) {
        var chunks = [];
        res.on('data', function (c) { chunks.push(c); });
        res.on('end', function () {
          var text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode === 401 || res.statusCode === 403) { reject(new Error('Звук не принял токен (HTTP ' + res.statusCode + ')')); return; } // v0.0.59
          try {
            var j = JSON.parse(text);
            if (j.errors) { reject(new Error(String(JSON.stringify(j.errors)).slice(0, 160))); return; }
            resolve(j.data || {});
          } catch (e) {
            // не-JSON — антибот-заглушка: ждем и повторяем
            reject(new Error('not-json'));
          }
        });
      });
      req.on('error', function (e) { reject(e); });
      req.setTimeout(15000, function () { req.destroy(); reject(new Error('timeout')); });
      req.write(body);
      req.end();
    });
  }
  function loop(n) {
    return attempt(n).catch(function (e) {
      if (n < tries) {
        return sleep(8000).then(function () { return loop(n + 1); });
      }
      throw e;
    });
  }
  return loop(1);
};

/* ---------- Каталог: память -> кеш на диске -> seed -> выкачка ---------- */

Radio.prototype.loadCatalog = function () {
  return toKew(this.loadCatalogNative());
};

Radio.prototype.loadCatalogNative = function () {
  var self = this;

  if (self.catalog && self.catalog.length) { return Promise.resolve(self.catalog); }

  // кеш на диске (с прошлой выкачки)
  try {
    var raw = fs.readFileSync(self.cachePath, 'utf8');
    var data = JSON.parse(raw);
    if (data && data.length) {
      self.catalog = data.map(function (st) { return self._normalizeStation(st); });
      self.logger.info('ZVUK-RADIO: каталог из кеша, станций: ' + data.length);
      self._ensureLogoBg();
      return Promise.resolve(data);
    }
  } catch (e) { /* нет кеша — идем дальше */ }

  // seed-файл из комплекта плагина — радио работает даже если сеть капризничает
  try {
    var seed = JSON.parse(fs.readFileSync(self.seedPath, 'utf8'));
    if (seed && seed.length) {
      self.catalog = seed.map(function (st) { return self._normalizeStation(st); });
      self.logger.info('ZVUK-RADIO: каталог из seed, станций: ' + seed.length);
      self._ensureLogoBg();
    }
  } catch (e) { /* нет seed */ }

  var cached = self.catalog;
  var fetchAll = function () {
    if (self.catalogFetched) { // уже пробовали — не дергаем сеть повторно в этой сессии
      return cached ? Promise.resolve(cached) : Promise.reject(new Error('радио: каталог недоступен'));
    }
    self.catalogFetched = true;
    self.catalogLoading = true;
    return self._fetchCatalog().then(function (all) {
      self.catalogLoading = false;
      if (all && all.length) {
        self.catalog = all;
        try { var tmpP = self.cachePath + '.tmp'; fs.writeFileSync(tmpP, JSON.stringify(all, null, 2)); fs.renameSync(tmpP, self.cachePath); } catch (e) { self.logger.info('ZVUK-RADIO: кэш каталога не записан: ' + e); } // v0.0.59: атомарная запись — обрыв питания не оставит битого каталога
        // v0.0.60: seed-страховка самообновляется — всегда свежая копия каталога
        try { fs.writeFileSync(self.seedPath, JSON.stringify(all, null, 2)); } catch (e) { self.logger.info('ZVUK-RADIO: seed каталога не записан: ' + e); }
        var withImg = all.filter(function (s) { return s && s.logo; }).length; // v0.0.59/60: счётчик по полю logo из новой выкачки
        self.logger.info('ZVUK-RADIO: каталог получен из сети, станций: ' + all.length + ', с логотипами: ' + withImg);
        self._ensureLogoBg();
        return all;
      }
      if (cached) { return cached; }
      throw new Error('радио: каталог пуст');
    }).catch(function (e) {
      self.catalogFetched = false; // v0.0.59: разрешаем повтор при следующем открытии папки
      self.catalogLoading = false;
      self.logger.info('ZVUK-RADIO: выкачка не удалась (' + e.message + ')' + (cached ? ' — работаем на seed/кеше' : ''));
      if (cached) { return cached; }
      throw new Error('радио: каталог недоступен (' + e.message + ')');
    });
  };

  if (cached) {
    // seed/кеш есть: обновляем фон в стороне, сразу отдаём закешированное
    fetchAll().catch (function () { /* best-effort */ });
    self._ensureLogoBg();
    return Promise.resolve(cached);
  }
  return fetchAll();
};

// v0.0.60: нормализация станции — тип по id (FM — малые, цифровые — крупные)
// и логотип из radioLogoColored (поля image у станций не существует).
Radio.prototype._normalizeStation = function (st, forcedType) {
  if (!st) { return st; }
  var id = parseInt(st.id, 10) || 0;
  if (!st.type) { st.type = forcedType || (id >= 100000 ? 'digital' : 'fm'); }
  var logo = (st.radioLogoColored && (st.radioLogoColored.png || st.radioLogoColored.svg)) ||
             (st.radioLogoBlack && st.radioLogoBlack.png) || null;
  if (logo) {
    // v0.0.64: CDN-адрес хранится отдельно, подложка подменяет logo локальным путём
    if (!st.logoCdn) { st.logoCdn = logo; }
    st.logo = st.logoCdn;
    if (!st.image || !st.image.src) { st.image = { src: st.logoCdn }; }
    this._logoLocalPath(st);
  }
  return st;
};

Radio.prototype._fetchCatalog = function () {
  var self = this;
  // v0.0.60: enum BroadcastType вскрыт — значения fm/digital;
  // обе группы выкачиваются одной страницей (first: 300), без пагинации и пауз.
  var FIELDS = 'id name source metaDataUrl radioLogoColored { png } radioLogoBlack { png } radioLogoWhite { svg }';
  function one(type) {
    var q = '{ radioStations(first: 300, broadcastType: ' + type + ') { ' + FIELDS + ' } }';
    return self.gql(q).then(function (data) {
      return (data.radioStations || []).map(function (st) { return self._normalizeStation(st, type); });
    });
  }
  return Promise.all([one('fm'), one('digital')]).then(function (r) {
    var all = r[0].concat(r[1]);
    if (!all.length) { throw new Error('радио: каталог пуст'); }
    return all;
  }).catch(function (e) {
    // страховка: если схема сменилась — откат к старой пагинации, радио не умирает
    self.logger.info('ZVUK-RADIO: выкачка v0.0.60 не удалась (' + e.message + '), откат к старой пагинации');
    return self._fetchCatalogLegacy();
  });
};

// v0.0.26 (старая схема): пагинация по 50, без broadcastType — запасной выход
Radio.prototype._fetchCatalogLegacy = function () {
  var self = this;
  var all = [], after = null;
  function fields(withImage) {
    return withImage ? 'id name source image { src }' : 'id name source';
  }

  function page(withImage) {
    var q = '{ radioStations(first: 50' + (after ? ', after: "' + after + '"' : '') + ') { ' + fields(withImage) + ' } }';
    return self.gql(q).then(function (data) {
      var st = (data.radioStations || []).map(function (s) { return self._normalizeStation(s); });
      if (!st.length) { return; }
      all = all.concat(st);
      after = st[st.length - 1].id;
      if (st.length < 50) { return; }
      return sleep(2000).then(function () { return page(withImage); });
    });
  }

  return page(true)
    .then(function () { return all; })
    .catch(function (e) {
      if (all.length) { return all; }
      self.logger.info('ZVUK-RADIO: запрос с обложками отклонён (' + e.message + '), повтор без них');
      all = []; after = null;
      return page(false).then(function () { return all; });
    });
};

/* ---------- v0.0.64: белая подложка под прозрачные лого ---------- */
// Каждый PNG-логотип скачивается (браузерные заголовки), ffmpeg вписывает его
// в белый квадрат 300x300, файл кладётся в icons/ плагина, станция получает
// локальный путь. Сбой — станция остаётся на CDN, ничего не ломается.

Radio.prototype._logoHash = function (u) {
  var h = 0;
  for (var i = 0; i < u.length; i++) { h = (h * 31 + u.charCodeAt(i)) >>> 0; }
  return h.toString(16);
};

// v0.1.5: версия файла в URL — после пересборки лого браузер не показывает старую картинку
Radio.prototype._localLogoUrl = function (name, filePath) {
  var suffix = '';
  try {
    var st = fs.statSync(filePath);
    suffix = '&v=' + Math.floor(st.mtimeMs) + '-' + st.size;
  } catch (e) { /* best-effort */ }
  return '/albumart?sourceicon=music_service/zvuk/icons/' + name + suffix;
};

Radio.prototype._logoLocalPath = function (st) {
  var self = this;
  if (!st.logoCdn || st.logoCdn.slice(-4) !== '.png') { return null; }
  var name = 'radio_' + String(st.id) + '_' + self._logoHash(st.logoCdn) + '.png';
  var p = path.join(self.iconsDir, name);
  try { fs.accessSync(p); } catch (e) { return null; }
  st.logo = self._localLogoUrl(name, p);
  return p;
};

Radio.prototype._ensureLogoBg = function () {
  var self = this;
  if (!self.catalog || !self.catalog.length) { return; }
  if (!fs.existsSync('/usr/bin/ffmpeg')) {
    self.logger.info('ZVUK-RADIO: ffmpeg не найден (/usr/bin/ffmpeg) — лого остаются с CDN');
    return;
  }
  if (!self.logoQueue) { self.logoQueue = []; }
  // v0.0.67: штамп версии генерации — после обновления плагина дефектные/старые лого
  // пересобираются автоматически, без ручной чистки папки icons
  var stamp = path.join(self.iconsDir, '.bgver');
  var stampVer = '';
  try { stampVer = fs.readFileSync(stamp, 'utf8').trim(); } catch (e) { /* best-effort */ }
  if (stampVer !== '0.0.87') {
    var stale = 0;
    try {
      var files = fs.readdirSync(self.iconsDir);
      for (var k = 0; k < files.length; k++) {
        if (/^radio_\d+_[0-9a-f]+\.png$/.test(files[k])) { // только готовые лого станций (radio_<id>_<hash>); иконки папок и tmp-файлы чужих процессов не трогаем
          try { fs.unlinkSync(path.join(self.iconsDir, files[k])); stale++; } catch (e2) { /* best-effort */ }
        }
      }
    } catch (e) { /* best-effort */ }
    for (var j = 0; j < self.catalog.length; j++) {
      var s0 = self.catalog[j];
      if (s0) { s0.logoBgDone = false; s0.logoBgKey = null; if (s0.logoCdn) { s0.logo = s0.logoCdn; } }
    }
    try { fs.writeFileSync(stamp, '0.0.87'); } catch (e) { /* best-effort */ }
    if (stale) { self.logger.info('ZVUK-RADIO: устаревших лого удалено: ' + stale + ' — пересборка с подложкой 0.0.87'); }
  }
  var added = 0;
  var cat = self.catalog;
  for (var i = 0; i < cat.length; i++) {
    var st = cat[i];
    if (!st || !st.logoCdn) { continue; }
    if (self._logoLocalPath(st)) { st.logoBgKey = st.id + '_' + self._logoHash(st.logoCdn); st.logoBgDone = true; continue; }
    var key = st.id + '_' + self._logoHash(st.logoCdn);
    if (st.logoBgDone && st.logoBgKey === key) {
      // успешно делали, но файл пропал (переустановка) — повторяем один раз
      self.logoQueue.push(st); st.logoBgDone = false; added++;
      continue;
    }
    if (st.logoBgKey === key) { continue; } // уже в очереди
    st.logoBgKey = key;
    self.logoQueue.push(st);
    added++;
  }
  if (added) {
    self.logger.info('ZVUK-RADIO: готовим белую подложку, логотипов в очереди: ' + self.logoQueue.length);
    self._logoPump();
  }
};

Radio.prototype._logoPump = function () {
  var self = this;
  var CONCURRENCY = 4; // v0.0.69: до 4 подложек выкачиваются одновременно
  while ((self.logoActive || 0) < CONCURRENCY) {
    var st = self.logoQueue.shift();
    if (!st) { break; }
    (function (item) {
      self.logoActive = (self.logoActive || 0) + 1;
      self._logoProcess(item).then(function () {
        item.logoBgDone = true;
        self.logoDirty = true;
      }).catch(function (e) {
        item.logoBgDone = true; // повтор попытки — в следующей сессии/после перезапуска
        self.logger.info('ZVUK-RADIO: подложка не удалась для «' + (item.name || item.id) + '»: ' + (e && e.message ? e.message : e));
      }).then(function () {
        self.logoActive = Math.max(0, (self.logoActive || 0) - 1);
        if (!self.logoQueue.length && !self.logoActive && self.logoDirty) {
          self.logoDirty = false;
          self._logoSaveCache();
        }
        setTimeout(function () { self._logoPump(); }, 150);
      });
    })(st);
  }
};

Radio.prototype._logoDownload = function (url) {
  function go(u, n) {
    return new Promise(function (resolve, reject) {
      var mod = u.indexOf('https://') === 0 ? https : http;
      var req = mod.get(u, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
          'Referer': 'https://zvuk.com/', 'Origin': 'https://zvuk.com'
        }
      }, function (res) {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (n < 5) { resolve(go(res.headers.location, n + 1)); return; }
          reject(new Error('слишком много перенаправлений'));
          return;
        }
        if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
        var chunks = [];
        res.on('data', function (c) { chunks.push(c); });
        res.on('end', function () {
          var buf = Buffer.concat(chunks);
          if (buf.length < 100 || buf[0] !== 0x89 || buf[1] !== 0x50) {
            reject(new Error('не PNG: ' + buf.length + ' байт'));
            return;
          }
          resolve(buf);
        });
      });
      req.on('error', function (e) { reject(new Error('сеть: ' + e.message)); });
      req.setTimeout(20000, function () { req.destroy(); reject(new Error('таймаут скачивания')); });
    });
  }
  return go(url, 0);
};

Radio.prototype._logoProcess = function (st) {
  var self = this;
  var name = 'radio_' + String(st.id) + '_' + self._logoHash(st.logoCdn) + '.png';
  var out = path.join(self.iconsDir, name);
  // v0.1.30: уникальные tmp-имена на каждую попытку. Раньше одинаковые .in/.out
  // мог использовать второй экземпляр плагина (обновление) или повторная задача —
  // отсюда были ENOENT и «No such file or directory» на части лого.
  var token = process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  var tmpIn = out + '.in.' + token + '.png';   // v0.0.67: вход тоже с .png — формат определяется сам
  var tmpOut = out + '.out.' + token + '.png'; // v0.0.65/67: tmp-имя с .png (ffmpeg не знает формат по .out.tmp)
  return self._logoDownload(st.logoCdn).then(function (buf) {
    fs.writeFileSync(tmpIn, buf);
    return new Promise(function (resolve, reject) {
      // v0.0.67: главный вход — БЕЛЫЙ ХОЛСТ 300x300, логотип кладётся ПОВЕРХ него.
      // (в 0.0.66 входы были перепутаны: холст ложился маленьким квадратом поверх лого,
      // а прозрачные пиксели самого лого так и оставались прозрачными)
      var ff = spawn('/usr/bin/ffmpeg', [
        '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=white:s=300x300',
        '-i', tmpIn,
        '-filter_complex', '[1:v]scale=280:280:force_original_aspect_ratio=decrease[lg];[0:v][lg]overlay=(W-w)/2:(H-h)/2',
        '-frames:v', '1',
        '-f', 'image2',
        tmpOut
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      var errTail = '';
      ff.stderr.on('data', function (c) { errTail = (errTail + c.toString()).slice(-300); });
      ff.on('error', function (e) {
        try { fs.unlinkSync(tmpIn); } catch (e2) { /* best-effort */ }
        try { fs.unlinkSync(tmpOut); } catch (e2) { /* best-effort */ }
        reject(new Error('ffmpeg не запустился: ' + e.message));
      });
      ff.on('close', function (code) {
        try { fs.unlinkSync(tmpIn); } catch (e2) { /* best-effort */ }
        if (code !== 0) {
          try { fs.unlinkSync(tmpOut); } catch (e2) { /* best-effort */ }
          reject(new Error('ffmpeg код ' + code + (errTail ? ': ' + errTail.trim() : '')));
          return;
        }
        try {
          fs.renameSync(tmpOut, out);
          st.logo = self._localLogoUrl(name, out);
          resolve();
        } catch (e) { reject(e); }
      });
    });
  });
};

Radio.prototype._logoSaveCache = function () {
  var self = this;
  try {
    if (!self.catalog || !self.catalog.length) { return; }
    var tmp = self.cachePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(self.catalog, null, 2));
    fs.renameSync(tmp, self.cachePath);
    var withLocal = self.catalog.filter(function (s) { return s && s.logo && s.logo.indexOf('/albumart?') === 0; }).length;
    self.logger.info('ZVUK-RADIO: белая подложка готова, локальных лого: ' + withLocal + ', кеш перезаписан');
  } catch (e) {
    self.logger.info('ZVUK-RADIO: кеш с подложкой не записан: ' + (e && e.message ? e.message : e));
  }
};

// v0.0.60: выборка группы станций ('fm' | 'digital') для папок раздела
Radio.prototype.getGroup = function (group) {
  return toKew(this.getGroupNative(group));
};

Radio.prototype.getGroupNative = function (group) {
  var self = this;
  return self.loadCatalogNative().then(function (cat) {
    return cat.filter(function (st) {
      var t = st.type || ((parseInt(st.id, 10) || 0) >= 100000 ? 'digital' : 'fm');
      return t === group;
    });
  });
};

// v0.1.34: состояние для подсказки «идёт загрузка» в списке радио.
Radio.prototype.loadStatus = function () {
  var self = this;
  var cat = self.catalog || [];
  var total = 0;
  var done = 0;
  cat.forEach(function (st) {
    if (!st || !st.logoCdn) { return; }
    total++;
    if (st.logo && String(st.logo).indexOf('/albumart?sourceicon=music_service/zvuk/icons/radio_') === 0) {
      done++;
    }
  });
  var logoBusy = ((self.logoQueue ? self.logoQueue.length : 0) + (self.logoActive || 0)) > 0;
  var tokenAvailable = !!(self.plugin && self.plugin.token);
  return {
    catalogBusy: !!self.catalogLoading && tokenAvailable,
    logoBusy: logoBusy,
    logoDone: done,
    logoTotal: total,
    logoPercent: total ? Math.round(done * 100 / total) : 0
  };
};

Radio.prototype.getStation = function (id) {
  return toKew(this.getStationNative(id));
};

Radio.prototype.getStationNative = function (id) {
  var self = this;
  return self.loadCatalog().then(function (cat) {
    for (var i = 0; i < cat.length; i++) {
      if (String(cat[i].id) === String(id)) { return cat[i]; }
    }
    throw new Error('радио: станция ' + id + ' не найдена');
  });
};

/* ---------- ffmpeg-мост для HLS (v0.0.31: Node-HTTP-сервер) ---------- */
// ffmpeg декодирует HLS и льёт mp3 в stdout; Node сам раздаёт его MPD по HTTP
// с корректными заголовками. Промис резолвится только после первых реальных
// аудиобайт, а не «вслепую» по таймеру — MPD больше не подключается к мёртвому
// порту (это и была причина тостов «Failed to decode»). Хвост stderr попадает
// в тост при неудаче: сразу видно, HLS это, мёртвый поток или нет кодека.

Radio.prototype.startBridge = function (srcUrl) {
  var self = this;
  var port = self.nextPort;
  self.nextPort = self.nextPort >= 9950 ? 9901 : self.nextPort + 1;

  var attempt = function (codec) {
    return new Promise(function (resolve, reject) {
      var bin = '/usr/bin/ffmpeg';
      var args = [
        '-hide_banner', '-loglevel', 'error',
        '-i', srcUrl,
        '-codec:a', codec.name, '-b:a', codec.br,
        '-f', codec.fmt,
        'pipe:1'
      ];
      var done = false;
      var clients = [];
      var pending = [];
      var pendingBytes = 0;
      var stderrTail = '';
      var server = null;
      var child = null;
      var guard = setTimeout(function () {
        if (done) { return; }
        done = true;
        try { server.close(); } catch (e) { /* best-effort */ }
        try { child.kill('SIGKILL'); } catch (e) { /* best-effort */ }
        reject(new Error('радио: ffmpeg не отдал звук за 10 с' + (stderrTail ? ': ' + stderrTail : '')));
      }, 10000);

      var finish = function () {
        if (done) { return; }
        done = true;
        clearTimeout(guard);
        self.logger.info('ZVUK-RADIO: мост (' + codec.label + ') на порту ' + port + ' для ' + srcUrl);
        resolve({ child: child, server: server, port: port, mime: codec.mime });
      };

      var fail = function (err) {
        if (done) { return; }
        done = true;
        clearTimeout(guard);
        try { server.close(); } catch (e) { /* best-effort */ }
        try { child.kill('SIGKILL'); } catch (e) { /* best-effort */ }
        reject(err);
      };

      try {
        server = http.createServer(function (req, res) {
          res.writeHead(200, { 'Content-Type': codec.mime, 'Cache-Control': 'no-cache', 'Connection': 'close' });
          for (var i = 0; i < pending.length; i++) { res.write(pending[i]); }
          pending = []; pendingBytes = 0;
          clients.push(res);
          res.on('close', function () {
            var idx = clients.indexOf(res);
            if (idx !== -1) { clients.splice(idx, 1); }
          });
        });
        server.on('error', function (e) { fail(new Error('радио: порт ' + port + ': ' + e.message)); });
        server.listen(port, '127.0.0.1');
      } catch (e) { fail(e); return; }

      try {
        child = spawn(bin, args, { detached: false });
      } catch (e) {
        try { child = spawn('ffmpeg', args, { detached: false }); } catch (e2) { fail(e2); return; }
      }

      child.stdout.on('data', function (chunk) {
        if (clients.length) {
          for (var i = 0; i < clients.length; i++) { try { clients[i].write(chunk); } catch (e) { /* best-effort */ } }
        } else if (pendingBytes < 4 * 1024 * 1024) {
          pending.push(chunk);
          pendingBytes += chunk.length;
        }
        finish();
      });
      child.stderr.on('data', function (c) {
        stderrTail = (stderrTail + c.toString()).slice(-800);
      });
      child.on('error', function (e) { fail(new Error('радио: ffmpeg: ' + e.message)); });
      child.on('exit', function (code) {
        clients.forEach(function (res) { try { res.end(); } catch (e) { /* best-effort */ } });
        try { if (server) { server.close(); } } catch (e) { /* best-effort */ }
        if (!done) { fail(new Error('радио: ffmpeg завершился (код ' + code + ')' + (stderrTail ? ': ' + stderrTail : ''))); }
        else { self.logger.info('ZVUK-RADIO: мост на порту ' + port + ' завершился'); }
      });
    });
  };

  var mp3 = { name: 'libmp3lame', br: '192k', fmt: 'mp3', mime: 'audio/mpeg', label: 'mp3' };
  var aac = { name: 'aac', br: '192k', fmt: 'adts', mime: 'audio/aac', label: 'aac' };
  return attempt(mp3).catch(function (e) {
    if (String(e.message || '').indexOf('libmp3lame') !== -1) {
      self.logger.warn('ZVUK-RADIO: нет libmp3lame, пробуем AAC: ' + e.message);
      return attempt(aac);
    }
    throw e;
  });
};


/* ---------- v0.0.35: мост-пропускник для глав книг ---------- */
// ffmpeg копирует поток как есть (-c copy) и вырезает метаданные (-map_metadata -1):
// битые ID3-теги (CP1251) физически не доходят до MPD, а качество звука не меняется.
// Если копия в mp3-контейнер не подходит (источник aac/m4a) — копия в adts,
// и последним рубежом перекодирование в mp3 (как у радио).

Radio.prototype.startCleanBridge = function (srcUrl) {
  var self = this;
  self.stopBookBridge(); // v0.0.36: прежний мост главы гасим перед новым
  var port = self.nextPort;
  self.nextPort = self.nextPort >= 9950 ? 9901 : self.nextPort + 1;

  var attempt = function (codec) {
    return new Promise(function (resolve, reject) {
      var bin = '/usr/bin/ffmpeg';
      var args = [
        '-hide_banner', '-loglevel', 'error',
        '-i', srcUrl,
        '-map_metadata', '-1',
        '-codec:a', codec.name,
        codec.br ? '-b:a' : null, codec.br || null,
        '-f', codec.fmt,
        'pipe:1'
      ].filter(function (x) { return x !== null; });
      var done = false;
      var clients = [];
      var pending = [];
      var pendingBytes = 0;
      var stderrTail = '';
      var server = null;
      var child = null;
      var idleTimer = null;
      var armIdle = function () {
        if (idleTimer) { clearTimeout(idleTimer); }
        idleTimer = setTimeout(function () {
          if (clients.length) { return; }
          self.logger.info('ZVUK-BOOK: мост простаивает 90 с — гашу');
          try { server.close(); } catch (e) { /* best-effort */ }
          try { child.kill('SIGKILL'); } catch (e) { /* best-effort */ }
          if (self.bookBridge && self.bookBridge.child === child) { self.bookBridge = null; }
        }, 90000);
      };
      var guard = setTimeout(function () {
        if (done) { return; }
        done = true;
        try { server.close(); } catch (e) { /* best-effort */ }
        try { child.kill('SIGKILL'); } catch (e) { /* best-effort */ }
        reject(new Error('книга: ffmpeg не отдал звук за 15 с' + (stderrTail ? ': ' + stderrTail : '')));
      }, 15000);

      var finish = function () {
        if (done) { return; }
        done = true;
        clearTimeout(guard);
        armIdle();
        self.logger.info('ZVUK-BOOK: мост (' + codec.label + ') на порту ' + port);
        self.bookBridge = { child: child, server: server, port: port, mime: codec.mime }; // v0.0.36: под надзором
        // v0.0.39: резолвим строкой-ссылкой, а не объектом —
        // ветка глав в index.js ждёт именно строку (burl.split, _streamToTrack)
        resolve('http://127.0.0.1:' + port + '/zvuk-book');
      };

      var fail = function (err) {
        if (done) { return; }
        done = true;
        clearTimeout(guard);
        try { server.close(); } catch (e) { /* best-effort */ }
        try { child.kill('SIGKILL'); } catch (e) { /* best-effort */ }
        reject(err);
      };

      try {
        server = http.createServer(function (req, res) {
          res.writeHead(200, { 'Content-Type': codec.mime, 'Cache-Control': 'no-cache', 'Connection': 'close' });
          for (var i = 0; i < pending.length; i++) { res.write(pending[i]); }
          pending = []; pendingBytes = 0;
          clients.push(res);
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } // v0.0.36: слушатель есть — простоя нет
          res.on('close', function () {
            var idx = clients.indexOf(res);
            if (idx !== -1) { clients.splice(idx, 1); }
            armIdle(); // v0.0.36: слушатель ушёл — ждём нового или гасим
          });
        });
        server.on('error', function (e) { fail(new Error('книга: порт ' + port + ': ' + e.message)); });
        server.listen(port, '127.0.0.1');
      } catch (e) { fail(e); return; }

      try {
        child = spawn(bin, args, { detached: false });
      } catch (e) {
        try { child = spawn('ffmpeg', args, { detached: false }); } catch (e2) { fail(e2); return; }
      }

      child.stdout.on('data', function (chunk) {
        if (clients.length) {
          for (var i = 0; i < clients.length; i++) { try { clients[i].write(chunk); } catch (e) { /* best-effort */ } }
        } else if (pendingBytes < 16 * 1024 * 1024) {
          pending.push(chunk);
          pendingBytes += chunk.length;
        }
        finish();
      });
      child.stderr.on('data', function (c) {
        stderrTail = (stderrTail + c.toString()).slice(-800);
      });
      child.on('error', function (e) { fail(new Error('книга: ffmpeg: ' + e.message)); });
      child.on('exit', function (code) {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        if (self.bookBridge && self.bookBridge.child === child) { self.bookBridge = null; }
        clients.forEach(function (res) { try { res.end(); } catch (e) { /* best-effort */ } });
        try { if (server) { server.close(); } } catch (e) { /* best-effort */ }
        if (!done) { fail(new Error('книга: ffmpeg завершился (код ' + code + ')' + (stderrTail ? ': ' + stderrTail : ''))); }
        else { self.logger.info('ZVUK-BOOK: мост на порту ' + port + ' завершился'); }
      });
    });
  };

  var copyMp3 = { name: 'copy', br: null, fmt: 'mp3', mime: 'audio/mpeg', label: 'копия mp3' };
  var copyAac = { name: 'copy', br: null, fmt: 'adts', mime: 'audio/aac', label: 'копия aac' };
  var reMp3 = { name: 'libmp3lame', br: '192k', fmt: 'mp3', mime: 'audio/mpeg', label: 'mp3 192k' };
  // v0.0.38: нативный Promise → kew: index.js вешает .fail, которого
  // у нативного промиса нет — без обёртки ветка глав падала с TypeError
  var ffmpegChain = function () {
    return toKew(attempt(copyMp3).catch(function (e1) {
      self.logger.warn('ZVUK-BOOK: копия в mp3 не пошла: ' + e1.message + ' — пробую копию aac');
      return attempt(copyAac).catch(function (e2) {
        self.logger.warn('ZVUK-BOOK: копия aac не пошла: ' + e2.message + ' — перекодирую в mp3');
        return attempt(reMp3);
      });
    }));
  };
  // v0.0.56: сначала прозрачный прокси с Range (перемотка работает нативно);
  // если прокси не применился (нет Range, не mp3, нет ответа) — прежняя ffmpeg-цепочка
  if (self.startBookProxy) {
    return toKew(self.startBookProxy(srcUrl).then(function (r) {
      if (r) { return r; }
      self.logger.info('ZVUK-BOOK: прокси не применён (нет Range/размера) — мост ffmpeg');
      return ffmpegChain();
    }, function (e) {
      self.logger.warn('ZVUK-BOOK: прокси не удался: ' + e.message + ' — мост ffmpeg');
      return ffmpegChain();
    }));
  }
  return ffmpegChain();
};

Radio.prototype.stopAllBridges = function () {
  var self = this;
  var ids = Object.keys(self.bridges);
  ids.forEach(function (k) {
    var b = self.bridges[k];
    try { if (b.server) { b.server.close(); } } catch (e) { /* best-effort */ }
    try { b.child.kill('SIGKILL'); } catch (e) { /* best-effort */ }
    delete self.bridges[k];
  });
  return ids.length;
};

// v0.0.56: прозрачный прокси главы с поддержкой Range.
// MPD при перемотке разрывает соединение и открывает новое с 'Range: bytes=X-';
// труба ffmpeg отвечала 200 без Content-Range — MPD ждал байты с запрошенного
// смещения, которые никогда не придут, и воспроизведение зависало.
// Прокси отдаёт 206/Content-Range байт-в-байт; ID3v2 вырезается из начала
// и ID3v1 из конца (цель моста сохранена: битые CP1251-теги не доходят до MPD).
// Если CDN не поддерживает Range — resolve(null), startCleanBridge откатывается на ffmpeg.
Radio.prototype.startBookProxy = function (srcUrl) {
  var self = this;
  return new Promise(function (resolve, reject) {
    var port = self.nextPort; // v0.0.56: свой порт — как у моста
    self.nextPort = self.nextPort >= 9950 ? 9901 : self.nextPort + 1;
    var up = (srcUrl.indexOf('https://') === 0) ? https : http;
    var guard = setTimeout(function () {
      resolve(null); // нет ответа — не рискую, откат на ffmpeg
    }, 10000);
    var settle = function (v) { clearTimeout(guard); resolve(v); };

    // --- проба: Range, общий размер, первые байты (ID3v2) ---
    var req1 = up.get(srcUrl, { headers: { Range: 'bytes=0-2047' } }, function (r) {
      if (r.statusCode !== 206 || !r.headers['content-range']) {
        r.resume(); settle(null); return;
      }
      var crm = /bytes\s+0-\d+\/(\d+)/.exec(r.headers['content-range']);
      if (!crm) { r.resume(); settle(null); return; }
      var total = parseInt(crm[1], 10);
      if (!total) { r.resume(); settle(null); return; }
      var head = [];
      r.on('data', function (c) { head.push(c); });
      r.on('end', function () {
        var hb = Buffer.concat(head);
        var id3v2Len = 0;
        if (hb.length >= 10 && hb.toString('ascii', 0, 3) === 'ID3') {
          id3v2Len = 10 + (((hb[6] & 0x7f) << 21) | ((hb[7] & 0x7f) << 14) |
                           ((hb[8] & 0x7f) << 7) | (hb[9] & 0x7f));
        }
        // --- проба: хвост (ID3v1) ---
        var tailStart = Math.max(0, total - 128);
        var req2 = up.get(srcUrl, { headers: { Range: 'bytes=' + tailStart + '-' } }, function (r2) {
          if (r2.statusCode !== 206) { r2.resume(); settle(null); return; }
          var tail = [];
          r2.on('data', function (c) { tail.push(c); });
          r2.on('end', function () {
            var tb = Buffer.concat(tail);
            var id3v1Len = (tb.length === (total - tailStart) && total >= 128 &&
                            tb.toString('ascii', 0, 3) === 'TAG') ? 128 : 0;
            if (id3v2Len >= total) { id3v2Len = 0; } // защита от абсурда
            var effTotal = total - id3v2Len - id3v1Len;
            if (effTotal <= 0) { settle(null); return; }
            buildServer(total, id3v2Len, id3v1Len, effTotal,
                        r.headers['content-type'] || 'audio/mpeg');
          });
          r2.on('error', function () { settle(null); });
        });
        req2.on('error', function () { settle(null); });
      });
      r.on('error', function () { settle(null); });
    });
    req1.on('error', function () { settle(null); });

    // --- собственно прокси-сервер ---
    var buildServer = function (total, off, tailLen, effTotal, mime) {
      var currentUp = null;
      var clients = 0;
      var idleTimer = null;
      var closed = false;
      var armIdle = function () {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        if (clients) { return; }
        idleTimer = setTimeout(function () {
          if (clients) { return; }
          self.logger.info('ZVUK-BOOK: прокси простаивает 90 с — гашу');
          self.stopBookBridge();
        }, 90000);
      };
      var server = http.createServer(function (req, res) {
        if (closed) { try { res.end(); } catch (e) { /* best-effort */ } return; }
        var rng = req.headers['range'];
        var m = rng ? /bytes=(\d+)-(\d*)/.exec(rng) : null;
        var start = m ? parseInt(m[1], 10) : 0;
        var end = (m && m[2]) ? parseInt(m[2], 10) : effTotal - 1;
        if (isNaN(start) || start < 0 || start > end || end >= effTotal) {
          var hs = { 'Content-Range': 'bytes */' + effTotal, 'Accept-Ranges': 'bytes' };
          res.writeHead(416, hs); res.end(); armIdle(); return;
        }
        clients++; if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        var rawStart = off + start;
        var rawEnd = off + end;
        var opts = { headers: { Range: 'bytes=' + rawStart + '-' + rawEnd } };
        // v0.1.7: освобождаем клиента ровно один раз, иначе счётчик уходил
        // в минус и таймер простоя 90 с больше не взводился.
        var clientDone = false;
        var releaseClient = function () {
          if (clientDone) { return; }
          clientDone = true;
          clients = Math.max(0, clients - 1);
          armIdle();
        };
        var creq = up.get(srcUrl, opts, function (cr) {
          if (cr.statusCode !== 206 && cr.statusCode !== 200) {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            res.end('upstream ' + cr.statusCode); releaseClient(); return;
          }
          var hdrs = {
            'Content-Type': mime,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-cache'
          };
          if (m) {
            hdrs['Content-Range'] = 'bytes ' + start + '-' + end + '/' + effTotal;
            hdrs['Content-Length'] = end - start + 1;
            res.writeHead(206, hdrs);
          } else {
            hdrs['Content-Length'] = effTotal;
            res.writeHead(200, hdrs);
          }
          cr.on('data', function (c) { try { res.write(c); } catch (e) { /* best-effort */ } });
          cr.on('end', function () { try { res.end(); } catch (e) { /* best-effort */ } releaseClient(); });
          cr.on('error', function () { try { res.end(); } catch (e) { /* best-effort */ } releaseClient(); });
          currentUp = creq;
        });
        creq.on('error', function () {
          try { res.end(); } catch (e) { /* best-effort */ } releaseClient();
        });
        res.on('close', function () { releaseClient(); });
      });
      server.on('error', function (e) {
        if (!closed) { self.logger.warn('ZVUK-BOOK: прокси: порт: ' + e.message); }
      });
      self.bookBridge = {
        server: server, port: port, mime: mime,
        abort: function () { try { if (currentUp) { currentUp.abort(); } } catch (e) { /* best-effort */ } }
      }; // v0.0.56: под общим надзором stopBookBridge
      server.listen(port, '127.0.0.1', function () {
        closed = false;
        armIdle();
        self.logger.info('ZVUK-BOOK: прокси (mp3, id3v2=' + off + ', id3v1=' + tailLen +
                         ', всего=' + effTotal + ') на порту ' + port);
        resolve('http://127.0.0.1:' + port + '/zvuk-book');
      });
    };
  });
};

// v0.0.36: мост книги живёт отдельно от радио-мостов — убирается точечно
Radio.prototype.stopBookBridge = function () {
  var self = this;
  var b = self.bookBridge;
  if (!b) { return; }
  self.bookBridge = null;
  try { if (b.server) { b.server.close(); } } catch (e) { /* best-effort */ }
  try { if (b.child) { b.child.kill('SIGKILL'); } } catch (e) { /* best-effort */ }
  try { if (b.abort) { b.abort(); } } catch (e) { /* best-effort */ } // v0.0.56: прокси — рвём upstream
  self.logger.info('ZVUK-BOOK: прежний мост остановлен');
};

/* ---------- Ссылка на воспроизведение ---------- */

Radio.prototype.resolveStream = function (station) {
  return toKew(this.resolveStreamNative(station));
};

Radio.prototype.resolveStreamNative = function (station) {
  var self = this;
  var src = (station.source || [])[0];
  if (!src) { return Promise.reject(new Error('радио: у станции нет потока')); }
  if (src.indexOf('.m3u8') === -1) {
    // прямой поток (ICY) — MPD играет нативно
    return Promise.resolve(src);
  }
  // HLS — поднимаем мост
  self.stopAllBridges();
  self.stopBookBridge(); // v0.0.36: уходим в радио — мост книги не нужен
  return self.startBridge(src).then(function (b) {
    self.bridges[String(station.id)] = b;
    return 'http://127.0.0.1:' + b.port + '/zvuk-radio';
  });
};

module.exports = Radio;
