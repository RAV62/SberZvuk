'use strict';

// v0.0.26: ветка «Радио» — каталог станций Звука и воспроизведение их потоков.
// Прямые потоки (ICY) MPD играет нативно; для HLS поднимается локальный ffmpeg-мост:
// ffmpeg декодирует HLS и раздаёт MP3-поток на 127.0.0.1, который MPD ест без вопросов.

var spawn = require('child_process').spawn;
var fs = require('fs');
var path = require('path');
var https = require('https');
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
      self.catalog = data;
      self.logger.info('ZVUK-RADIO: каталог из кеша, станций: ' + data.length);
      return Promise.resolve(data);
    }
  } catch (e) { /* нет кеша — идем дальше */ }

  // seed-файл из комплекта плагина — радио работает даже если сеть капризничает
  try {
    var seed = JSON.parse(fs.readFileSync(self.seedPath, 'utf8'));
    if (seed && seed.length) {
      self.catalog = seed;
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

/* ---------- ffmpeg-мост для HLS ----------
   v0.0.30: локальный HTTP-сервер держит сам Node (MPD говорит по HTTP —
   сырой TCP не годится, отсюда «Failed to decode» в 0.0.29). ffmpeg
   перекодирует HLS в mp3 и льёт в stdout. Промис резолвится строго после
   первых аудиобайт; stderr ffmpeg попадает в тост при неудаче. */

Radio.prototype.startBridge = function (srcUrl) {
  var self = this;
  var port = self.nextPort;
  self.nextPort = self.nextPort >= 9950 ? 9901 : self.nextPort + 1;

  return new Promise(function (resolve, reject) {
    var http = require('http');
    var buf = [];
    var bufLen = 0;
    var subs = [];
    var settled = false;

    function broadcast(chunk) {
      buf.push(chunk);
      bufLen += chunk.length;
      while (bufLen > 131072 && buf.length) { bufLen -= buf[0].length; buf.shift(); }
      for (var i = subs.length - 1; i >= 0; i--) {
        try { subs[i].write(chunk); } catch (e) { subs.splice(i, 1); }
      }
    }

    var server = http.createServer(function (req, res) {
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'no-cache'
      });
      for (var i = 0; i < buf.length; i++) { res.write(buf[i]); }
      subs.push(res);
      res.on('close', function () {
        var k = subs.indexOf(res);
        if (k !== -1) { subs.splice(k, 1); }
      });
      res.on('error', function () {});
    });

    server.on('error', function (e) {
      if (!settled) { settled = true; reject(new Error('радио: локальный сервер не поднялся: ' + e.message)); }
    });

    server.listen(port, '127.0.0.1', function () {
      self._spawnFfmpeg(srcUrl, {
        broadcast: broadcast,
        onReady: function (child) {
          if (settled) { return; }
          settled = true;
          self.logger.info('ZVUK-RADIO: мост http://127.0.0.1:' + port + ' отдаёт аудио для ' + srcUrl);
          resolve({ child: child, server: server, port: port, subs: subs });
        },
        onFail: function (err) {
          if (settled) { return; }
          settled = true;
          try { server.close(); } catch (e) {}
          reject(err);
        }
      });
    });
  });
};

Radio.prototype._spawnFfmpeg = function (srcUrl, io) {
  var self = this;
  var spawn = require('child_process').spawn;
  var base = ['-hide_banner', '-loglevel', 'error', '-i', srcUrl];
  var variants = [
    { args: base.concat(['-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', 'pipe:1']), label: 'mp3' },
    { args: base.concat(['-c:a', 'aac', '-b:a', '192k', '-f', 'adts', 'pipe:1']), label: 'aac' }
  ];
  var vi = 0;
  var child = null;
  var stderrAcc = [];
  var started = false;

  function attempt() {
    stderrAcc = [];
    var args = variants[vi].args;
    try {
      child = spawn('/usr/bin/ffmpeg', args, { detached: false });
    } catch (e1) {
      try { child = spawn('ffmpeg', args, { detached: false }); }
      catch (e2) { io.onFail(new Error('радио: ffmpeg не найден')); return; }
    }
    child.on('error', function (e3) { io.onFail(new Error('радио: не запустить ffmpeg: ' + e3.message)); });
    child.stderr.on('data', function (d) {
      stderrAcc.push(String(d));
      if (stderrAcc.join('').length > 2000) { stderrAcc.splice(0, 10); }
    });
    child.stdout.on('data', function (d) {
      io.broadcast(d);
      if (!started) { started = true; io.onReady(child); }
    });
    child.on('exit', function (code) {
      if (!started) {
        var all = stderrAcc.join('');
        if (code !== 0 && /libmp3lame/i.test(all) && vi < variants.length - 1) {
          vi += 1;
          self.logger.warn('ZVUK-RADIO: libmp3lame недоступен, переключаюсь на AAC');
          attempt();
          return;
        }
        var tail = all.split('\n').slice(-6).join(' ').trim();
        io.onFail(new Error('радио: ffmpeg завершился (код ' + code + '): ' + (tail || 'нет вывода')));
        return;
      }
      self.logger.info('ZVUK-RADIO: ffmpeg завершился (код ' + code + '): ' + stderrAcc.join('').slice(-300));
    });
  }
  attempt();
};

Radio.prototype.stopAllBridges = function () {
  var self = this;
  var ids = Object.keys(self.bridges);
  ids.forEach(function (k) {
    var b = self.bridges[k];
    try { b.child.kill('SIGKILL'); } catch (e) {}
    try { b.server.close(); } catch (e) {}
    try { (b.subs || []).forEach(function (r) { try { r.end(); } catch (e) {} }); } catch (e) {}
    delete self.bridges[k];
  });
  return ids.length;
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
  });
};

module.exports = Radio;
