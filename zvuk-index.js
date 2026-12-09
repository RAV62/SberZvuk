'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const libQ = require('kew');
const exec = require('child_process').exec;
const vconf = require('v-conf');

module.exports = Zvuk;

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// GraphQL-запросы (по мотивам открытых клиентов API Звука)
const Q_USER_TRACKS = 'query userTracks($orderBy: TrackOrderByType, $orderDirection: OrderDirectionType) { collection { tracks(orderBy: $orderBy, orderDirection: $orderDirection) { id collectionItemData { lastModified } } } }';
const Q_TRACKS = 'query getTracks($ids: [ID!]!) { getTracks(ids: $ids) { id title duration explicit artists { id title image { src } } release { id title date type image { src } } } }';
const Q_COLLECTION_PLAYLISTS = 'query getCollection { collection { playlists { id title duration image { src } } } }';
const Q_PLAYLIST = 'query getPlaylists($ids: [ID!]!) { getPlaylists(ids: $ids) { id title duration image { src } tracks { id title duration artists { id title image { src } } release { id title image { src } } } } }';
// Фолбэк-запрос прямых ссылок на поток через GraphQL (качества mid/high/flac)
const Q_STREAM = 'query getMedia($ids: [ID!]!) { getTracks(ids: $ids) { id stream { mid high flac } } }';

// Качества Звука: mid — 128 kbps, high — 320 kbps, flac — по подписке.
// Цепочка деградации: если качество недоступно, пробуем следующее по списку.
const QUALITY_FALLBACK = {
  'flac': ['flac', 'high', 'mid'],
  'high': ['high', 'mid'],
  'mid': ['mid']
};

// Хосты REST-эндпоинта потока; пробуем по очереди
const STREAM_HOSTS = ['https://zvuk.com', 'https://api.zvuk.com'];

// v0.0.12: подборки по умолчанию (id можно пополнять в настройках плагина)
const DEFAULT_CURATED = 'https://zvuk.com/playlist/1124972\nhttps://zvuk.com/playlist/7858021';

function Zvuk(context) {
  var self = this;

  self.context = context;
  self.commandRouter = self.context.coreCommand;
  self.logger = self.context.logger;
  self.configManager = self.context.configManager;

  self.config = new vconf();
  self.token = null;
  // Кэш метаданных по id трека — для getState и ссылка → трек
  self._metaCache = {};
  self._streamToTrack = {};
  // v0.0.12: откуда открыт плейлист (Подборки/Мой поток/Плейлисты) — для prev
  self._plParents = {};
}

Zvuk.prototype.getConfigurationFiles = function () {
  return ['config.json'];
};

Zvuk.prototype.getPluginId = function () {
  return 'music_service/zvuk';
};

Zvuk.prototype.onVolumioStart = function () {
  var self = this;
  var defer = libQ.defer();

  try {
    var configFile = '/data/configuration/music_service/zvuk/config.json';
    if (!fs.existsSync(configFile)) {
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.copyFileSync(path.join(__dirname, 'config.json'), configFile);
    }
    self.config.loadFile(configFile);
  } catch (e) {
    self.logger.error('ZVUK: config load failed: ' + e);
  }

  defer.resolve({});
  return defer.promise;
};

Zvuk.prototype.onStart = function () {
  var self = this;
  var defer = libQ.defer();

  self.mpdPlugin = self.commandRouter.pluginManager.getPlugin('music_service', 'mpd');
  self.token = self.config.get('token') || null;
  self.logger.info('ZVUK: plugin starting, token set: ' + (self.token ? 'yes' : 'no'));

  // Регистрация источника «Звук» в сетке источников
  self.commandRouter.volumioAddToBrowseSources({
    name: 'Звук',
    uri: 'zvuk',
    plugin_type: 'music_service',
    plugin_name: 'zvuk',
    albumart: '/albumart?sourceicon=music_service/zvuk/icons/zvuk.png'
  });

  defer.resolve({});
  return defer.promise;
};

Zvuk.prototype.onStop = function () {
  var self = this;
  var defer = libQ.defer();

  // Убираем источник из сетки, когда плагин остановлен
  self.commandRouter.volumioRemoveBrowseSources('zvuk');

  defer.resolve({});
  return defer.promise;
};

// ---------- Настройки плагина ----------

