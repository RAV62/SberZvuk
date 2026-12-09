'use strict';

// Звук для Volumio — v0.0.6
// 0.0.6: воспроизведение (explodeUri -> прямая ссылка на поток в mpd),
//        clearAddPlayTrack и getState как страховка,
//        REST-фолбэк получения ссылок на поток.

const fs = require('fs');
const path = require('path');
const https = require('https');
const libQ = require('kew');
const vconf = require('v-conf');

module.exports = Zvuk;

const STREAM_HOST = 'stream.zvuk.com';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// GraphQL-запросы (по мотивам открытых клиентов API Звука)
const Q_USER_TRACKS = 'query userTracks($orderBy: TrackOrderByType, $orderDirection: OrderDirectionType) { collection { tracks(orderBy: $orderBy, orderDirection: $orderDirection) { id collectionItemData { lastModified } } } }';
const Q_TRACKS = 'query getTracks($ids: [ID!]!) { getTracks(ids: $ids) { id title duration explicit artists { id title image { src } } release { id title date type image { src } } } }';
const Q_COLLECTION_PLAYLISTS = 'query getCollection { collection { playlists { id title duration image { src } } } }';
const Q_PLAYLIST = 'query getPlaylists($ids: [ID!]!) { getPlaylists(ids: $ids) { id title duration image { src } tracks { id title duration artists { id title image { src } } release { id title image { src } } } } }';

// Прямые ссылки на поток: у трека stream { mid (128 kbps), high (320 kbps), flac (по подписке) }
const Q_STREAM = 'query getMedia($ids: [ID!]!) { media: getMedia(ids: $ids) { ... on Track { id stream { mid { url path } high { url path } flac { url path } } } } }';
const Q_STREAM_NOFLAC = 'query getMedia($ids: [ID!]!) { media: getMedia(ids: $ids) { ... on Track { id stream { mid { url path } high { url path } } } } }';

function Zvuk(context) {
  var self = this;

  self.context = context;
  self.commandRouter = self.context.coreCommand;
  self.logger = self.context.logger;
  self.configManager = self.context.configManager;

  self.config = new vconf();
  self.token = null;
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

  self.token = self.config.get('token') || null;
  self.logger.info('ZVUK: plugin starting, token set: ' + (self.token ? 'yes' : 'no'));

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
      self.config.set('quality', q);
    }
    self.token = self.config.get('token') || null;
    self.logger.info('ZVUK: options saved, token set: ' + (self.token ? 'yes' : 'no') + ', quality: ' + self.config.get('quality'));

    self.commandRouter.pushToastMessage('success', 'Звук',
      'Настройки сохранены, токен: ' + (self.token ? 'задан' : 'не задан'));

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
    artist: artistsStr(t),
    album: rel.title || '',
    albumart: art,
    icon: art ? undefined : 'fa fa-music',
    uri: 'zvuk/track/' + t.id,
    duration: t.duration || 0
  };
}

// ---------- Объекты треков (для браузинга и воспроизведения) ----------

Zvuk.prototype._getLikedTrackObjects = function () {
  var self = this;
  return self._gql(Q_USER_TRACKS, 'userTracks', { orderBy: 'dateAdded', orderDirection: 'desc' })
    .then(function (data) {
      var rows = ((data.collection || {}).tracks) || [];
      var order = {};
      var ids = [];
      rows.forEach(function (r, i) {
        if (r.id !== null && r.id !== undefined) {
          var sid = String(r.id);
          if (order[sid] === undefined) {
            order[sid] = i;
            ids.push(sid);
          }
        }
      });
      if (!ids.length) { return []; }
      return self._gql(Q_TRACKS, 'getTracks', { ids: ids }).then(function (d2) {
        var byId = {};
        ((d2.getTracks) || []).forEach(function (t) {
          if (t && t.id !== null && t.id !== undefined) { byId[String(t.id)] = t; }
        });
        return ids.map(function (id) { return byId[id]; }).filter(function (t) { return t; });
      });
    });
};

Zvuk.prototype._getPlaylistTrackObjects = function (playlistId) {
  var self = this;
  return self._gql(Q_PLAYLIST, 'getPlaylists', { ids: [String(playlistId)] })
    .then(function (data) {
      var p = (data.getPlaylists || [])[0] || {};
      return (p.tracks || []).filter(function (t) { return t && t.id !== null && t.id !== undefined; });
    });
};

// ---------- Ссылки на поток ----------

Zvuk.prototype._buildStreamUrl = function (u) {
  if (!u) { return null; }
  var url = u.url || u.path || '';
  if (!url) { return null; }
  if (url.indexOf('http') === 0) { return url; }
  return 'https://' + STREAM_HOST + (url.charAt(0) === '/' ? '' : '/') + url;
};

