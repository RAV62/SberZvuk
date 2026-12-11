'use strict';

// v0.0.26: ветка «Радио» — каталог станций Звука
// v0.0.59: запрос выровнен с книжным gql (формат+UA), 401/403, атомарный кеш, повтор выкачки, счётчик логотипов и воспроизведение их потоков.
// v0.0.61: белая подложка под логотипы (ffmpeg pad на белый 300x300) + кнопка Список/Решётка в корне радио.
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
  this.logoDir = path.join(__dirname, 'icons', 'radio'); // v0.0.61: локальные лого на белой подложке
  this._logoStarted = false;
  this.catalog = null;
  this.catalogFetched = false; // выкачка из сети уже пробовалась
  this.bridges = {};           // id станции -> { child, port }
  this.nextPort = 9901;
  this.bookBridge = null;      // v0.0.38: мост главы книги
  this.logoDir = path.join(__dirname, 'icons'); // v0.0.62: сюда ложатся лого с белой подложкой
  this.logoBgDone = false;     // конвейер подложки за сессию запускается один раз
  // v0.0.39: отпечаток версии — мгновенно видно, какая сборка на устройстве
  this.logger.info('ZVUK-RADIO: модуль v0.0.62 (каталог fm + digital, белая подложка логотипов)')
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
      self._applyLocalLogos(self.catalog); // v0.0.61: подменяем лого на локальные, если файлы уже скачаны
      self.logger.info('ZVUK-RADIO: каталог из кеша, станций: ' + data.length);
      self._ensureLogoBg(); // v0.0.62: конвейер подложки — при любой загрузке каталога
      return Promise.resolve(data);
    }
  } catch (e) { /* нет кеша — идем дальше */ }

  // seed-файл из комплекта плагина — радио работает даже если сеть капризничает
  try {
    var seed = JSON.parse(fs.readFileSync(self.seedPath, 'utf8'));
    if (seed && seed.length) {
      self.catalog = seed.map(function (st) { return self._normalizeStation(st); });
      self._applyLocalLogos(self.catalog); // v0.0.61
      self.logger.info('ZVUK-RADIO: каталог из seed, станций: ' + seed.length);
    }
  } catch (e) { /* нет seed */ }

  var cached = self.catalog;
  var fetchAll = function () {
    if (self.catalogFetched) { // уже пробовали — не дергаем сеть повторно в этой сессии
      return cached ? Promise.resolve(cached) : Promise.reject(new Error('радио: каталог недоступен'));
    }
    self.catalogFetched = true;
    return self._fetchCatalog().then(function (all) {
      if (all && all.length) {
        self.catalog = all;
        self._applyLocalLogos(all);    // v0.0.61: локальные файлы, скачанные ранее
        self._downloadLogos(all);      // v0.0.61: докачка недостающих лого на белой подложке (фон)
        try { var tmpP = self.cachePath + '.tmp'; fs.writeFileSync(tmpP, JSON.stringify(all, null, 2)); fs.renameSync(tmpP, self.cachePath); } catch (e) {} // v0.0.59: атомарная запись — обрыв питания не оставит битого каталога
        // v0.0.60: seed-страховка самообновляется — всегда свежая копия каталога
        try { fs.writeFileSync(self.seedPath, JSON.stringify(all, null, 2)); } catch (e) {}
        self._ensureLogoBg(); // v0.0.62
        var withImg = all.filter(function (s) { return s && s.logo; }).length; // v0.0.59/60: счётчик по полю logo из новой выкачки
        self.logger.info('ZVUK-RADIO: каталог получен из сети, станций: ' + all.length + ', с логотипами: ' + withImg);
        return all;
      }
      if (cached) { return cached; }
      throw new Error('радио: каталог пуст');
    }).catch(function (e) {
      self.catalogFetched = false; // v0.0.59: разрешаем повтор при следующем открытии папки
      self.logger.info('ZVUK-RADIO: выкачка не удалась (' + e.message + ')' + (cached ? ' — работаем на seed/кеше' : ''));
      if (cached) { return cached; }
      throw new Error('радио: каталог недоступен (' + e.message + ')');
    });
  };

  if (cached) {
    // seed/кеш есть: обновляем фон в стороне, сразу отдаём закешированное
    fetchAll().catch(function () {});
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
    st.logo = logo;
    if (!st.image || !st.image.src) { st.image = { src: logo }; }
  }
  return st;
};