Zvuk.prototype.getUIConfig = function () {
  var self = this;
  var defer = libQ.defer();
  var lang_code = self.commandRouter.sharedVars.get('language_code');

  self.commandRouter.i18nJson(__dirname + '/i18n/strings_' + lang_code + '.json',
    __dirname + '/i18n/strings_en.json',
    __dirname + '/UIConfig.json',
    self,
    function () { return self.config; },
    function () { return { lang: lang_code }; })
    .then(function (uiconf) {
      try {
        // v0.0.11: живой статус токена и качества в описании первой секции
        var token = self.config.get('token');
        var tokenPhrase = token
          ? 'Токен загружен.'
          : 'Загрузите токен: скопируйте его со страницы zvuk.com/api/tiny/profile и вставьте в поле ниже.';
        var q = self.config.get('quality');
        var qLabels = { mid: 'Mid — 128 kbps', high: 'High — 320 kbps', flac: 'Flac — без потерь (нужна подписка)' };
        var qualityPhrase = q ? ('Выбрано качество: ' + (qLabels[q] || q) + '.') : 'Выберите качество.';
        if (uiconf.sections && uiconf.sections.length > 0) {
          uiconf.sections[0].description = tokenPhrase + ' ' + qualityPhrase;
          if (token) {
            var content = uiconf.sections[0].content || [];
            content.forEach(function (item) { if (item && item.id === 'token') { item.hidden = true; } });
            content.push({
              id: 'clearToken',
              type: 'button',
              element: 'button',
              label: 'Стереть токен',
              onClick: { type: 'plugin', endpoint: 'music_service/zvuk', method: 'clearToken' }
            });
            uiconf.sections[0].content = content;
          }
        }
        // v0.0.11: секция «Обновления»
        var sections = uiconf.sections || [];
        var hasUpdates = sections.some(function (s) { return s && s.id === 'zvuk_updates'; });
        if (!hasUpdates) {
          uiconf.sections.push({
            id: 'zvuk_updates',
            label: 'Обновления',
            description: self._updatesDescription(),
            content: [
              {
                id: 'checkUpdates',
                type: 'button',
                element: 'button',
                label: 'Проверить обновления',
                onClick: { type: 'plugin', endpoint: 'music_service/zvuk', method: 'checkForUpdate' }
              },
              {
                id: 'updateRestart',
                type: 'button',
                element: 'button',
                label: 'Обновить и перезапустить',
                onClick: { type: 'plugin', endpoint: 'music_service/zvuk', method: 'updateAndRestart' }
              }
            ]
          });
        }
        // v0.0.12: секция «Подборки»
        var hasCurated = sections.some(function (s) { return s && s.id === 'zvuk_curated'; });
        if (!hasCurated) {
          uiconf.sections.push({
            id: 'zvuk_curated',
            label: 'Подборки',
            description: 'Ссылки на плейлисты для ветки «Подборки», каждая с новой строки. Пример: zvuk.com/playlist/7858021',
            content: [
              {
                id: 'curated',
                type: 'textbox',
                element: 'textbox',
                label: 'Ссылки на подборки',
                value: self.config.get('curated') || DEFAULT_CURATED
              },
              {
                id: 'saveCurated',
                type: 'button',
                element: 'button',
                label: 'Сохранить подборки',
                onClick: { type: 'plugin', endpoint: 'music_service/zvuk', method: 'saveOptions' }
              }
            ]
          });
        }
      } catch (e) {
        self.logger.error('ZVUK: uiconf decorate failed: ' + e);
      }
      defer.resolve(uiconf);
    })
    .fail(function (e) {
      defer.reject(new Error(e));
    });

  return defer.promise;
};

Zvuk.prototype.setUIConfig = function (data) {
  var self = this;
  var defer = libQ.defer();
  defer.resolve({});
  return defer.promise;
};

Zvuk.prototype.saveOptions = function (data) {
  var self = this;
  var defer = libQ.defer();

  try {
    if (data && data.token !== undefined) {
      self.config.set('token', data.token);
    }
    if (data && data.quality) {
      var q = (typeof data.quality === 'object') ? (data.quality.value || '') : data.quality;
      // Совместимость со старыми настройками: low = mid
      if (q === 'low') { q = 'mid'; }
      self.config.set('quality', q);
    }
    if (data && data.curated !== undefined) {
      self.config.set('curated', String(data.curated || ''));
    }
    self.token = self.config.get('token') || null;
    self.logger.info('ZVUK: options saved, token set: ' + (self.token ? 'yes' : 'no') +
      ', quality: ' + self.config.get('quality'));

    // Тост: подтверждение сохранения
    self.commandRouter.pushToastMessage('success', 'Звук',
      'Настройки сохранены, токен: ' + (self.token ? 'задан' : 'не задан'));

    // v0.0.11: обновить описание секции без переоткрытия страницы настроек
    self._pushUIConfig();

    defer.resolve({});
  } catch (e) {
    defer.reject(new Error(e));
  }

  return defer.promise;
};

// ---------- API Звука ----------

Zvuk.prototype._gql = function (query, op, variables) {
  var self = this;
  var defer = libQ.defer();

  if (!self.token) {
    defer.reject(new Error('Токен не задан — введите его в настройках плагина Звук'));
    return defer.promise;
  }

  var body = JSON.stringify({ query: query, operationName: op, variables: variables || {} });
  var req = https.request({
    hostname: 'zvuk.com',
    path: '/api/v1/graphql',
    method: 'POST',
    headers: {
      'X-Auth-Token': self.token,
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*',
      'Referer': 'https://zvuk.com/',
      'Origin': 'https://zvuk.com',
      'User-Agent': UA,
      'Content-Length': Buffer.byteLength(body)
    }
  }, function (res) {
    var chunks = [];
    res.on('data', function (c) { chunks.push(c); });
    res.on('end', function () {
      var text = Buffer.concat(chunks).toString('utf8');
      if (res.statusCode === 401 || res.statusCode === 403) {
        defer.reject(new Error('Звук не принял токен — скопируйте свежий со страницы zvuk.com/api/tiny/profile'));
        return;
      }
      var data;
      try { data = JSON.parse(text || '{}'); } catch (e) {
        defer.reject(new Error('Звук вернул не JSON (возможно, антибот-страница)'));
        return;
      }
      if (data.errors) {
        defer.reject(new Error('Звук: ' + String(JSON.stringify(data.errors)).slice(0, 200)));
        return;
      }
      defer.resolve(data.data || {});
    });
  });
  req.on('error', function (e) { defer.reject(new Error('Звук: нет связи (' + e.message + ')')); });
  req.setTimeout(15000, function () {
    req.destroy();
    defer.reject(new Error('Звук: таймаут запроса'));
  });
  req.write(body);
  req.end();

  return defer.promise;
};

