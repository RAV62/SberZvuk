// Zvuk plugin for Volumio — v0.0.17
// Artists branch (collection mirror) + artist links in curated.
// Base: proven 0.0.15 code. No new npm modules — only built-in https.
// Every new branch is wrapped in try/catch: a broken sub-request
// can never crash the plugin.

'use strict';

const https = require('https');

const GRAPHQL_HOST = 'zvuk.com';
const GRAPHQL_PATH = '/api/v1/graphql';
const SYNTH_IDS = [1, 2, 3, 4, 5, 6];

function ControllerZvuk(context) {
	this.context = context;
	this.commandRouter = context.coreCommand;
	this.logger = context.logger;
}

// ---------- helpers ----------

function saf(fn, fallback) {
	try {
		const r = fn();
		return (r === undefined) ? fallback : r;
	} catch (e) {
		return fallback;
	}
}

function sh(t) { return (t && typeof t === 'object') ? (t.value || t.v || '') : (t || ''); }

function cover(img) {
	return saf(function () {
		return String(img.src).replace('{size}', '300x300');
	}, undefined);
}

// ---------- GraphQL ----------

ControllerZvuk.prototype.gql = function (query, op) {
	const token = sh(this.config ? this.config.get('token') : '');
	return new Promise(function (resolve) {
		const body = JSON.stringify({ query: query, operationName: op, variables: {} });
		const req = https.request({
			hostname: GRAPHQL_HOST, path: GRAPHQL_PATH, method: 'POST',
			headers: {
				'X-Auth-Token': token,
				'Content-Type': 'application/json',
				'Accept': 'application/json, text/plain, */*',
				'Referer': 'https://zvuk.com/',
				'Origin': 'https://zvuk.com',
				'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
				'Content-Length': Buffer.byteLength(body)
			}
		}, function (res) {
			let b = '';
			res.on('data', function (c) { b += c; });
			res.on('end', function () { resolve({ code: res.statusCode, body: b }); });
		});
		req.on('error', function () { resolve({ code: 0, body: '' }); });
		req.end(body);
	});
};

ControllerZvuk.prototype.gqlData = function (query, op) {
	const self = this;
	return this.gql(query, op).then(function (r) {
		let j = null;
		saf(function () { j = JSON.parse(r.body); });
		if (!j) return { ok: false, data: null };
		if (j.errors) return { ok: false, data: null };
		return { ok: true, data: j.data };
	});
};

// ---------- tracks ----------

function trackItem(tr) {
	const id = saf(function () { return String(tr.id); }, null);
	if (!id) return null;
	return {
		service: 'zvuk',
		type: 'song',
		uri: 'zvuk/track/' + id,
		name: saf(function () { return tr.title; }, 'Трек'),
		artist: saf(function () { return tr.artist.title; }, ''),
		album: saf(function () { return tr.release.title; }, ''),
		albumart: cover(saf(function () { return tr.release.image; }, null)),
		duration: saf(function () { return parseInt(tr.duration, 10) || 0; }, 0)
	};
}

ControllerZvuk.prototype.fetchTracks = function (ids) {
	if (!ids || !ids.length) return Promise.resolve([]);
	const q = 'query T { getTracks(ids: ' + JSON.stringify(ids) + ') { id title duration artist { title } release { id title image { src } } } }';
	return this.gqlData(q, 'T').then(function (r) {
		if (!r.ok) return [];
		return saf(function () {
			return (r.data.getTracks || []).map(trackItem).filter(function (x) { return x; });
		}, []);
	});
};

// ---------- stream / playback ----------

