'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const libQ = require('kew');
const vconf = require('v-conf');

module.exports = Zvuk;

const GQL_URL = 'https://zvuk.com/api/v1/graphql';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// GraphQL-запросы (по мотивам открытых клиентов API Звука)
const Q_USER_TRACKS = 'query userTracks($orderBy: TrackOrderByType, $orderDirection: OrderDirectionType) { collection { tracks(orderBy: $orderBy, orderDirection: $orderDirection) { id collectionItemData { lastModified } } } }';
const Q_TRACKS = 'query getTracks($ids: [ID!]!) { getTracks(ids: $ids) { id title duration explicit artists { id title image { src } } release { id title date type image { src } } } }';
const Q_COLLECTION_PLAYLISTS = 'query getCollection { collection { playlists { id title duration image { src } } } }';
const Q_PLAYLIST = 'query getPlaylists($ids: [ID!]!) { getPlaylists(ids: $ids) { id title duration image { src } artists { id title } tracks { id title duration artists { id title image { src } } release { id title image { src } } } } }';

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
    self.logger.info('ZVUK: options saved, token set: ' + (self.token ? 'yes' : 'no'));

    // Тост: подтверждение сохранения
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
      return self._gql(Q_TRACKS, 'getTracks', { ids: ids }).then(function (d2) {
        var items = (d2.getTracks || []).map(trackToItem).filter(function (x) { return x; });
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
    self._getLikedTracks()
      .then(function (items) {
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
  } else if (uri.indexOf('zvuk/playlist/') === 0) {
    var plId = uri.replace('zvuk/playlist/', '');
    self._getPlaylistTracks(plId)
      .then(function (items) {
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