// GET-запрос к REST API Звука (например, api/tiny/track/stream)
Zvuk.prototype._rest = function (url) {
  var self = this;
  var defer = libQ.defer();

  var req = https.request(url, {
    method: 'GET',
    headers: {
      'X-Auth-Token': self.token || '',
      'Accept': 'application/json, text/plain, */*',
      'Referer': 'https://zvuk.com/',
      'User-Agent': UA
    }
  }, function (res) {
    var chunks = [];
    res.on('data', function (c) { chunks.push(c); });
    res.on('end', function () {
      var text = Buffer.concat(chunks).toString('utf8');
      if (res.statusCode === 401 || res.statusCode === 403) {
        defer.reject(new Error('Звук не принял токен (HTTP ' + res.statusCode + ')'));
        return;
      }
      if (res.statusCode !== 200) {
        defer.reject(new Error('Звук REST: HTTP ' + res.statusCode));
        return;
      }
      var data;
      try { data = JSON.parse(text || '{}'); } catch (e) {
        defer.reject(new Error('Звук REST вернул не JSON'));
        return;
      }
      defer.resolve(data);
    });
  });
  req.on('error', function (e) { defer.reject(new Error('Звук: нет связи (' + e.message + ')')); });
  req.setTimeout(15000, function () {
    req.destroy();
    defer.reject(new Error('Звук: таймаут запроса'));
  });
  req.end();

  return defer.promise;
};

// Поиск первой http-ссылки в JSON-ответе (формат ответа может меняться)
function findStreamUrl(obj, depth) {
  if (depth > 5 || obj === null || obj === undefined) { return null; }
  if (typeof obj === 'string') {
    return /^https?:\/\//.test(obj) ? obj : null;
  }
  if (typeof obj !== 'object') { return null; }
  // Сначала смотрим в ключи, где ссылка бывает чаще всего
  var preferred = ['stream', 'url', 'stream_url', 'high', 'mid', 'flac', 'data'];
  for (var i = 0; i < preferred.length; i++) {
    if (preferred[i] in obj) {
      var found = findStreamUrl(obj[preferred[i]], depth + 1);
      if (found) { return found; }
    }
  }
  var keys = Object.keys(obj);
  for (var j = 0; j < keys.length; j++) {
    var found2 = findStreamUrl(obj[keys[j]], depth + 1);
    if (found2) { return found2; }
  }
  return null;
}

// Прямая ссылка на поток через GraphQL (фолбэк)
Zvuk.prototype._streamFromGql = function (trackId, quality) {
  var self = this;
  return self._gql(Q_STREAM, 'getMedia', { ids: [String(trackId)] })
    .then(function (data) {
      var list = data.getTracks || [];
      var t = list[0] || {};
      var stream = t.stream || t.media || {};
      return findStreamUrl(stream[quality] || stream, 0);
    });
};

// Прямая ссылка на поток: REST по двум хостам → GraphQL. Возвращает промис со ссылкой.
Zvuk.prototype._streamRequest = function (trackId, quality) {
  var self = this;
  var defer = libQ.defer();

  var urls = STREAM_HOSTS.map(function (h) {
    return h + '/api/tiny/track/stream?item=' + encodeURIComponent(trackId) + '&quality=' + encodeURIComponent(quality);
  });

  function tryNext(idx) {
    if (idx >= urls.length) {
      // REST не ответил ссылкой — пробуем GraphQL
      self.logger.info('ZVUK: REST stream failed, trying GraphQL fallback');
      self._streamFromGql(trackId, quality)
        .then(function (url) {
          if (!url) { defer.reject(new Error('Звук не отдал ссылку на поток (GraphQL)')); }
          else { defer.resolve(url); }
        })
        .fail(function (e) { defer.reject(e); });
      return;
    }
    self._rest(urls[idx])
      .then(function (data) {
        var url = findStreamUrl(data, 0);
        if (!url) {
          self.logger.info('ZVUK: no stream url in response from ' + urls[idx].split('/api/')[0]);
          tryNext(idx + 1);
          return;
        }
        defer.resolve(url);
      })
      .fail(function (e) {
        self.logger.info('ZVUK: stream host failed (' + urls[idx].split('/api/')[0] + '): ' + e.message);
        tryNext(idx + 1);
      });
  }

  tryNext(0);
  return defer.promise;
};

// Ссылка на поток с цепочкой деградации качества (flac → high → mid)
Zvuk.prototype.getStreamUrl = function (trackId) {
  var self = this;
  var requested = (self.config.get('quality') || 'high');
  if (requested === 'low') { requested = 'mid'; }
  var chain = QUALITY_FALLBACK[requested] || ['high', 'mid'];

  function attempt(idx) {
    var q = chain[idx];
    return self._streamRequest(trackId, q)
      .then(function (url) {
        if (q !== requested) {
          self.logger.info('ZVUK: quality ' + requested + ' unavailable, playing ' + q);
        }
        return url;
      })
      .fail(function (e) {
        var msg = String(e && e.message ? e.message : e);
        // Токен не принят — деградировать бессмысленно, отдаём ошибку
        if (msg.indexOf('не принял токен') !== -1) { throw e; }
        if (idx + 1 < chain.length) {
          self.logger.info('ZVUK: stream via ' + q + ' failed: ' + msg + ' — trying ' + chain[idx + 1]);
          return attempt(idx + 1);
        }
        throw e;
      });
  }

  return attempt(0);
};

