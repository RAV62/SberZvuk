'use strict';

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

const API_HOST = 'zvuk.com';
const API_PATH = '/api/v1/graphql';
const STREAM_PATH = '/api/v1/stream';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CONFIG_DIR = '/data/configuration/music_service/zvuk';
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

const DEFAULT_CURATED =
  'Главное https://zvuk.com/playlist/1124972\n' +
  'На позитиве https://zvuk.com/playlist/7858021';

module.exports = ZvukPlugin;

function ZvukPlugin(context) {
  this.context = context;
  this.commandRouter = this.context.coreCommand;
  this.logger = this.context.logger;
  this.config = {};
  this.token = null;
  this.queue = [];
  this.currentIdx = -1;
  this.currentMeta = null;
  this.curatedCache = null;
  this.artistsCache = null;
  this.playlistsCache = null;
}

ZvukPlugin.prototype.onVolumioStart = function () {
  const configFile = this.commandRouter.pluginManager.getConfigurationFile(this.context, 'config.json');
  if (configFile && fs.existsSync(configFile)) {
    try { this.config = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) { this.config = {}; }
  } else {
    this.config = {};
  }
  this.token = this.extractToken(this.config.token);
  this.logger.info('ZVUK: plugin started, token ' + (this.token ? 'present' : 'MISSING'));
  return Promise.resolve();
};

ZvukPlugin.prototype.onStart = function () {
  if (!this.token) this.token = this.extractToken(this.config.token);
  return Promise.resolve();
};

ZvukPlugin.prototype.onStop = function () {
  return this.stop().then(function () { return Promise.resolve(); });
};

ZvukPlugin.prototype.onUninstall = function () { return Promise.resolve(); };
ZvukPlugin.prototype.getUIConfig = function () {
  return Promise.resolve({
    token: { value: this.token ? this.token : '' },
    curated: { value: this.getConfigValue('curated', DEFAULT_CURATED) }
  });
};
ZvukPlugin.prototype.setConfig = function (data) {
  if (data && data.token) this.config.token = data.token.value !== undefined ? data.token.value : data.token;
  if (data && data.curated) this.config.curated = data.curated.value !== undefined ? data.curated.value : data.curated;
  this.saveConfig();
  this.token = this.extractToken(this.config.token);
  this.curatedCache = null;
  this.playlistsCache = null;
  this.artistsCache = null;
  return Promise.resolve();
};
ZvukPlugin.prototype.getConfigurationFiles = function () { return ['config.json']; };

ZvukPlugin.prototype.getConfigValue = function (key, def) {
  const v = this.config ? this.config[key] : undefined;
  if (v === undefined || v === null) return def;
  if (typeof v === 'object' && (v.value !== undefined)) return v.value;
  return v;
};

ZvukPlugin.prototype.saveConfig = function () {
  try {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(this.config, null, 2));
  } catch (e) {
    this.logger.error('ZVUK: cannot save config: ' + e.message);
  }
};

ZvukPlugin.prototype.extractToken = function (raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && raw.value) return String(raw.value).trim();
  return String(raw).trim();
};

// ---------- network ----------

ZvukPlugin.prototype.requestJson = function (options, body) {
  const self = this;
  return new Promise(function (resolve) {
    const req = https.request(options, function (res) {
      let b = '';
      res.on('data', function (c) { b += c; });
      res.on('end', function () {
        try { resolve({ code: res.statusCode, json: JSON.parse(b) }); }
        catch (e) { resolve({ code: res.statusCode, raw: b.slice(0, 200) }); }
      });
    });
    req.on('error', function (e) { self.logger.error('ZVUK: request error: ' + e.message); resolve({ code: 0, raw: e.message }); });
    if (body) req.end(body); else req.end();
  });
};

ZvukPlugin.prototype.gql = function (query) {
  const body = JSON.stringify({ query: query, variables: {} });
  return this.requestJson({
    hostname: API_HOST, path: API_PATH, method: 'POST', headers: {
      'X-Auth-Token': this.token, 'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*',
      'Referer': 'https://zvuk.com/', 'Origin': 'https://zvuk.com',
      'User-Agent': UA, 'Content-Length': Buffer.byteLength(body)
    }
  }, body).then(function (r) {
    if (r.json && r.json.errors) throw new Error(JSON.stringify(r.json.errors).slice(0, 300));
    if (r.json) return r.json.data;
    throw new Error('HTTP ' + r.code + ' ' + (r.raw || '').slice(0, 100));
  });
};