/* ---------- v0.0.62: белая подложка логотипов ---------- */
// Лого станций — прозрачные PNG с CDN Звука: на тёмной решётке их плохо видно.
// Конвейер скачивает их в фоне и вписывает в белый квадрат 300x300 через ffmpeg
// (тот же ffmpeg, что поднимает HLS-мост — он на устройстве точно есть).
// Результат: icons/radio_<id>.png, станция получает локальный адрес через
// /albumart?sourceicon=... SVG ffmpeg не понимает — такие лого остаются с CDN.
// При любом сбое станция остаётся на CDN-адресе — ничего не ломается.

Radio.prototype._ensureLogoBg = function () {
  var self = this;
  if (self.logoBgDone || !self.catalog) { return; }
  var queue = self.catalog.filter(function (st) {
    return st && st.id !== undefined && st.logo && /^https?:/.test(st.logo) && st.logo.indexOf('.svg') === -1;
  });
  if (!queue.length) { return; }
  self.logoBgDone = true;
  try { fs.mkdirSync(self.logoDir, { recursive: true }); } catch (e) {}

  // проверка ffmpeg: если его нет — честно пишем в лог и оставляем CDN
  try {
    var probe = spawn('ffmpeg', ['-version']);
    probe.on('error', function () {
      self.logger.info('ZVUK-RADIO: ffmpeg не найден — логотипы остаются с CDN');
      queue.length = 0;
    });
  } catch (e) { queue.length = 0; }

  var done = 0, failed = 0;
  self.logger.info('ZVUK-RADIO: готовим белую подложку, логотипов в очереди: ' + queue.length);

  function useLocal(st) {
    st.logo = '/albumart?sourceicon=music_service/zvuk/icons/radio_' + st.id + '.png';
    if (st.image && st.image.src) { st.image.src = st.logo; }
  }

  function finish() {
    self.logger.info('ZVUK-RADIO: белая подложка готова, файлов: ' + done + ', не удалось: ' + failed);
    if (done > 0) { self._rewriteCatalog(); }
  }

  function next(i) {
    if (i >= queue.length) { return finish(); }
    var st = queue[i];
    var target = path.join(self.logoDir, 'radio_' + st.id + '.png');
    if (fs.existsSync(target)) { // уже готово с прошлой сессии — просто подменяем адрес
      useLocal(st);
      done++;
      return setTimeout(function () { next(i + 1); }, 0);
    }
    self._download(st.logo).then(function (buf) {
      var tmpIn = target + '.in', tmpOut = target + '.out';
      try {
        fs.writeFileSync(tmpIn, buf);
      } catch (e) {
        failed++;
        return setTimeout(function () { next(i + 1); }, 300);
      }
      var ff;
      try {
        ff = spawn('ffmpeg', ['-y', '-i', tmpIn,
          '-vf', 'scale=min(300\\,iw):min(300\\,ih):force_original_aspect_ratio=decrease,pad=300:300:(ow-iw)/2:(oh-ih)/2:white',
          tmpOut]);
      } catch (e) {
        try { fs.unlinkSync(tmpIn); } catch (e2) {}
        failed++;
        return setTimeout(function () { next(i + 1); }, 300);
      }
      var errTxt = '';
      ff.stderr.on('data', function (c) { if (errTxt.length < 400) { errTxt += String(c); } });
      var settled = false;
      function step(code) {
        if (settled) { return; }
        settled = true;
        try { fs.unlinkSync(tmpIn); } catch (e) {}
        if (code === 0 && fs.existsSync(tmpOut)) {
          try {
            fs.renameSync(tmpOut, target);
            useLocal(st);
            done++;
          } catch (e) {
            try { fs.unlinkSync(tmpOut); } catch (e2) {}
            failed++;
          }
        } else {
          try { fs.unlinkSync(tmpOut); } catch (e) {}
          failed++;
          self.logger.info('ZVUK-RADIO: подложка не удалась для ' + (st.name || st.id) + ': ' + String(errTxt).trim().split('\n').pop());
        }
        setTimeout(function () { next(i + 1); }, 300); // по одному — не душим сеть
      }
      ff.on('close', step);
      ff.on('error', function () { step(1); });
    }).catch(function () {
      failed++;
      setTimeout(function () { next(i + 1); }, 300);
    });
  }
  setTimeout(function () { next(0); }, 5000); // даём плееру спокойно стартовать
};