// ---------- Преобразование API → элементы Volumio ----------

function cover(node) {
  var img = (node || {}).image || {};
  return (img.src || '').replace('{size}', '400x400');
}

function artistsStr(node) {
  var names = ((node || {}).artists || [])
    .map(function (a) { return a.title || ''; })
    .filter(function (t) { return t; });
  return names.join(', ');
}

function trackToItem(t) {
  if (!t || t.id === null || t.id === undefined || !t.title) { return null; }
  var rel = t.release || {};
  var art = cover(rel);
  if (!art && t.artists) {
    for (var i = 0; i < t.artists.length; i++) {
      art = cover(t.artists[i]);
      if (art) { break; }
    }
  }
  return {
    service: 'zvuk',
    type: 'song',
    title: t.title,
    name: t.title,
    artist: artistsStr(t),
    album: rel.title || '',
    albumart: art,
    icon: art ? undefined : 'fa fa-music',
    uri: 'zvuk/track/' + t.id,
    duration: t.duration || 0
  };
}

// Метаданные треков одним пакетным запросом
Zvuk.prototype._getTracksMeta = function (ids) {
  var self = this;
  if (!ids || !ids.length) { return libQ.resolve([]); }
  return self._gql(Q_TRACKS, 'getTracks', { ids: ids })
    .then(function (data) {
      return (data.getTracks || []).map(trackToItem).filter(function (x) { return x; });
    });
};

Zvuk.prototype._getLikedTracks = function () {
  var self = this;
  return self._gql(Q_USER_TRACKS, 'userTracks', { orderBy: 'dateAdded', orderDirection: 'desc' })
    .then(function (data) {
      var rows = ((data.collection || {}).tracks) || [];
      var order = {};
      var ids = [];
      rows.forEach(function (r, i) {
        if (r.id !== null && r.id !== undefined) {
          var sid = String(r.id);
          order[sid] = i;
          ids.push(sid);
        }
      });
      if (!ids.length) { return []; }
      return self._getTracksMeta(ids).then(function (items) {
        items.sort(function (a, b) {
          return (order[a.uri.replace('zvuk/track/', '')] || 0) - (order[b.uri.replace('zvuk/track/', '')] || 0);
        });
        return items;
      });
    });
};

Zvuk.prototype._getUserPlaylists = function () {
  var self = this;
  return self._gql(Q_COLLECTION_PLAYLISTS, 'getCollection', {})
    .then(function (data) {
      var list = ((data.collection || {}).playlists) || [];
      return list.filter(function (p) { return p && p.id !== null && p.title; }).map(function (p) {
        return {
          service: 'zvuk',
          type: 'folder',
          title: p.title,
          albumart: cover(p),
          icon: cover(p) ? undefined : 'fa fa-list',
          uri: 'zvuk/playlist/' + p.id
        };
      });
    });
};

Zvuk.prototype._getPlaylistTracks = function (playlistId) {
  var self = this;
  return self._gql(Q_PLAYLIST, 'getPlaylists', { ids: [String(playlistId)] })
    .then(function (data) {
      var list = data.getPlaylists || [];
      var p = list[0] || {};
      return (p.tracks || []).map(trackToItem).filter(function (x) { return x; });
    });
};

// ---------- Подборки и Мой поток (v0.0.12) ----------

// Прямая ссылка zvuk.com → service-ссылка плагина
Zvuk.prototype._webLinkToZvukUri = function (uri) {
  if (typeof uri !== 'string') { return null; }
  var m = uri.match(/^(https?:\/\/)?(www\.)?zvuk\.com\/(playlist|track)\/(\d+)/i);
  if (!m) { return null; }
  return 'zvuk/' + m[3] + '/' + m[4];
};

// Список id подборок из настроек
Zvuk.prototype._curatedIds = function () {
  var self = this;
  var raw = String(self.config.get('curated') || DEFAULT_CURATED);
  var ids = [];
  raw.split(/\r?\n/).forEach(function (line) {
    var m = line.match(/zvuk\.com\/playlist\/(\d+)/) || line.match(/^\s*(\d{4,})\s*$/);
    if (m && ids.indexOf(m[1]) === -1) { ids.push(m[1]); }
  });
  return ids;
};

Zvuk.prototype._getCuratedPlaylists = function () {
  var self = this;
  var ids = self._curatedIds();
  if (!ids.length) {
    return libQ.resolve([{
      service: 'zvuk', type: 'item-no-action',
      title: 'Подборки не заданы — добавьте ссылки в настройках плагина',
      icon: 'fa fa-info-circle', uri: ''
    }]);
  }
  return self._gql(Q_PLAYLIST, 'getPlaylists', { ids: ids })
    .then(function (data) {
      var list = (data.getPlaylists || []).filter(function (p) { return p && p.title; });
      if (!list.length) { throw new Error('Звук не вернул подборки'); }
      return list.map(function (p) {
        self._plParents[String(p.id)] = 'zvuk/curated';
        return {
          service: 'zvuk', type: 'folder', title: p.title,
          albumart: cover(p), icon: cover(p) ? undefined : 'fa fa-list',
          uri: 'zvuk/playlist/' + p.id
        };
      });
    });
};