ZvukPlugin.prototype.getStreamUrl = function (trackId) {
  const self = this;
  return this.requestJson({
    hostname: API_HOST, path: STREAM_PATH + '?id=' + trackId, method: 'GET', headers: {
      'X-Auth-Token': this.token, 'Accept': '*/*',
      'Referer': 'https://zvuk.com/', 'User-Agent': UA
    }
  }).then(function (r) {
    const j = r.json;
    if (j && j.data && j.data.url) return j.data.url;
    if (j && j.url) return j.url;
    if (j && j.stream_url) return j.stream_url;
    self.logger.error('ZVUK: stream answer unexpected: ' + JSON.stringify(j).slice(0, 200));
    throw new Error('no stream url');
  });
};

// ---------- data ----------

ZvukPlugin.prototype.getTracksMeta = function (ids) {
  const self = this;
  if (!ids || !ids.length) return Promise.resolve({});
  const list = ids.slice(0, 200).map(function (id) { return '"' + id + '"'; }).join(',');
  const full = 'query T { getTracks(ids: [' + list + ']) { id title duration artists { id title } album { id title } image { src } } }';
  const minimal = 'query T { getTracks(ids: [' + list + ']) { id title } }';
  return this.gql(full).then(function (data) {
    const map = {};
    (data.getTracks || []).forEach(function (t) {
      map[t.id] = {
        id: t.id, title: t.title,
        duration: t.duration || 0,
        artist: (t.artists && t.artists.length) ? t.artists.map(function (a) { return a.title; }).join(', ') : '',
        album: t.album ? t.album.title : '',
        art: t.image && t.image.src ? t.image.src.replace('{size}', '300x300') : null
      };
    });
    return map;
  }).catch(function () {
    return self.gql(minimal).then(function (data) {
      const map = {};
      (data.getTracks || []).forEach(function (t) {
        map[t.id] = { id: t.id, title: t.title, duration: 0, artist: '', album: '', art: null };
      });
      return map;
    });
  });
};

ZvukPlugin.prototype.getPlaylist = function (id) {
  const q = 'query P { getPlaylists(ids: ["' + id + '"]) { id title tracks { id } } }';
  return this.gql(q).then(function (data) {
    const p = (data.getPlaylists || [])[0];
    if (!p) throw new Error('playlist not found: ' + id);
    return { id: p.id, title: p.title || 'Плейлист ' + id, trackIds: (p.tracks || []).map(function (t) { return t.id; }) };
  });
};

ZvukPlugin.prototype.getSynth = function (id) {
  const q = 'query S { synthesisPlaylist(ids: ["' + id + '"]) { id tracks { id } } }';
  return this.gql(q).then(function (data) {
    const p = (data.synthesisPlaylist || [])[0];
    if (!p || !(p.tracks || []).length) throw new Error('synth empty: ' + id);
    return { id: id, title: 'Поток ' + id, trackIds: p.tracks.map(function (t) { return t.id; }) };
  });
};

ZvukPlugin.prototype.getCollectionPlaylists = function () {
  const q = 'query C { collection { playlists { id title } } }';
  return this.gql(q).then(function (data) {
    return (data.collection && data.collection.playlists) || [];
  });
};

ZvukPlugin.prototype.getCollectionArtists = function () {
  const q = 'query CA { collection { artists { id title } } }';
  return this.gql(q).then(function (data) {
    return (data.collection && data.collection.artists) || [];
  });
};

ZvukPlugin.prototype.getArtistReleases = function (id) {
  const q = 'query AR { getArtists(ids: ["' + id + '"]) { id title releases { id title } } }';
  return this.gql(q).then(function (data) {
    const a = (data.getArtists || [])[0];
    if (!a) throw new Error('artist not found: ' + id);
    return { title: a.title, releases: a.releases || [] };
  });
};

ZvukPlugin.prototype.getReleaseTracks = function (id) {
  const self = this;
  const q = 'query R { getReleases(ids: ["' + id + '"]) { id title tracks { id } } }';
  return this.gql(q).then(function (data) {
    const r = (data.getReleases || [])[0];
    if (!r) throw new Error('release not found: ' + id);
    return { title: r.title, trackIds: (r.tracks || []).map(function (t) { return t.id; }) };
  }).catch(function (err) {
    // если поле tracks не принято схемой — пробуем без него
    return self.gql('query R2 { getReleases(ids: ["' + id + '"]) { id title } }').then(function (data) {
      const r = (data.getReleases || [])[0];
      if (!r) throw err;
      return { title: r.title, trackIds: [] };
    });
  });
};