Zvuk.prototype._pickStream = function (stream) {
  var self = this;
  var q = self.config.get('quality') || 'high';
  if (q === 'low') { q = 'mid'; }
  var order;
  if (q === 'flac') { order = ['flac', 'high', 'mid']; }
  else if (q === 'mid') { order = ['mid', 'high']; }
  else { order = ['high', 'mid', 'flac']; }
  for (var i = 0; i < order.length; i++) {
    var url = self._buildStreamUrl((stream || {})[order[i]]);
    if (url) { return { url: url, quality: order[i] }; }
  }
  return null;
};

Zvuk.prototype._streamMapFromMedia = function (data) {
  var self = this;
  var map = {};
  ((data || {}).media || []).forEach(function (m) {
    if (!m || m.id === null || m.id === undefined) { return; }
    var picked = self._pickStream(m.stream);
    if (picked) { map[String(m.id)] = picked; }
  });
  return map;
};

// Ссылки на поток через GraphQL (getMedia)
Zvuk.prototype._gqlStreamMap = function (ids, query) {
  var self = this;
  return self._gql(query, 'getMedia', { ids: ids })
    .then(function (data) { return self._streamMapFromMedia(data); });
};

// Фолбэк: прямая ссылка через REST-эндпоинт Звука
Zvuk.prototype._restStreamMap = function (ids) {
  var self = this;
  var defer = libQ.defer();

  var req = https.request({
    hostname: 'zvuk.com',
    path: '/api/tiny/tracks?ids=' + ids.join(','),
    method: 'GET',
    headers: {
      'X-Auth-Token': self.token,
      'Accept': 'application/json, text/plain, */*',
      'Referer': 'https://zvuk.com/',
      'Origin': 'https://zvuk.com',
      'User-Agent': UA
    }
  }, function (res) {
    var chunks = [];
    res.on('data', function (c) { chunks.push(c); });
    res.on('end', function () {
      try {
        var data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        var list = Array.isArray(data) ? data : (data.tracks || []);
        var map = {};
        list.forEach(function (t) {
          if (!t || t.id === undefined || !t.stream) { return; }
          var s = String(t.stream);
          var url = s;
          if (url.indexOf('http') !== 0) {
            url = 'https://' + STREAM_HOST + (url.charAt(0) === '/' ? '' : '/') + url;
          }
          var quality = 'mid';
          if (s.indexOf('quality=flac') !== -1) { quality = 'flac'; }
          else if (s.indexOf('quality=high') !== -1) { quality = 'high'; }
          map[String(t.id)] = { url: url, quality: quality };
        });
        defer.resolve(map);
      } catch (e) {
        defer.resolve({});
      }
    });
  });
  req.on('error', function () { defer.resolve({}); });
  req.setTimeout(15000, function () { req.destroy(); defer.resolve({}); });
  req.end();

  return defer.promise;
};

Zvuk.prototype._getStreamMap = function (ids) {
  var self = this;
  if (!ids || !ids.length) { return libQ.resolve({}); }
  return self._gqlStreamMap(ids, Q_STREAM)
    .then(function (map) { return map; })
    .fail(function (e) {
      self.logger.info('ZVUK: stream query with flac failed (' + e + '), retrying without flac');
      return self._gqlStreamMap(ids, Q_STREAM_NOFLAC)
        .fail(function (e2) {
          self.logger.info('ZVUK: stream query failed (' + e2 + '), trying REST fallback');
          return self._restStreamMap(ids);
        });
    });
};

// ---------- Сборка элементов очереди ----------

Zvuk.prototype._trackToQueueItem = function (t, stream) {
  var rel = t.release || {};
  var art = cover(rel);
  if (!art && t.artists) {
    for (var i = 0; i < t.artists.length; i++) {
      art = cover(t.artists[i]);
      if (art) { break; }
    }
  }
  if (!stream) { return null; }

  return {
    service: 'mpd',
    type: 'song',
    trackType: (stream.quality === 'flac') ? 'flac' : 'mp3',
    title: t.title,
    name: t.title,
    artist: artistsStr(t),
    album: rel.title || '',
    albumart: art,
    uri: stream.url,
    duration: t.duration || 0,
    bitrate: (stream.quality === 'mid') ? '128' : '320'
  };
};

// Полные данные по трекам: метаданные + ссылки на поток, порядок сохраняется
Zvuk.prototype._resolveTracks = function (ids) {
  var self = this;
  if (!ids || !ids.length) { return libQ.resolve([]); }
  return self._gql(Q_TRACKS, 'getTracks', { ids: ids })
    .then(function (data) {
      var byId = {};
      ((data.getTracks) || []).forEach(function (t) {
        if (t && t.id !== null && t.id !== undefined) { byId[String(t.id)] = t; }
      });
      var ordered = ids.map(function (id) { return byId[String(id)]; }).filter(function (t) { return t; });
      return self._getStreamMap(ordered.map(function (t) { return String(t.id); }))
        .then(function (streamMap) {
          var items = [];
          ordered.forEach(function (t) {
            var item = self._trackToQueueItem(t, streamMap[String(t.id)]);
            if (item) { items.push(item); }
          });
          if (items.length < ordered.length) {
            self.logger.warn('ZVUK: resolved ' + items.length + ' of ' + ordered.length + ' tracks (stream missing for rest)');
          }
          return items;
        });
    });
};

