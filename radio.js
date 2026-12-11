'use strict';

// v0.0.26: ветка «Радио» — каталог станций Звука и воспроизведение их потоков.
// Прямые потоки (ICY) MPD играет нативно; для HLS поднимается локальный ffmpeg-мост.
// v0.0.29: мост на TCP-сервере Node — ffmpeg льёт mp3 в stdout, Node раздаёт байты MPD.
// Промис резолвится только после первых реальных аудиобайт; stderr собирается и
// попадает в лог; без libmp3lame мост поднимается на AAC (ADTS).

var spawn = require('child_process').spawn;
var fs = require('fs');
var path = require('path');
var https = require('https');
var libQ = require('kew');
var net = require('net');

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
  this.bridges = {};           // id станции -> { child, port }
  this.nextPort = 9901;
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* ---------- GraphQL с защитой от антибот-заглушек ---------- */

Radio.prototype.gql = function (query, tries) {
  var self = this;
  tries = tries || 4;
  function attempt(n) {
    return new Promise(function (resolve, reject) {
      var body = JSON.stringify({ query: query });
      var req = https.request({
        hostname: 'zvuk.com', path: '/api/v1/graphql', method: 'POST',
        headers: {
          'X-Auth-Token': self.plugin.token || '',
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/plain, */*',
          'Referer': 'https://zvuk.com/', 'Origin': 'https://zvuk.com',
          'User-Agent': 'Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36',
          'Content-Length': Buffer.byteLength(body)
        }
      }, function (res) {
        var chunks = [];
        res.on('data', function (c) { chunks.push(c); });
        res.on('end', function () {
          var text = Buffer.concat(chunks).toString('utf8');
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
      self.catalog = self._normalizeList(data);
      self.logger.info('ZVUK-RADIO: каталог из кеша, станций: ' + data.length);
      return Promise.resolve(data);
    }
  } catch (e) { /* нет кеша — идем дальше */ }

  // seed-файл из комплекта плагина — радио работает даже если сеть капризничает
  try {
    var seed = JSON.parse(fs.readFileSync(self.seedPath, 'utf8'));
    if (seed && seed.length) {
      self.catalog = self._normalizeList(seed);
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
        self.catalog = self._normalizeList(all);
        try { fs.writeFileSync(self.cachePath, JSON.stringify(all, null, 2)); } catch (e) {}
        self.logger.info('ZVUK-RADIO: каталог получен из сети, станций: ' + all.length);
        return all;
      }
      if (cached) { return cached; }
      throw new Error('радио: каталог пуст');
    }).catch(function (e) {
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

Radio.prototype._fetchCatalog = function () {
  var self = this;
  var all = [], after = null;
  // сначала пробуем с обложками, при отказе схемы — без них
  function fields(withImage) {
    return withImage ? 'id name source image { src }' : 'id name source';
  }
  function hasImage() { return self._radioHasImage !== false; }

  function page(withImage) {
    var q = '{ radioStations(first: 50' + (after ? ', after: "' + after + '"' : '') + ') { ' + fields(withImage) + ' } }';
    return self.gql(q).then(function (data) {
      var st = data.radioStations || [];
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
      if (all.length) { return all; } // частично выкачалось
      self.logger.info('ZVUK-RADIO: запрос с обложками отклонён (' + e.message + '), повтор без них');
      all = []; after = null;
      return page(false).then(function () { self._radioHasImage = false; return all; });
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

/* ---------- ffmpeg-мост для HLS ---------- */

Radio.prototype.startBridge = function (srcUrl) {
  var self = this;
  var port = self.nextPort;
  self.nextPort = self.nextPort >= 9950 ? 9901 : self.nextPort + 1;
  return toKew(self.startBridgeNative(srcUrl, port));
};

// Пытаемся mp3 (libmp3lame); если кодека нет — повтор с AAC (ADTS).
Radio.prototype.startBridgeNative = function (srcUrl, port) {
  var self = this;
  return self._bridgeAttempt(srcUrl, port, 'mp3').catch(function (err) {
    var msg = err && err.message ? err.message : String(err);
    if (msg.indexOf('libmp3lame') !== -1) {
      self.logger.info('ZVUK-RADIO: libmp3lame недоступен, поднимаю мост на AAC (ADTS)');
      return self._bridgeAttempt(srcUrl, port, 'aac');
    }
    throw err;
  });
};

Radio.prototype._bridgeAttempt = function (srcUrl, port, enc) {
  var self = this;
  return new Promise(function (resolve, reject) {
    var stderrBuf = '';
    var clients = [];
    var firstChunk = null;
    var started = false;
    var done = false;
    var child = null;
    var server = null;
    var guard = null;

    function fail(msg) {
      if (done) { return; }
      done = true;
      clearTimeout(guard);
      try { if (child) { child.kill('SIGKILL'); } } catch (e) {}
      for (var i = 0; i < clients.length; i++) { try { clients[i].destroy(); } catch (e) {} }
      try { if (server) { server.close(); } } catch (e) {}
      var tail = stderrBuf.split('\n').filter(Boolean).slice(-4).join(' | ');
      reject(new Error(msg + (tail ? (': ' + tail) : '')));
    }

    function broadcast(chunk) {
      if (!firstChunk) { firstChunk = chunk; }
      for (var i = 0; i < clients.length; i++) {
        try { clients[i].write(chunk); } catch (e) {}
      }
    }

    server = net.createServer(function (socket) {
      socket.on('error', function () { try { socket.destroy(); } catch (e) {} });
      if (firstChunk) { try { socket.write(firstChunk); } catch (e) {} }
      clients.push(socket);
    });
    server.on('error', function (e) {
      fail('радио: порт ' + port + ': ' + (e.code || e.message));
    });
    server.listen(port, '127.0.0.1', function () { launch(); });

    function args() {
      return (enc === 'aac')
        ? ['-hide_banner', '-loglevel', 'warning', '-nostdin', '-i', srcUrl, '-c:a', 'aac', '-b:a', '192k', '-f', 'adts', 'pipe:1']
        : ['-hide_banner', '-loglevel', 'warning', '-nostdin', '-i', srcUrl, '-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', 'pipe:1'];
    }

    function launch() {
      try { child = spawn('/usr/bin/ffmpeg', args(), { detached: false }); }
      catch (e) {
        try { child = spawn('ffmpeg', args(), { detached: false }); }
        catch (e2) { fail('радио: не запустить ffmpeg: ' + e2.message); return; }
      }
      child.on('error', function (e) {
        // двоичный файл не найден по абсолютному пути — пробуем из PATH (однократно)
        if (child.ffmpegRetried) { fail('радио: ffmpeg недоступен: ' + e.message); return; }
        child.ffmpegRetried = true;
        try { child = spawn('ffmpeg', args(), { detached: false }); }
        catch (e2) { fail('радио: ffmpeg недоступен: ' + e2.message); return; }
        wireChild(child);
      });
      wireChild(child);
    }

    function wireChild(c) {
      c.stderr.on('data', function (d) { stderrBuf = (stderrBuf + d.toString()).slice(-2000); });
      c.stdout.on('data', function (chunk) {
        if (done) { return; }
        broadcast(chunk);
        if (!started) {
          started = true;
          clearTimeout(guard);
          self.logger.info('ZVUK-RADIO: мост на порту ' + port + ' (' + enc + ') пошёл звук: ' + srcUrl);
          resolve({ child: c, port: port, server: server, clients: clients, enc: enc });
        }
      });
      c.on('exit', function (code) {
        if (!started) { fail('радио: ffmpeg завершился (код ' + code + ')'); }
        else { self.logger.info('ZVUK-RADIO: мост на порту ' + port + ' завершился'); }
      });
    }

    guard = setTimeout(function () {
      fail('радио: ffmpeg не пошёл звук за 12 с');
    }, 12000);
  });
};

Radio.prototype.stopAllBridges = function () {
  var self = this;
  var ids = Object.keys(self.bridges);
  ids.forEach(function (k) {
    var b = self.bridges[k];
    try { if (b.child) { b.child.kill('SIGKILL'); } } catch (e) {}
    (b.clients || []).forEach(function (s) { try { s.destroy(); } catch (e) {} });
    try { if (b.server) { b.server.close(); } } catch (e) {}
    delete self.bridges[k];
  });
  return ids.length;
};

/* ---------- Нормализация картинок станций ---------- */

Radio.prototype._normalizeStation = function (st) {
  if (!st || typeof st !== 'object' || st.image) {
    if (st && st.image && st.image.src) { return st; }
    if (st && !st.image) { /* продолжаем */ } else { return st; }
  }
  var cands = [];
  if (typeof st.image === 'string') { cands.push(st.image); }
  if (st.image && st.image.src) { cands.push(st.image.src); }
  if (st.logo) {
    if (typeof st.logo === 'string') { cands.push(st.logo); }
    else if (st.logo && st.logo.src) { cands.push(st.logo.src); }
  }
  if (Array.isArray(st.images)) {
    st.images.forEach(function (im) {
      if (typeof im === 'string') { cands.push(im); }
      else if (im && im.url) { cands.push(im.url); }
      else if (im && im.src) { cands.push(im.src); }
    });
  }
  if (st.cover && st.cover.src) { cands.push(st.cover.src); }
  if (typeof st.picture === 'string') { cands.push(st.picture); }
  if (typeof st.avatar === 'string') { cands.push(st.avatar); }
  for (var i = 0; i < cands.length; i++) {
    if (typeof cands[i] === 'string' && cands[i].indexOf('http') === 0) {
      st.image = { src: cands[i] };
      break;
    }
  }
  return st;
};

Radio.prototype._normalizeList = function (list) {
  if (!Array.isArray(list)) { return list; }
  for (var i = 0; i < list.length; i++) { list[i] = this._normalizeStation(list[i]); }
  return list;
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
  return self.startBridge(src).then(function (b) {
    self.bridges[String(station.id)] = b;
    return 'http://127.0.0.1:' + b.port + '/zvuk-radio';
  }, function (e) {
    self.logger.error('ZVUK-RADIO: мост не поднялся для ' + src + ': ' + (e && e.message || e));
    throw e;
  });
};

module.exports = Radio;