// Пробный GET: всегда resolve, статус и тело — в лог
Zvuk.prototype._restProbe = function (url) {
  var self = this;
  var defer = libQ.defer();
  var req = https.request(url, {
    method: 'GET',
    headers: {
      'X-Auth-Token': self.token || '',
      'Accept': 'application/json, text/plain, */*',
      'Referer': 'https://zvuk.com/',
      'User-Agent': UA
    }
  }, function (res) {
    var chunks = [];
    res.on('data', function (c) { chunks.push(c); });
    res.on('end', function () {
      defer.resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
    });
  });
  req.on('error', function (e) { defer.resolve({ status: 0, body: String(e) }); });
  req.setTimeout(10000, function () { req.destroy(); defer.resolve({ status: 0, body: 'timeout' }); });
  req.end();
  return defer.promise;
};

// Сбор id плейлистов из произвольного JSON
Zvuk.prototype._collectPlaylistIds = function (obj, limit) {
  var out = [];
  var seen = {};
  var walk = function (node, depth) {
    if (out.length >= limit || depth > 6 || node === null || typeof node !== 'object') { return; }
    if (Array.isArray(node)) {
      node.forEach(function (x) { walk(x, depth + 1); });
      return;
    }
    var idv = node.id;
    if (typeof idv === 'number' || /^\d+$/.test(String(idv || ''))) {
      var s = String(idv);
      if (!seen[s] && s.length >= 4) { seen[s] = true; out.push(s); }
    }
    Object.keys(node).forEach(function (k) { walk(node[k], depth + 1); });
  };
  walk(obj, 0);
  return out;
};

// «Мой поток»: пробуем REST-адреса синтезированных плейлистов Звука
Zvuk.prototype._getMyWave = function () {
  var self = this;
  var defer = libQ.defer();
  var paths = ['/api/tiny/synthesis/playlists', '/api/tiny/synthesis-playlists', '/api/tiny/feed'];
  var runNext = function (i) {
    if (i >= paths.length) {
      defer.reject(new Error('Поток: пробные адреса не ответили (подробности в логе)'));
      return;
    }
    var url = 'https://zvuk.com' + paths[i];
    self.logger.info('ZVUK: wave probe ' + url);
    self._restProbe(url).then(function (r) {
      self.logger.info('ZVUK: wave probe status ' + r.status + ' body: ' + String(r.body).slice(0, 400));
      if (r.status !== 200) { runNext(i + 1); return; }
      var data;
      try { data = JSON.parse(r.body); } catch (e) { runNext(i + 1); return; }
      var ids = self._collectPlaylistIds(data, 10);
      self.logger.info('ZVUK: wave probe found ids: ' + ids.join(','));
      if (!ids.length) { runNext(i + 1); return; }
      self._gql(Q_PLAYLIST, 'getPlaylists', { ids: ids })
        .then(function (gdata) {
          var list = (gdata.getPlaylists || [])
            .filter(function (p) { return p && p.title && p.tracks && p.tracks.length; });
          if (!list.length) { runNext(i + 1); return; }
          var items = list.map(function (p) {
            self._plParents[String(p.id)] = 'zvuk/wave';
            return {
              service: 'zvuk', type: 'folder', title: p.title,
              albumart: cover(p), icon: cover(p) ? undefined : 'fa fa-list',
              uri: 'zvuk/playlist/' + p.id
            };
          });
          defer.resolve(items);
        })
        .fail(function (e) { self.logger.error('ZVUK: wave ids fetch failed: ' + e); runNext(i + 1); });
    });
  };
  runNext(0);
  return defer.promise;
};

// ---------- Воспроизведение ----------

// id трека из service-ссылки
Zvuk.prototype._trackIdFromUri = function (uri) {
  if (typeof uri !== 'string') { return null; }
  var m = uri.match(/^zvuk\/track\/(\d+)/);
  return m ? m[1] : null;
};

// Кэшируем метаданные: id → элемент, потоковая ссылка → id
Zvuk.prototype._rememberMeta = function (item) {
  var self = this;
  if (!item) { return; }
  var tid = self._trackIdFromUri(item.uri);
  if (tid) { self._metaCache[tid] = item; }
};

// Превращение service-ссылки в элементы очереди Volumio.
// Одиночный трек, плейлист и «Избранное» поддерживаются напрямую.
Zvuk.prototype.explodeUri = function (uri) {
  var self = this;
  var defer = libQ.defer();

  self.logger.info('ZVUK: explodeUri ' + uri);

  // v0.0.12: прямые ссылки zvuk.com/playlist/<id> и zvuk.com/track/<id>
  var web = self._webLinkToZvukUri(uri);
  if (web) {
    self.logger.info('ZVUK: web link normalized to ' + web);
    uri = web;
  }

  if (self._trackIdFromUri(uri)) {
    var tid = self._trackIdFromUri(uri);
    if (self._metaCache[tid]) {
      defer.resolve([self._metaCache[tid]]);
    } else {
      self._getTracksMeta([tid])
        .then(function (items) {
          if (!items.length) { defer.reject(new Error('Звук: трек не найден')); return; }
          self._rememberMeta(items[0]);
          defer.resolve(items);
        })
        .fail(function (e) { defer.reject(e); });
    }
  } else if (uri === 'zvuk/favorites') {
    self._getLikedTracks()
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve(items);
      })
      .fail(function (e) { defer.reject(e); });
  } else if (uri.indexOf('zvuk/playlist/') === 0) {
    self._getPlaylistTracks(uri.replace('zvuk/playlist/', ''))
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve(items);
      })
      .fail(function (e) { defer.reject(e); });
  } else {
    defer.reject(new Error('ZVUK: не могу воспроизвести ' + uri));
  }

  return defer.promise;
};