// ---------- Воспроизведение ----------

// Volumio вызывает этот метод, когда в очередь попадает uri вида zvuk/track/...
// или zvuk/playlist/... Возвращаем треки с прямыми ссылками на поток (service: mpd)
// — дальше звук играет сам mpd.
Zvuk.prototype.explodeUri = function (uri) {
  var self = this;
  var defer = libQ.defer();

  self.logger.info('ZVUK: explode ' + uri);

  var finish = function (promise) {
    promise
      .then(function (items) { defer.resolve(items); })
      .fail(function (e) {
        self.logger.error('ZVUK: explode failed: ' + e);
        defer.resolve([]);
      });
  };

  if (uri.indexOf('zvuk/track/') === 0) {
    finish(self._resolveTracks([uri.replace('zvuk/track/', '')]));
  } else if (uri.indexOf('zvuk/playlist/') === 0) {
    var plId = uri.replace('zvuk/playlist/', '');
    finish(
      self._getPlaylistTrackObjects(plId).then(function (tracks) {
        var ids = tracks.map(function (t) { return String(t.id); });
        return self._resolveTracks(ids);
      })
    );
  } else if (uri === 'zvuk/favorites') {
    finish(
      self._getLikedTrackObjects().then(function (tracks) {
        var ids = tracks.map(function (t) { return String(t.id); });
        return self._resolveTracks(ids);
      })
    );
  } else {
    defer.resolve([]);
  }

  return defer.promise;
};

// Страховка: если Volumio всё же вызовет воспроизведение на плагине,
// передаём трек с прямой ссылкой в mpd.
Zvuk.prototype.clearAddPlayTrack = function (track) {
  var self = this;
  var defer = libQ.defer();

  var uri = (track || {}).uri || '';
  self.logger.info('ZVUK: clearAddPlayTrack ' + uri);

  var playInMpd = function (item) {
    try {
      self.commandRouter.executeOnPlugin('music_service', 'mpd', 'clearAddPlayTrack', item);
      defer.resolve({});
    } catch (e) {
      defer.reject(new Error('ZVUK: mpd handoff failed: ' + e));
    }
  };

  if (uri.indexOf('zvuk/track/') === 0) {
    self._resolveTracks([uri.replace('zvuk/track/', '')])
      .then(function (items) {
        if (items.length) { playInMpd(items[0]); }
        else { defer.reject(new Error('ZVUK: поток недоступен')); }
      })
      .fail(function (e) { defer.reject(new Error('ZVUK: ' + e)); });
  } else if (uri.indexOf('http') === 0) {
    playInMpd(track);
  } else {
    defer.resolve({});
  }

  return defer.promise;
};

Zvuk.prototype.getState = function () {
  var self = this;
  if (self.state) { return self.state; }
  return {
    status: 'stop',
    service: 'zvuk',
    position: 0,
    seek: 0,
    duration: 0,
    randomly: false,
    repeat: false,
    repeatSingle: false,
    volume: null,
    mute: false
  };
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
              }
            ]
          }
        ]
      }
    });
  } else if (uri === 'zvuk/favorites') {
    self._getLikedTrackObjects()
      .then(function (tracks) {
        var items = tracks.map(trackToItem).filter(function (x) { return x; });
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
    self._gql(Q_COLLECTION_PLAYLISTS, 'getCollection', {})
      .then(function (data) {
        var list = ((data.collection || {}).playlists) || [];
        var items = list.filter(function (p) { return p && p.id !== null && p.title; }).map(function (p) {
          return {
            service: 'zvuk',
            type: 'folder',
            title: p.title,
            albumart: cover(p),
            icon: cover(p) ? undefined : 'fa fa-list',
            uri: 'zvuk/playlist/' + p.id
          };
        });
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
  } else if (uri.indexOf('zvuk/playlist/') === 0) {
    var plId = uri.replace('zvuk/playlist/', '');
    self._getPlaylistTrackObjects(plId)
      .then(function (tracks) {
        var items = tracks.map(trackToItem).filter(function (x) { return x; });
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/playlists' },
            lists: [{ title: 'Плейлист', availableListViews: ['list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: playlist ' + plId + ' failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/playlists' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else {
    defer.resolve({ navigation: { prev: { uri: 'zvuk' }, lists: [] } });
  }

  return defer.promise;
};