ZvukPlugin.prototype.parseCurated = function () {
  const raw = String(this.getConfigValue('curated', DEFAULT_CURATED));
  const lines = raw.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const m = line.match(/(https?:\/\/\S+)/);
    const name = line.replace(/(https?:\/\/\S+)/g, '').trim();
    if (!m) continue;
    const url = m[1];
    let pm = url.match(/zvuk\.com\/playlist\/(\d+)/);
    if (pm) { out.push({ kind: 'playlist', id: pm[1], name: name || null }); continue; }
    let am = url.match(/zvuk\.com\/artist\/(\d+)/);
    if (am) { out.push({ kind: 'artist', id: am[1], name: name || null }); continue; }
  }
  return out;
};

// ---------- browse ----------

ZvukPlugin.prototype.browseBrowse = function () {
  const items = [
    {
      type: 'folder', service: 'zvuk', uri: 'zvuk/mystream',
      title: 'Мой поток', icon: 'fa fa-star-o',
      subtitle: 'Персональный поток: в работе'
    },
    {
      type: 'folder', service: 'zvuk', uri: 'zvuk/curated',
      title: 'Подборки', icon: 'fa fa-list-alt',
      subtitle: 'Потоки и ссылки из настроек'
    },
    {
      type: 'folder', service: 'zvuk', uri: 'zvuk/playlists',
      title: 'Плейлисты', icon: 'fa fa-heart',
      subtitle: 'Коллекция Звука — синхронно с приложением'
    },
    {
      type: 'folder', service: 'zvuk', uri: 'zvuk/artists',
      title: 'Артисты', icon: 'fa fa-user',
      subtitle: 'Подписки из коллекции Звука'
    }
  ];
  return Promise.resolve({
    navigation: {
      prev: undefined,
      lists: [{ title: 'Звук', availableListViews: ['list'], items: items }]
    }
  });
};

ZvukPlugin.prototype.browseMyStream = function () {
  const items = [{
    type: 'song', service: 'zvuk', uri: '',
    title: 'Мой поток',
    subtitle: 'Персональный поток строится по вашей истории. Ветка появится в ближайшей сборке — я добираю корень wave.',
    icon: 'fa fa-star-o', albumart: undefined
  }];
  return Promise.resolve({
    navigation: { prev: { uri: 'zvuk' }, lists: [{ title: 'Мой поток', availableListViews: ['list'], items: items }] }
  });
};

ZvukPlugin.prototype.browseCurated = function () {
  const self = this;
  const curated = this.parseCurated();
  const promises = [];

  // синтез-потоки: id 1..6, каждый отдельным запросом
  for (let i = 1; i <= 6; i++) {
    (function (n) {
      promises.push(self.getSynth(String(n)).then(function (s) {
        return { kind: 'synth', id: s.id, name: s.title, trackIds: s.trackIds, found: true };
      }).catch(function () { return { found: false }; }));
    })(i);
  }
  // ссылки из настроек
  curated.forEach(function (c) {
    if (c.kind === 'playlist') {
      promises.push(self.getPlaylist(c.id).then(function (p) {
        return { kind: 'playlist', id: c.id, name: c.name || p.title, trackIds: p.trackIds, found: true };
      }).catch(function () { return { found: false }; }));
    } else if (c.kind === 'artist') {
      promises.push(self.getArtistReleases(c.id).then(function (a) {
        return { kind: 'artist', id: c.id, name: c.name || a.title, releases: a.releases, found: true };
      }).catch(function () { return { found: false }; }));
    }
  });

  return Promise.all(promises).then(function (results) {
    const live = results.filter(function (r) { return r.found; });
    // кэш: треки синтез-потоков и плейлистов уже в руках
    const cache = {};
    live.forEach(function (r) {
      if (r.trackIds) cache[(r.kind === 'synth' ? 'zvuk/synth/' : 'zvuk/playlist/') + r.id] = r.trackIds;
    });
    self.curatedCache = cache;

    const items = live.map(function (r) {
      const uri = (r.kind === 'synth' ? 'zvuk/synth/' : r.kind === 'playlist' ? 'zvuk/playlist/' : 'zvuk/artist/') + r.id;
      const item = { type: 'folder', service: 'zvuk', uri: uri, title: r.name, icon: 'fa fa-list-alt' };
      if (r.kind === 'artist') item.subtitle = r.releases.length + ' релизов';
      return item;
    });
    return {
      navigation: {
        prev: { uri: 'zvuk' },
        lists: [{ title: 'Подборки', availableListViews: ['list'], items: items }]
      }
    };
  });
};