ControllerZvuk.prototype.restStream = function (id) {
	const token = sh(this.config ? this.config.get('token') : '');
	const hosts = ['zvuk.com', 'api.zvuk.com'];
	const self = this;
	let i = 0;
	function attempt() {
		if (i >= hosts.length) return Promise.resolve(null);
		const h = hosts[i++];
		return new Promise(function (resolve) {
			const req = https.request({
				hostname: h, path: '/api/v2/stream?id=' + id, method: 'GET',
				headers: { 'X-Auth-Token': token, 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' }
			}, function (res) {
				let b = '';
				res.on('data', function (c) { b += c; });
				res.on('end', function () { resolve({ code: res.statusCode, body: b }); });
			});
			req.on('error', function () { resolve({ code: 0, body: '' }); });
			req.end();
		}).then(function (r) {
			if (r.code !== 200) {
				self.logger.info('ZVUK: stream host failed (' + h + '): HTTP ' + r.code);
				return attempt();
			}
			let j = null;
			saf(function () { j = JSON.parse(r.body); });
			const url = saf(function () { return j.stream_high_url || j.stream_high || j.stream_url || null; }, null);
			if (url) return url;
			return attempt();
		});
	}
	return attempt();
};

ControllerZvuk.prototype.explodeUri = function (uri) {
	const self = this;
	const m = /^zvuk\/track\/(\d+)$/.exec(uri);
	if (!m) {
		this.logger.info('ZVUK: explodeUri unknown uri ' + uri);
		return Promise.resolve([]);
	}
	const id = m[1];
	this.logger.info('ZVUK: explodeUri ' + uri);
	return this.restStream(id).then(function (url) {
		if (url) return { url: url, id: id };
		// GraphQL fallback
		const q = 'query S { getTracks(ids: ["' + id + '"]) { id title duration artist { title } release { id title } stream { streamhq } } }';
		return self.gqlData(q, 'S').then(function (r) {
			let out = null;
			saf(function () {
				out = { url: r.data.getTracks[0].stream.streamhq, id: id, meta: r.data.getTracks[0] };
			});
			return out;
		});
	}).then(function (res) {
		if (!res || !res.url) return [];
		const item = {
			service: 'zvuk',
			type: 'song',
			uri: uri,
			name: saf(function () { return res.meta.title; }, ''),
			artist: saf(function () { return res.meta.artist.title; }, ''),
			album: saf(function () { return res.meta.release.title; }, ''),
			duration: saf(function () { return parseInt(res.meta.duration, 10) || 0; }, 0)
		};
		return [Object.assign({}, item, { uri: res.url })];
	});
};

// ---------- browse: collections ----------

ControllerZvuk.prototype.fetchCollectionPlaylists = function () {
	return this.gqlData('query C1 { collection { playlists { id title image { src } } } }', 'C1').then(function (r) {
		if (!r.ok) return [];
		return saf(function () { return r.data.collection.playlists || []; }, []);
	});
};

ControllerZvuk.prototype.fetchCollectionArtists = function () {
	return this.gqlData('query C2 { collection { artists { id title image { src } } } }', 'C2').then(function (r) {
		if (!r.ok) return [];
		return saf(function () { return r.data.collection.artists || []; }, []);
	});
};

ControllerZvuk.prototype.fetchSynthesis = function () {
	const self = this;
	const queries = SYNTH_IDS.map(function (id) {
		return self.gqlData('query SP' + id + ' { getSynthesisPlaylists(ids: [' + id + ']) { id title image { src } } }', 'SP' + id)
			.then(function (r) {
				if (!r.ok) return null;
				const p = saf(function () { return r.data.getSynthesisPlaylists[0]; }, null);
				return p;
			});
	});
	return Promise.all(queries).then(function (list) {
		return list.filter(function (p) { return p && p.id; });
	});
};

// ---------- browse: artists ----------

ControllerZvuk.prototype.fetchArtist = function (aid) {
	const q = 'query A { getArtists(ids: ["' + aid + '"]) { id title image { src } releases { id title } } }';
	return this.gqlData(q, 'A').then(function (r) {
		if (!r.ok) return null;
		return saf(function () { return r.data.getArtists[0]; }, null);
	});
};

ControllerZvuk.prototype.fetchRelease = function (rid) {
	const q = 'query R { getReleases(ids: ["' + rid + '"]) { id title tracks { id title } } }';
	return this.gqlData(q, 'R').then(function (r) {
		if (!r.ok) return null;
		return saf(function () { return r.data.getReleases[0]; }, null);
	});
};

// ---------- browse: renderer ----------

function folderItem(name, uri, art) {
	return { type: 'folder', value: uri, name: name, albumart: art || '' };
}

ControllerZvuk.prototype.handleBrowseUri = function (uri) {
	const self = this;
	this.logger.info('ZVUK: browse ' + uri);

	if (uri === 'zvuk') {
		return Promise.resolve([
			folderItem('Плейлисты', 'zvuk/playlists'),
			folderItem('Артисты', 'zvuk/artists'),
			folderItem('Подборки', 'zvuk/curated'),
			folderItem('Мой поток', 'zvuk/wave')
		]);
	}

	if (uri === 'zvuk/playlists') {
		return this.fetchCollectionPlaylists().then(function (list) {
			return list.map(function (p) {
				return folderItem(saf(function () { return p.title; }, 'Плейлист'), 'zvuk/playlist/' + p.id, cover(p.image));
			});
		});
	}

	if (uri === 'zvuk/artists') {
		return this.fetchCollectionArtists().then(function (list) {
			return list.map(function (a) {
				return folderItem(saf(function () { return a.title; }, 'Артист'), 'zvuk/artist/' + a.id, cover(a.image));
			});
		});
	}

	if (uri === 'zvuk/curated') {
		return this.fetchSynthesis().then(function (synth) {
			const items = synth.map(function (p) {
				return folderItem('Поток ' + p.id, 'zvuk/playlist/' + p.id, cover(p.image));
			});
			const links = self.parseCuratedLinks();
			return items.concat(links);
		});
	}

	if (uri === 'zvuk/wave') {
		return Promise.resolve([folderItem('Мой поток — скоро', 'zvuk/wave-pending')]);
	}

	let m;
	if ((m = /^zvuk\/playlist\/(\d+)$/.exec(uri))) {
		return this.fetchPlaylistTracks(m[1]);
	}

	if ((m = /^zvuk\/artist\/(\d+)$/.exec(uri))) {
		return this.fetchArtist(m[1]).then(function (a) {
			if (!a) return [folderItem('Раздел временно недоступен', 'zvuk')];
			return (a.releases || []).map(function (rel) {
				return folderItem(saf(function () { return rel.title; }, 'Релиз'), 'zvuk/release/' + rel.id);
			});
		});
	}

	if ((m = /^zvuk\/release\/(\d+)$/.exec(uri))) {
		return this.fetchRelease(m[1]).then(function (rel) {
			if (!rel) return [folderItem('Раздел временно недоступен', 'zvuk')];
			return (rel.tracks || []).map(trackItem).filter(function (x) { return x; });
		});
	}

	if (uri === 'zvuk/wave-pending') {
		return Promise.resolve([]);
	}

	return Promise.resolve([]);
};

ControllerZvuk.prototype.fetchPlaylistTracks = function (pid) {
	const q = 'query P { getPlaylist(id: ' + pid + ') { id title tracks { id title duration artist { title } release { id title image { src } } } } }';
	return this.gqlData(q, 'P').then(function (r) {
		if (!r.ok) return [folderItem('Раздел временно недоступен', 'zvuk')];
		return saf(function () {
			return (r.data.getPlaylist.tracks || []).map(trackItem).filter(function (x) { return x; });
		}, [folderItem('Раздел временно недоступен', 'zvuk')]);
	});
};

// ---------- curated links from settings ----------

ControllerZvuk.prototype.parseCuratedLinks = function () {
	const raw = sh(this.config ? this.config.get('curatedLinks') : '');
	return saf(function () {
		return String(raw).split('\n').map(function (line) {
			const s = line.trim();
			let m;
			if ((m = /zvuk\.com\/playlist\/(\d+)/.exec(s))) return folderItem('Плейлист ' + m[1], 'zvuk/playlist/' + m[1]);
			if ((m = /zvuk\.com\/artist\/(\d+)/.exec(s))) return folderItem('Артист ' + m[1], 'zvuk/artist/' + m[1]);
			return null;
		}).filter(function (x) { return x; });
	}, []);
};

// ---------- Volumio lifecycle ----------

ControllerZvuk.prototype.onVolumioStart = function () { return Promise.resolve(); };

ControllerZvuk.prototype.onStart = function () {
	return Promise.resolve();
};

ControllerZvuk.prototype.onStop = function () { return Promise.resolve(); };

ControllerZvuk.prototype.onRestart = function () { return Promise.resolve(); };

ControllerZvuk.prototype.getConfigurationFiles = function () {
	return ['config.json'];
};

ControllerZvuk.prototype.getUIConfig = function () {
	const lang = this.commandRouter.sharedVars.get('language_code');
	return this.commandRouter.i18nJson(__dirname + '/i18n/' + lang + '/strings.json')
		.then(function (uiconf) { return uiconf; })
		.catch(function () { return {}; });
};

ControllerZvuk.prototype.setUIConfig = function () { };

module.exports = ControllerZvuk;