// Определение трека для воспроизведения: Volumio передаёт объект трека,
// для совместимости принимаем и индекс очереди (как в версии 0.0.7).
Zvuk.prototype._trackFromCmd = function (cmd) {
  var self = this;
  if (cmd && typeof cmd === 'object' && cmd.uri) { return cmd; }
  var q = self.commandRouter.stateMachine.playQueue;
  if ((typeof cmd === 'number' || typeof cmd === 'string') && q && q[Number(cmd)]) {
    return q[Number(cmd)];
  }
  return null;
};

// clearAddPlayTrack по образцу эталона: stop -> clear -> addid -> addtagid -> play.
// addtagid вшивает название/исполнителя/альбом в очередь mpd, иначе плеер
// мелькает сырой ссылкой потока (streamhq) вместо метаданных.
Zvuk.prototype.clearAddPlayTrack = function (cmd) {
  var self = this;
  var defer = libQ.defer();

  var track = self._trackFromCmd(cmd);
  var trackId = self._trackIdFromUri(track && track.uri);
  if (!trackId) {
    self.logger.error('ZVUK: clearAddPlayTrack: не могу определить трек (cmd: ' +
      (typeof cmd === 'object' ? JSON.stringify(cmd).slice(0, 200) : cmd) + ')');
    self.commandRouter.pushToastMessage('error', 'Звук', 'Не удалось определить трек в очереди');
    defer.reject(new Error('ZVUK: не могу определить трек в очереди'));
    return defer.promise;
  }

  var mpd = self.mpdPlugin || self.commandRouter.pluginManager.getPlugin('music_service', 'mpd');
  if (!mpd || typeof mpd.sendMpdCommand !== 'function') {
    defer.reject(new Error('ZVUK: mpd plugin недоступен, нечем играть поток'));
    return defer.promise;
  }

  self.getStreamUrl(trackId)
    .then(function (url) {
      self.logger.info('ZVUK: playing track ' + trackId + ' (' + url.split('?')[0].split('/').slice(-1)[0] + ')');
      self._rememberMeta(track);
      self._streamToTrack[url] = trackId;

      return mpd.sendMpdCommand('stop', [])
        .then(function () { return mpd.sendMpdCommand('clear', []); })
        .then(function () { return mpd.sendMpdCommand('addid "' + url + '"', []); })
        .then(function (resp) {
          // mpd отвечает { Id: N } (Volumio-обёртка); у исходного ответа — songid в data
          var songid = (resp && resp.Id !== undefined) ? resp.Id :
                       (resp && resp.data && resp.data.songid);
          if (songid === undefined) {
            self.logger.warn('ZVUK: addid без Id в ответе: ' +
              JSON.stringify(resp).slice(0, 200) + ' — играем без тегов');
            return libQ.resolve();
          }
          var cmds = [];
          if (track.title) { cmds.push({ command: 'addtagid', parameters: [songid, 'title', track.title] }); }
          if (track.artist) { cmds.push({ command: 'addtagid', parameters: [songid, 'artist', track.artist] }); }
          if (track.album) { cmds.push({ command: 'addtagid', parameters: [songid, 'album', track.album] }); }
          if (cmds.length) { return mpd.sendMpdCommandArray(cmds); }
          return libQ.resolve();
        })
        .then(function () {
          self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
          return mpd.sendMpdCommand('play', []);
        })
        .then(function () { defer.resolve({}); })
        .fail(function (e) { defer.reject(e); });
    })
    .fail(function (e) {
      self.logger.error('ZVUK: clearAddPlayTrack failed: ' + e);
      self.commandRouter.pushToastMessage('error', 'Звук', 'Не удалось получить ссылку на поток');
      defer.reject(e);
    });

  return defer.promise;
};

// ---------- Управление воспроизведением ----------
// Тонкие обёртки над mpd-контроллером, как в эталоне Яндекс.Музыки:
// сначала consume-режим, затем команда mpd.

Zvuk.prototype.pause = function () {
  var self = this;
  self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
  return self.mpdPlugin.pause();
};

Zvuk.prototype.resume = function () {
  var self = this;
  self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
  return self.mpdPlugin.resume();
};

Zvuk.prototype.stop = function () {
  var self = this;
  self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
  return self.mpdPlugin.stop();
};

Zvuk.prototype.next = function () {
  var self = this;
  self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
  return self.mpdPlugin.next();
};

Zvuk.prototype.previous = function () {
  var self = this;
  self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
  return self.mpdPlugin.previous();
};

Zvuk.prototype.seek = function (timepos) {
  var self = this;
  self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
  return self.mpdPlugin.seek(timepos);
};

// Обогащение состояния: очередь ссылается на service-ссылку или на поток —
// в обоих случаях показываем настоящие название, исполнителя и обложку.
Zvuk.prototype.getState = function () {
  var self = this;
  var state = self.commandRouter.stateMachine.getState();

  var tid = self._trackIdFromUri(state.uri);
  if (!tid && state.uri && state.uri.indexOf('http') === 0) {
    tid = self._streamToTrack[state.uri] || null;
  }

  var meta = tid ? self._metaCache[tid] : null;
  if (meta) {
    state.service = 'zvuk';
    state.trackType = 'mp3';
    if (meta.title) { state.name = meta.title; }
    if (meta.artist) { state.artist = meta.artist; }
    if (meta.album) { state.album = meta.album; }
    if (meta.albumart) { state.albumart = meta.albumart; }
    if (meta.duration) { state.duration = meta.duration; }
    state.uri = 'zvuk/track/' + tid;
  }

  return state;
};