ZvukPlugin.prototype.browsePlaylists = function () {
  const self = this;
  return this.getCollectionPlaylists().then(function (pl) {
    self.playlistsCache = pl;
    if (!pl.length) {
      return {
        navigation: {
          prev: { uri: 'zvuk' },
          lists: [{ title: 'Плейлисты', availableListViews: ['list'], items: [{
            type: 'song', service: 'zvuk', uri: '', title: 'Коллекция пуста',
            subtitle: 'Добавьте плейлист в избранное в приложении Звука — он появится здесь',
            icon: 'fa fa-heart-o' }] }]
        }
      };
    }
    const items = pl.map(function (p) {
      return { type: 'folder', service: 'zvuk', uri: 'zvuk/playlist/' + p.id, title: p.title, icon: 'fa fa-heart' };
    });
    return {
      navigation: { prev: { uri: 'zvuk' }, lists: [{ title: 'Плейлисты', availableListViews: ['list'], items: items }] }
    };
  }).catch(function (err) {
    self.logger.error('ZVUK: collection playlists error: ' + err.message);
    return self.navigationError('Плейлисты', 'zvuk');
  });
};

ZvukPlugin.prototype.browseArtists = function () {
  const self = this;
  return this.getCollectionArtists().then(function (arts) {
    self.artistsCache = arts;
    if (!arts.length) {
      return {
        navigation: {
          prev: { uri: 'zvuk' },
          lists: [{ title: 'Артисты', availableListViews: ['list'], items: [{
            type: 'song', service: 'zvuk', uri: '', title: 'Подписок пока нет',
            subtitle: 'Нажмите «Подписаться» на странице артиста в приложении Звука — он появится здесь',
            icon: 'fa fa-user-o' }] }]
        }
      };
    }
    const items = arts.map(function (a) {
      return { type: 'folder', service: 'zvuk', uri: 'zvuk/artist/' + a.id, title: a.title, icon: 'fa fa-user' };
    });
    return {
      navigation: { prev: { uri: 'zvuk' }, lists: [{ title: 'Артисты', availableListViews: ['list'], items: items }] }
    };
  }).catch(function (err) {
    self.logger.error('ZVUK: collection artists error: ' + err.message);
    return self.navigationError('Артисты', 'zvuk');
  });
};

ZvukPlugin.prototype.browseArtist = function (id) {
  const self = this;
  return this.getArtistReleases(id).then(function (a) {
    const items = a.releases.map(function (r) {
      return { type: 'folder', service: 'zvuk', uri: 'zvuk/release/' + r.id, title: r.title, icon: 'fa fa-compact-disc' };
    });
    return {
      navigation: {
        prev: { uri: 'zvuk/artists' },
        lists: [{ title: a.title, availableListViews: ['list'], items: items }]
      }
    };
  }).catch(function (err) {
    self.logger.error('ZVUK: artist error: ' + err.message);
    return self.navigationError('Артист', 'zvuk/artists');
  });
};

ZvukPlugin.prototype.browseRelease = function (id) {
  const self = this;
  return this.getReleaseTracks(id).then(function (r) {
    return self.buildTrackList(r.trackIds, r.title, 'zvuk/artists');
  });
};

ZvukPlugin.prototype.buildTrackList = function (trackIds, title, prevUri) {
  const self = this;
  if (!trackIds.length) {
    return Promise.resolve({
      navigation: {
        prev: { uri: prevUri },
        lists: [{ title: title, availableListViews: ['list'], items: [] }]
      }
    });
  }
  return this.getTracksMeta(trackIds).then(function (meta) {
    const items = trackIds.map(function (tid) {
      const m = meta[tid] || { title: 'Трек ' + tid, artist: '', album: '', art: null };
      const it = {
        type: 'song', service: 'zvuk', uri: 'zvuk/track/' + tid,
        title: m.title, name: m.title, duration: m.duration,
        artist: m.artist, album: m.album,
        albumart: m.art || undefined, icon: m.art ? undefined : 'fa fa-music'
      };
      return it;
    });
    return {
      navigation: {
        prev: { uri: prevUri },
        lists: [{ title: title, availableListViews: ['list'], items: items }]
      }
    };
  });
};