// атомарная перезапись кеша — уже с локальными путями: на следующих запусках сеть для лого не нужна
Radio.prototype._rewriteCatalog = function () {
  var self = this;
  try {
    if (!self.catalog || !self.catalog.length) { return; }
    var tmpP = self.cachePath + '.tmp';
    fs.writeFileSync(tmpP, JSON.stringify(self.catalog, null, 2));
    fs.renameSync(tmpP, self.cachePath);
    self.logger.info('ZVUK-RADIO: кеш перезаписан с локальными логотипами');
  } catch (e) {}
};

// скачивание с браузерными заголовками (CDN Звука капризный, как и его GraphQL) и переходами по редиректам
Radio.prototype._download = function (url, depth) {
  var self = this;
  depth = depth || 0;
  return new Promise(function (resolve, reject) {
    var mod = url.indexOf('https:') === 0 ? https : http;
    var req = mod.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://zvuk.com/',
        'Origin': 'https://zvuk.com',
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
      }
    }, function (res) {
      var loc = res.headers && res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && loc) {
        res.resume();
        if (depth >= 5) { return reject(new Error('слишком много переходов')); }
        var next = loc.indexOf('http') === 0 ? loc : (url.split('/')[0] + '//' + url.split('/')[2] + loc);
        return resolve(self._download(next, depth + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () { resolve(Buffer.concat(chunks)); });
    });
    req.on('error', reject);
    req.setTimeout(20000, function () { req.destroy(new Error('таймаут скачивания')); });
  });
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
  function hasImage() { return self._radioHasImage !== false; }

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
    .then(function () { self._radioHasImage = true; return all; })
    .catch(function (e) {
      if (all.length) { return all; }
      self.logger.info('ZVUK-RADIO: запрос с обложками отклонён (' + e.message + '), повтор без них');
      all = []; after = null;
      return page(false).then(function () { self._radioHasImage = false; return all; });
    });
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
        try { server.close(); } catch (e) {}
        try { child.kill('SIGKILL'); } catch (e) {}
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
        try { server.close(); } catch (e) {}
        try { child.kill('SIGKILL'); } catch (e) {}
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
          for (var i = 0; i < clients.length; i++) { try { clients[i].write(chunk); } catch (e) {} }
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
        clients.forEach(function (res) { try { res.end(); } catch (e) {} });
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
          try { server.close(); } catch (e) {}
          try { child.kill('SIGKILL'); } catch (e) {}
          if (self.bookBridge && self.bookBridge.child === child) { self.bookBridge = null; }
        }, 90000);
      };
      var guard = setTimeout(function () {
        if (done) { return; }
        done = true;
        try { server.close(); } catch (e) {}
        try { child.kill('SIGKILL'); } catch (e) {}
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
        try { server.close(); } catch (e) {}
        try { child.kill('SIGKILL'); } catch (e) {}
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
          for (var i = 0; i < clients.length; i++) { try { clients[i].write(chunk); } catch (e) {} }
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
        clients.forEach(function (res) { try { res.end(); } catch (e) {} });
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
    try { if (b.server) { b.server.close(); } } catch (e) {}
    try { b.child.kill('SIGKILL'); } catch (e) {}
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
        if (closed) { try { res.end(); } catch (e) {} return; }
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
        var creq = up.get(srcUrl, opts, function (cr) {
          if (cr.statusCode !== 206 && cr.statusCode !== 200) {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            res.end('upstream ' + cr.statusCode); clients--; armIdle(); return;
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
          cr.on('data', function (c) { try { res.write(c); } catch (e) {} });
          cr.on('end', function () { try { res.end(); } catch (e) {} clients--; armIdle(); });
          cr.on('error', function () { try { res.end(); } catch (e) {} clients--; armIdle(); });
          currentUp = creq;
        });
        creq.on('error', function () {
          try { res.end(); } catch (e) {} clients--; armIdle();
        });
        res.on('close', function () { clients--; armIdle(); });
      });
      server.on('error', function (e) {
        if (!closed) { self.logger.warn('ZVUK-BOOK: прокси: порт: ' + e.message); }
      });
      self.bookBridge = {
        server: server, port: port, mime: mime,
        abort: function () { try { if (currentUp) { currentUp.abort(); } } catch (e) {} }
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
  try { if (b.server) { b.server.close(); } } catch (e) {}
  try { if (b.child) { b.child.kill('SIGKILL'); } } catch (e) {}
  try { if (b.abort) { b.abort(); } } catch (e) {} // v0.0.56: прокси — рвём upstream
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