// ---------- Браузинг ----------

Zvuk.prototype.onLibraryChanged = function () {};

Zvuk.prototype.getBrowseSources = function () {
  return [{
    name: 'Звук',
    albumart: '/albumart?sourceicon=music_service/zvuk/icons/zvuk.png',
    uri: 'zvuk',
    plugin_type: 'music_service',
    plugin_name: 'zvuk',
    layout: 'grid'
  }];
};

Zvuk.prototype.handleBrowseUri = function (uri) {
  var self = this;
  var defer = libQ.defer();

  self.logger.info('ZVUK: browse ' + uri);

  if (uri === 'zvuk') {
    defer.resolve({
      navigation: {
        prev: { uri: '' },
        lists: [
          {
            title: 'Звук',
            availableListViews: ['grid', 'list'],
            items: [
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Плейлисты',
                icon: 'fa fa-list',
                uri: 'zvuk/playlists'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Избранное',
                icon: 'fa fa-heart',
                uri: 'zvuk/favorites'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Подборки',
                icon: 'fa fa-star',
                uri: 'zvuk/curated'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Мой поток',
                icon: 'fa fa-rss',
                uri: 'zvuk/wave'
              }
            ]
          }
        ]
      }
    });
  } else if (uri === 'zvuk/favorites') {
    self._getLikedTracks()
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Избранное', availableListViews: ['list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: favorites failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri === 'zvuk/playlists') {
    self._getUserPlaylists()
      .then(function (items) {
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Плейлисты', availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: playlists failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri === 'zvuk/curated') {
    self._getCuratedPlaylists()
      .then(function (items) {
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Подборки', availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: curated failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri === 'zvuk/wave') {
    self._getMyWave()
      .then(function (items) {
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Мой поток', availableListViews: ['list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: wave failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri.indexOf('zvuk/playlist/') === 0) {
    var plId = uri.replace('zvuk/playlist/', '');
    self._getPlaylistTracks(plId)
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve({
          navigation: {
            prev: { uri: self._plParents[plId] || 'zvuk/playlists' },
            lists: [{ title: 'Плейлист', availableListViews: ['list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: playlist ' + plId + ' failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: self._plParents[plId] || 'zvuk/playlists' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else {
    defer.resolve({ navigation: { prev: { uri: 'zvuk' }, lists: [] } });
  }

  return defer.promise;
};

// ---------- Обновления и токен (v0.0.11) ----------

Zvuk.prototype._pushUIConfig = function () {
  var self = this;
  var config = self.getUIConfig();
  config.then(function (conf) {
    self.commandRouter.broadcastMessage('pushUiConfig', conf);
  });
};

Zvuk.prototype.clearToken = function () {
  var self = this;
  try {
    self.config.set('token', '');
    self.token = null;
    self.logger.info('ZVUK: token cleared');
    self.commandRouter.pushToastMessage('success', 'Звук', 'Токен стёрт. Загрузите новый в настройках.');
    self._pushUIConfig();
  } catch (e) {
    self.logger.error('ZVUK: clearToken failed: ' + e);
  }
  return libQ.resolve();
};

Zvuk.prototype._pluginVersion = function () {
  var self = this;
  try {
    var pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch (e) {
    self.logger.error('ZVUK: cannot read package.json: ' + e);
    return '0.0.0';
  }
};

Zvuk.prototype._updatesDescription = function () {
  var self = this;
  var desc = 'Установлена версия ' + self._pluginVersion() + '.';
  if (self._lastCheckedVersion) {
    desc += ' На GitHub: ' + self._lastCheckedVersion + '.';
  } else {
    desc += ' Для проверки нажмите «Проверить обновления».';
  }
  return desc;
};

Zvuk.prototype._compareVersions = function (a, b) {
  var pa = String(a).split('.');
  var pb = String(b).split('.');
  var len = Math.max(pa.length, pb.length);
  for (var i = 0; i < len; i++) {
    var na = parseInt(pa[i] || '0', 10) || 0;
    var nb = parseInt(pb[i] || '0', 10) || 0;
    if (na > nb) { return 1; }
    if (na < nb) { return -1; }
  }
  return 0;
};

// Репозиторий для обновлений: repo_url из настроек, иначе origin гит-клона ~/zvuk-test
Zvuk.prototype._resolveRepo = function () {
  var self = this;
  var defer = libQ.defer();
  var configured = self.config.get('repo_url');
  if (configured && String(configured).indexOf('/') > 0) {
    var clean = String(configured).replace(/\.git$/, '').replace(/^.*github\.com[\/:]/, '');
    defer.resolve(clean);
    return defer.promise;
  }
  exec('git -C /home/volumio/zvuk-test remote get-url origin', { timeout: 5000 }, function (err, stdout) {
    if (err || !stdout) {
      defer.reject(new Error('Репозиторий не найден — укажите repo_url в config.json (формат: владелец/имя)'));
      return;
    }
    var trimmed = String(stdout).trim().replace(/\.git$/, '');
    var m = trimmed.match(/github\.com[\/:]([^\/]+)\/([^\/]+)/);
    if (!m) {
      defer.reject(new Error('Origin не похож на GitHub: ' + trimmed));
      return;
    }
    defer.resolve(m[1] + '/' + m[2]);
  });
  return defer.promise;
};

// Скачивание файла из raw GitHub: сначала ветка main, при неудаче — master
Zvuk.prototype._githubRaw = function (filePath) {
  var self = this;
  return self._resolveRepo().then(function (repo) {
    return self._rawFromBranch(repo, 'main', filePath)
      .fail(function () { return self._rawFromBranch(repo, 'master', filePath); });
  });
};

Zvuk.prototype._rawFromBranch = function (repo, branch, filePath) {
  var self = this;
  var defer = libQ.defer();
  var url = 'https://raw.githubusercontent.com/' + repo + '/' + branch + '/' + filePath;
  var req = https.get(url, { headers: { 'User-Agent': UA } }, function (res) {
    var chunks = [];
    res.on('data', function (c) { chunks.push(c); });
    res.on('end', function () {
      if (res.statusCode === 200) {
        defer.resolve(Buffer.concat(chunks).toString('utf8'));
      } else {
        defer.reject(new Error('HTTP ' + res.statusCode + ' (' + branch + '): ' + filePath));
      }
    });
  });
  req.on('error', function (e) { defer.reject(new Error('Сеть: ' + e.message)); });
  req.setTimeout(15000, function () {
    req.destroy();
    defer.reject(new Error('Таймаут скачивания ' + filePath));
  });
  return defer.promise;
};

Zvuk.prototype.checkForUpdate = function () {
  var self = this;
  var localVersion = self._pluginVersion();
  self.logger.info('ZVUK: checkForUpdate, local ' + localVersion);
  return self._githubRaw('package.json').then(function (pkgText) {
    var remoteVersion;
    try {
      remoteVersion = JSON.parse(pkgText).version || '0.0.0';
    } catch (e) {
      remoteVersion = '0.0.0';
    }
    self._lastCheckedVersion = remoteVersion;
    var cmp = self._compareVersions(remoteVersion, localVersion);
    if (cmp > 0) {
      self.commandRouter.pushToastMessage('success', 'Звук',
        'Доступно обновление: ' + remoteVersion + ' (установлена ' + localVersion + '). Нажмите «Обновить и перезапустить».');
    } else if (cmp === 0) {
      self.commandRouter.pushToastMessage('success', 'Звук', 'Обновлений нет: установлена ' + localVersion + '.');
    } else {
      self.commandRouter.pushToastMessage('success', 'Звук', 'На GitHub ' + remoteVersion + ', локально ' + localVersion + '.');
    }
    self._pushUIConfig();
  }).fail(function (e) {
    self.logger.error('ZVUK: checkForUpdate failed: ' + e);
    self.commandRouter.pushToastMessage('error', 'Звук', 'Не удалось проверить обновления: ' + e.message);
  });
};

Zvuk.prototype.updateAndRestart = function () {
  var self = this;
  var localVersion = self._pluginVersion();
  self.logger.info('ZVUK: updateAndRestart requested, local ' + localVersion);
  return self._githubRaw('package.json').then(function (pkgText) {
    var remoteVersion;
    try {
      remoteVersion = JSON.parse(pkgText).version || '0.0.0';
    } catch (e) {
      throw new Error('GitHub вернул некорректный package.json');
    }
    if (self._compareVersions(remoteVersion, localVersion) <= 0) {
      self.commandRouter.pushToastMessage('success', 'Звук',
        'Обновлений нет: установлена ' + localVersion + ', на GitHub ' + remoteVersion + '.');
      return;
    }
    var files = ['index.js', 'package.json', 'UIConfig.json', 'i18n/strings_en.json', 'i18n/strings_ru.json'];
    var queue = files.slice();
    var fetched = [];

    function nextOne() {
      if (!queue.length) { self._applyUpdate(remoteVersion, fetched); return; }
      var f = queue.shift();
      self._githubRaw(f).then(function (body) {
        fetched.push({ file: f, body: body });
        self.logger.info('ZVUK: update: fetched ' + f);
        nextOne();
      }).fail(function (e) {
        self.logger.info('ZVUK: update: skip ' + f + ' (' + e.message + ')');
        nextOne();
      });
    }
    nextOne();
  }).fail(function (e) {
    self.logger.error('ZVUK: updateAndRestart failed: ' + e);
    self.commandRouter.pushToastMessage('error', 'Звук', 'Обновление не удалось: ' + e.message);
  });
};

Zvuk.prototype._applyUpdate = function (remoteVersion, fetched) {
  var self = this;
  var written = 0;
  fetched.forEach(function (r) {
    var target = path.join(__dirname, r.file);
    try {
      if (fs.existsSync(target)) {
        fs.copyFileSync(target, target + '.bak');
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, r.body);
      written++;
    } catch (e) {
      self.logger.error('ZVUK: update: write failed for ' + r.file + ': ' + e);
    }
  });
  self.logger.info('ZVUK: update: written ' + written + ' files, version ' + remoteVersion);
  if (written === 0) {
    self.commandRouter.pushToastMessage('error', 'Звук', 'Обновление не удалось: не удалось записать файлы.');
    return;
  }
  self.commandRouter.pushToastMessage('success', 'Звук',
    'Обновление до ' + remoteVersion + ' установлено. Перезапуск через 5 секунд...');
  setTimeout(function () {
    exec('sudo systemctl restart volumio', function (err) {
      if (err) { self.logger.error('ZVUK: restart failed: ' + err); }
    });
  }, 5000);
};