ZvukPlugin.prototype.openTrackIds = function (uri, title, prevUri) {
  const self = this;
  const ids = (this.curatedCache && this.curatedCache[uri]) || null;
  if (ids) return this.buildTrackList(ids, title, prevUri);
  const parts = uri.split('/');
  const kind = parts[1], id = parts[2];
  let p;
  if (kind === 'playlist') p = this.getPlaylist(id).then(function (r) { return self.buildTrackList(r.trackIds, title || r.title, 'zvuk/curated'); });
  else if (kind === 'synth') p = this.getSynth(id).then(function (r) { return self.buildTrackList(r.trackIds, title || r.title, 'zvuk/curated'); });
  else return Promise.resolve(self.navigationError('Поток', prevUri || 'zvuk'));
  return p.catch(function (err) {
    self.logger.error('ZVUK: open list error: ' + err.message);
    return self.navigationError('Поток', prevUri || 'zvuk');
  });
};

ZvukPlugin.prototype.navigationError = function (title, prevUri) {
  return {
    navigation: {
      prev: { uri: prevUri },
      lists: [{ title: title, availableListViews: ['list'], items: [{
        type: 'song', service: 'zvuk', uri: '', title: 'Ошибка загрузки',
        subtitle: 'Проверьте токен и сеть, затем зайдите в раздел ещё раз', icon: 'fa fa-exclamation-triangle' }] }]
    }
  };
};

ZvukPlugin.prototype.handleBrowseUri = function (uri) {
  if (uri === 'zvuk' || uri === 'zvuk/') return this.browseBrowse();
  if (uri === 'zvuk/mystream') return this.browseMyStream();
  if (uri === 'zvuk/curated') return this.browseCurated();
  if (uri === 'zvuk/playlists') return this.browsePlaylists();
  if (uri === 'zvuk/artists') return this.browseArtists();
  if (uri.indexOf('zvuk/artist/') === 0) return this.browseArtist(uri.split('/')[2]);
  if (uri.indexOf('zvuk/release/') === 0) return this.browseRelease(uri.split('/')[2]);
  if (uri.indexOf('zvuk/playlist/') === 0) return this.openTrackIds(uri, null, 'zvuk/curated');
  if (uri.indexOf('zvuk/synth/') === 0) return this.openTrackIds(uri, null, 'zvuk/curated');
  return Promise.resolve(this.navigationError('Звук', 'zvuk'));
};

ZvukPlugin.prototype.handleListUri = function (uri) {
  if (uri.indexOf('zvuk/') === 0) return this.handleBrowseUri(uri);
  return null;
};

// ---------- playback ----------

ZvukPlugin.prototype.getQueueIdsFromItems = function (items) {
  const ids = [];
  for (let i = 0; i < items.length; i++) {
    const m = (items[i].uri || '').match(/zvuk\/track\/(\d+)/);
    if (m) ids.push(m[1]);
  }
  return ids;
};

ZvukPlugin.prototype.play = function (data) {
  const self = this;
  let uri = data && data.uri ? data.uri : '';
  if (!uri) return this.stop();
  // если запустили трек прямо из навигации — очередь берём из предыдущего просмотренного списка
  const tm = uri.match(/zvuk\/track\/(\d+)/);
  if (tm) {
    if (!this.queue.length) this.queue = this.lastViewedTrackIds || [tm[1]];
    const idx = this.queue.indexOf(tm[1]);
    this.currentIdx = idx >= 0 ? idx : 0;
    return this.pushSong(this.queue[this.currentIdx], this.currentIdx);
  }
  // запустили папку (плейлист/поток) — строим очередь из треков
  let promise;
  if (uri.indexOf('zvuk/playlist/') === 0) promise = this.getPlaylist(uri.split('/')[2]).then(function (r) { return { title: r.title, ids: r.trackIds }; });
  else if (uri.indexOf('zvuk/synth/') === 0) promise = this.getSynth(uri.split('/')[2]).then(function (r) { return { title: r.title, ids: r.trackIds }; });
  else if (uri.indexOf('zvuk/release/') === 0) promise = this.getReleaseTracks(uri.split('/')[2]).then(function (r) { return { title: r.title, ids: r.trackIds }; });
  else if (uri.indexOf('zvuk/artist/') === 0) {
    // играем все релизы артиста по порядку
    promise = this.getArtistReleases(uri.split('/')[2]).then(function (a) {
      const relIds = a.releases.map(function (r) { return r.id; });
      const q = 'query RA { getReleases(ids: [' + relIds.slice(0, 50).map(function (x) { return '"' + x + '"'; }).join(',') + ']) { id tracks { id } } }';
      return self.gql(q).then(function (d) {
        const ids = [];
        (d.getReleases || []).forEach(function (r) { (r.tracks || []).forEach(function (t) { ids.push(t.id); }); });
        return { title: a.title, ids: ids };
      });
    });
  } else return Promise.resolve();

  return promise.then(function (r) {
    self.queue = r.ids;
    self.lastViewedTrackIds = r.ids;
    self.currentIdx = 0;
    self.toast(r.title + ': ' + r.ids.length + ' треков');
    return self.pushSong(self.queue[0], 0);
  }).catch(function (err) {
    self.logger.error('ZVUK: play error: ' + err.message);
    self.toast('Не удалось запустить поток');
    return Promise.resolve();
  });
};

ZvukPlugin.prototype.pushSong = function (trackId, idx) {
  const self = this;
  return this.getTracksMeta([trackId]).then(function (meta) {
    const m = meta[trackId] || { title: 'Трек ' + trackId };
    return self.getStreamUrl(trackId).then(function (url) {
      return new Promise(function (resolve) {
        self.coreCommand.mpdCommand('clear', []);
        self.coreCommand.mpdCommand('add', [url]);
        setTimeout(function () {
          self.coreCommand.mpdCommand('play', []);
          self.currentMeta = m;
          self.pushState(m);
          resolve();
        }, 600);
      });
    });
  }).catch(function (err) {
    self.logger.error('ZVUK: pushSong error: ' + err.message);
  });
};

ZvukPlugin.prototype.pushState = function (m) {
  const state = {
    status: 'play',
    service: 'zvuk',
    uri: 'zvuk/track/' + m.id,
    title: m.title,
    artist: m.artist || '',
    album: m.album || '',
    duration: m.duration || 0,
    trackType: 'mp3',
    seek: 0,
    albumart: m.art || this.commandRouter.getPluginImagePath ? (m.art || '') : ''
  };
  this.coreCommand.stateMachine.setConsumeUpdateService('zvuk', false, false);
  this.coreCommand.stateMachine.pushState(state);
};

ZvukPlugin.prototype.getState = function () {
  return {
    status: this.currentMeta ? 'play' : 'stop',
    service: 'zvuk',
    uri: this.currentMeta ? 'zvuk/track/' + this.currentMeta.id : '',
    title: this.currentMeta ? this.currentMeta.title : '',
    artist: this.currentMeta ? this.currentMeta.artist : '',
    album: this.currentMeta ? this.currentMeta.album : '',
    duration: this.currentMeta ? this.currentMeta.duration : 0,
    trackType: 'mp3',
    seek: 0
  };
};

ZvukPlugin.prototype.stop = function () {
  this.coreCommand.mpdCommand('stop', []);
  this.currentMeta = null;
  this.coreCommand.stateMachine.setConsumeUpdateService('zvuk', false, false);
  this.coreCommand.stateMachine.pushState({ status: 'stop', service: 'zvuk' });
  return Promise.resolve();
};

ZvukPlugin.prototype.pause = function () { this.coreCommand.mpdCommand('pause', []); return Promise.resolve(); };
ZvukPlugin.prototype.resume = function () { this.coreCommand.mpdCommand('pause', []); return Promise.resolve(); };

ZvukPlugin.prototype.next = function () {
  if (this.currentIdx < 0 || this.currentIdx >= this.queue.length - 1) return Promise.resolve();
  this.currentIdx++;
  return this.pushSong(this.queue[this.currentIdx], this.currentIdx);
};

ZvukPlugin.prototype.prev = function () {
  if (this.currentIdx <= 0) return Promise.resolve();
  this.currentIdx--;
  return this.pushSong(this.queue[this.currentIdx], this.currentIdx);
};

ZvukPlugin.prototype.toast = function (msg) {
  try { this.commandRouter.pushToastMessage('success', 'Звук', msg); } catch (e) {}
};

