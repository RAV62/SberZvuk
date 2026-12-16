'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const libQ = require('kew');
const exec = require('child_process').exec;
const execFile = require('child_process').execFile;
const vconf = require('v-conf');

module.exports = Zvuk;

const Radio = require('./radio.js');
const WaveIcons = require('./wave_icons.js'); // v0.0.94: иконки потоков
const UpdateGuard = require('./update_guard.js'); // v0.1.17: проверка и откат обновления

// v0.0.59: штамп сборки — радио-модуль выровнен с книжным gql (только штамп, логика без изменений)

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// GraphQL-запросы (по мотивам открытых клиентов API Звука)
const Q_USER_TRACKS = 'query userTracks($orderBy: TrackOrderByType, $orderDirection: OrderDirectionType) { collection { tracks(orderBy: $orderBy, orderDirection: $orderDirection) { id collectionItemData { lastModified } } } }';
const Q_TRACKS = 'query getTracks($ids: [ID!]!) { getTracks(ids: $ids) { id title duration explicit artists { id title image { src } } release { id title date type image { src } } } }';
// v0.1.22: сердечко Volumio синхронизируется с коллекцией Звука.
const M_ADD_TO_COLLECTION = 'mutation addItemToCollection($id: ID, $type: CollectionItemType) { collection { addItem(id: $id, type: $type) } }';
const M_REMOVE_FROM_COLLECTION = 'mutation removeItemFromCollection($id: ID, $type: CollectionItemType) { collection { removeItem(id: $id, type: $type) } }';
// v0.1.23: состав коллекции — для сердечек у альбомов, исполнителей, плейлистов и подкастов.
const Q_COLLECTION_LIKED = 'query userCollection { collection { tracks { id } releases { id } artists { id } playlists { id } podcasts { id } episodes { id } } }';
// v0.1.24: полнотекстовый поиск Звука для общего поиска Volumio.
const Q_SEARCH = 'query search($query: String, $limit: Int = 20) { search(query: $query) { tracks(limit: $limit) { page { total } items { id title duration explicit artists { id title image { src } } release { id title date type image { src } explicit artists { id title image { src } } } } } artists(limit: $limit) { page { total } items { id title image { src } } } releases(limit: $limit) { page { total } items { id title date type image { src } explicit artists { id title image { src } } } } playlists(limit: $limit) { page { total } items { id title isPublic description duration image { src } } } podcasts(limit: $limit) { page { total } items { id title explicit image { src } authors { id name } } } books(limit: $limit) { page { total } items { id title authorNames } } } }';
// v0.1.16: большие списки id (лайки, книги, плейлисты) режем на части:
// один тяжёлый getTracks на сотни id рискует не пройти по лимитам GraphQL.
const TRACKS_BATCH_SIZE = 100;
const Q_COLLECTION_PLAYLISTS = 'query getCollection { collection { playlists { id title duration image { src } } } }';
const Q_PLAYLIST = 'query getPlaylists($ids: [ID!]!) { getPlaylists(ids: $ids) { id title tracks { id } } }';
// Фолбэк-запрос прямых ссылок на поток через GraphQL (качества mid/high/flac)
const Q_STREAM = 'query getMedia($ids: [ID!]!) { getTracks(ids: $ids) { id stream { mid high flac } } }';

// v0.0.15: синтез-плейлисты — потоки, которые Звук собирает сам (среди них и персональный)
const Q_SYNTH = 'query getSynth($ids: [ID!]!) { synthesisPlaylist(ids: $ids) { id tracks { id } } }';
// v0.0.69: персональный поток — запрос, проверенный с устройства (HTTP 200)
const Q_PERSONAL_WAVE = 'query getPersonalWave($contentInput: PersonalWaveContentInput, $first: PositiveInt! = 2, $options: PersonalWaveOptions, $waveInput: WaveInput, $waveSrc: MagicSource) { personalWaveContent(contentInput: $contentInput, first: $first, options: $options, waveInput: $waveInput, waveSrc: $waveSrc) { id title duration artists { title } release { title } } }';

// v0.0.73: жанры волны — сняты с сайта по HAR (снимок 11.txt): массив объектов {name, type:'LVL1'}
var WAVE_GENRES = [
  { name: 'classical',              label: 'Классическая' },
  { name: 'easy_listening_ambient', label: 'Лёгкая' },
  { name: 'electronic',             label: 'Электронная' },
  { name: 'folk_world_country',     label: 'Фолк, мир, кантри' },
  { name: 'hip_hop',                label: 'Хип-хоп' },
  { name: 'indie',                  label: 'Инди' },
  { name: 'instrumental_acoustic',  label: 'Инструментальная' },
  { name: 'metal',                  label: 'Метал' },
  { name: 'pop',                    label: 'Поп' },
  { name: 'rock',                   label: 'Рок' },
  { name: 'soundtrack',             label: 'Саундтреки' }
];
var BROWSE_SOURCE_NAME = 'Звук';
const WAVE_BATCH = 10; // размер порции персонального потока
// v0.0.56: заголовки строк запуска книги
var BOOK_RESUME_TITLE = 'Продолжить с автозакладки';
var BOOK_START_TITLE = 'Начать с начала';

// v0.0.20: исполнители — подписки из коллекции, релизы артиста, треки релиза.
// Полные запросы с обложками и фолбэки без них (на случай, если поле не принято схемой)
const Q_COLLECTION_ARTISTS = 'query getCollectionArtists { collection { artists { id title image { src } } } }';
const Q_COLLECTION_ARTISTS_MIN = 'query getCollectionArtists { collection { artists { id title } } }';
const Q_ARTIST = 'query getArtist($ids: [ID!]!) { getArtists(ids: $ids) { id title releases { id title image { src } } } }';
const Q_ARTIST_MIN = 'query getArtist($ids: [ID!]!) { getArtists(ids: $ids) { id title releases { id title } } }';
const Q_RELEASE = 'query getRelease($ids: [ID!]!) { getReleases(ids: $ids) { id title tracks { id } } }';

// v0.0.22: альбомы и подкасты из коллекции; v0.0.24: книги
// Полные запросы с обложками и фолбэки без них
const Q_COLLECTION_RELEASES = 'query getCollectionReleases { collection { releases { id title image { src } } } }';
const Q_COLLECTION_RELEASES_MIN = 'query getCollectionReleases { collection { releases { id title } } }';
const Q_COLLECTION_PODCASTS = 'query getCollectionPodcasts { collection { podcasts { id title image { src } } } }';
const Q_COLLECTION_PODCASTS_MIN = 'query getCollectionPodcasts { collection { podcasts { id title } } }';
const Q_COLLECTION_BOOKS = 'query getCollectionBooks { collection { books { id title image { src } } } }';
const Q_COLLECTION_BOOKS_MIN = 'query getCollectionBooks { collection { books { id title } } }';
const Q_PODCAST = 'query getPodcasts($ids: [ID!]!) { getPodcasts(ids: $ids) { id title episodes { id } } }';
const Q_BOOK = 'query getBooks($ids: [ID!]!) { getBooks(ids: $ids) { id title image { src } chapters { id } } }';

// Качества Звука: mid — 128 kbps, high — 320 kbps, flac — по подписке.
// Цепочка деградации: если качество недоступно, пробуем следующее по списку.
const QUALITY_FALLBACK = {
  'flac': ['flac', 'high', 'mid'],
  'high': ['high', 'mid'],
  'mid': ['mid']
};

// Хосты REST-эндпоинта потока; пробуем по очереди
const STREAM_HOSTS = ['https://zvuk.com', 'https://api.zvuk.com'];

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
  // v0.1.12: фактически выбранное качество потока по id трека
  self._streamQuality = {};
  // v0.0.32: ретаги и догляд тегов MPD
  self._retagInfo = null;
  self._retagTimers = [];
  self._lastRetagAt = 0;
  self._tagWatchActive = false;
  self._stateFilterWraps = [];
  self._stateFilterInstalled = false;
  // Откуда открыт плейлист (Мои потоки/Плейлисты) — для prev
  self._plParents = {};
  // v0.0.20: prev для релизов (релиз → свой артист или раздел «Альбомы», v0.0.22)
  self._releaseParents = {};
  // v0.0.26: радио — каталог станций, ffmpeg-мосты, состояние для getState
  self.radio = new Radio(self.logger, self);
  // v0.0.64: конвейер белой подложки стартует вместе с плагином
  self._radioWarmTimer = setTimeout(function () {
    self.radio.loadCatalog().then(function () {}).fail(function () {});
  }, 8000);
  self._radioNow = null;
  self._radioStreamUrl = null;
  // v0.0.35: реестр глав книг — они играются через мост без ID3-тегов
  self._bookChapters = {};
  self._bookChapterPath = '/data/configuration/music_service/zvuk/book_chapters.json';
  self._bookMeta = {};
  self._bookMetaPath = '/data/configuration/music_service/zvuk/book_meta.json';
  self._bookBridgeActive = false;
  // v0.0.55: закладки книг — автосейв и resume с последнего сохранённого места
  self._bookMarks = {};
  self._bookMarksPath = '/data/configuration/music_service/zvuk/book_marks.json';
  self._marksTimer = null;
  self._marksCleanupTimer = null;
  self._marksCleanupKickTimer = null;
  self._pendingBookSeek = null; // { chapterId, seek, saved, rollback }
  // v0.0.69: персональный поток — активен, пока играет очередь из wave
  self._waveActive = false;
  self._waveRefilling = false;
  self._waveSeen = {}; // исполненные id — против повторов между порциями
  // v0.0.92: индекс воспроизводимого потока — волна играет папку, а не всегда активный
  self._wavePlayingIdx = null;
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

  // v0.1.3: миграция и иконки — только после загрузки config.json,
  // иначе старые настройки волны теряются и заменяются дефолтами.
  try {
    WaveIcons.buildAll(self._streamsLoad() || self._streamsMigrate(), WAVE_GENRES);
  } catch (e) {
    self.logger.warn('ZVUK: иконки потоков не собраны при старте: ' + e);
  }

  // v0.0.58: каждый файл грузится независимо — падение одного не топит остальные
  var savedChapters = self._loadJsonSafe(self._bookChapterPath, 'реестр глав');
  if (savedChapters) { self._bookChapters = savedChapters; }
  var n = Object.keys(self._bookChapters).length;
  if (n) { self.logger.info('ZVUK: реестр глав книг восстановлен (' + n + ' глав)'); }

  var savedMeta = self._loadJsonSafe(self._bookMetaPath, 'меты глав');
  if (savedMeta) { self._bookMeta = savedMeta; }

  // v0.0.55: восстановление закладок книг (переживают перезапуск и выключение)
  var savedMarks = self._loadJsonSafe(self._bookMarksPath, 'закладки');
  if (savedMarks) { self._bookMarks = savedMarks; }
  var nm0 = Object.keys(self._bookMarks).length;
  if (nm0) { self.logger.info('ZVUK: закладки книг восстановлены (' + nm0 + ')'); }

  defer.resolve({});
  return defer.promise;
};

Zvuk.prototype.onStart = function () {
  var self = this;
  var defer = libQ.defer();

  self.mpdPlugin = self.commandRouter.pluginManager.getPlugin('music_service', 'mpd');
  self.token = self.config.get('token') || null;
  self.logger.info('ZVUK: plugin starting, token set: ' + (self.token ? 'yes' : 'no'));

  // v0.0.28: фильтр состояния — чинит кракозябры тегов MPD до попадания в UI
  try { self._installStateFilter(); } catch (e) { self.logger.error('ZVUK: state filter: ' + e); }
  self.logger.info('ZVUK: плагин v' + self._pluginVersion() + ' запущен (мультипоток: волна играет поток своей папки — свой набор фильтров, дозаправка продолжает его)');
  // v0.0.82: хранилище потоков — миграция текущей волны в «Поток 1» при первом запуске
  try { self._streamsMigrate(); var _sa = self._streamsGetActive(); self.logger.info('ZVUK: активный поток: ' + (_sa && _sa.name ? _sa.name : 'Поток 1')); } catch (e) { self.logger.error('ZVUK: старт потоков: ' + e); }

  // v0.0.55: автосейв закладок — раз в 10 с, пишет только при сдвиге позиции
  try { self._bookMarksTick(); } catch (e) { /* best-effort */ }
  if (self._marksTimer) { clearInterval(self._marksTimer); }
  self._marksTimer = setInterval(function () { self._bookMarksTick(); }, 10000);
  // v0.0.55: чистка закладок по сердечкам — раз в час, первая через 20 с
  if (self._marksCleanupTimer) { clearInterval(self._marksCleanupTimer); }
  self._marksCleanupTimer = setInterval(function () { self._cleanupBookMarks(); }, 3600000);
  if (self._marksCleanupKickTimer) { clearTimeout(self._marksCleanupKickTimer); }
  self._marksCleanupKickTimer = setTimeout(function () { try { self._cleanupBookMarks(); } catch (e) { /* best-effort */ } }, 20000);

  // v0.0.32: догляд тегов — независимая от фильтра защита от затирания MPD
  try { self._installTagWatcher(); } catch (e) { self.logger.error('ZVUK: tag watcher: ' + e); }

  // Регистрация источника «Звук» в сетке источников
  self.commandRouter.volumioAddToBrowseSources({
    name: BROWSE_SOURCE_NAME,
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

  try {
    // Убираем источник из сетки, когда плагин остановлен.
    // В Volumio 4 метод называется volumioRemoveToBrowseSources;
    // если его нет, пробуем старое имя для совместимости.
    if (self.commandRouter) {
      var removeSource = self.commandRouter.volumioRemoveToBrowseSources ||
        self.commandRouter.volumioRemoveBrowseSources;
      if (typeof removeSource === 'function') {
        removeSource.call(self.commandRouter, BROWSE_SOURCE_NAME);
      }
    }
    // v0.0.26: гасим ffmpeg-мосты радио
    try { self.radio.stopAllBridges(); } catch (e) { /* best-effort */ }
    // v0.0.36: мост книги гасится вместе со всеми
    try { self.radio.stopBookBridge(); } catch (e) { /* best-effort */ }
    // v0.0.35: мост книги — тот же реестр мостов, гасится вместе со всеми
    self._bookBridgeActive = false;
    // v0.0.55: сохраняем последнее место и гасим таймеры закладок
    try { self._saveBookMarkNow(); } catch (e) { /* best-effort */ }
    if (self._marksTimer) { clearInterval(self._marksTimer); self._marksTimer = null; }
    if (self._marksCleanupTimer) { clearInterval(self._marksCleanupTimer); self._marksCleanupTimer = null; }
    if (self._marksCleanupKickTimer) { clearTimeout(self._marksCleanupKickTimer); self._marksCleanupKickTimer = null; }
    if (self._radioWarmTimer) { clearTimeout(self._radioWarmTimer); self._radioWarmTimer = null; }
    // v0.1.6: останавливаем догляд и снимаем фильтр состояния, иначе после
    // отключения плагина продолжается опрос MPD, а при повторном включении
    // обёртки накапливаются.
    self._tagWatchActive = false;
    if (self._tagWatchTimer) { clearInterval(self._tagWatchTimer); self._tagWatchTimer = null; }
    if (self._tagWatchFirstTimer) { clearTimeout(self._tagWatchFirstTimer); self._tagWatchFirstTimer = null; }
    (self._retagTimers || []).forEach(function (t) { clearTimeout(t); });
    self._retagTimers = [];
    self._retagInfo = null;
    self._watchBusy = false;
    self._waveActive = false;
    self._wavePlayingIdx = null;
    try { self._restoreStateFilter(); } catch (e) { /* best-effort */ }
  } catch (e) {
    self.logger.error('ZVUK: onStop: ' + e);
  }

  defer.resolve({});
  return defer.promise;
};

// ---------- Настройки плагина ----------

Zvuk.prototype.getUIConfig = function () {
  var self = this;
  var defer = libQ.defer();

  // v0.0.80: схема из рабочего плагина «Мои радио» — форма читается напрямую,
  // без i18nJson: значения полей расставляет сам плагин. Селекторам —
  // объект-вариант {value, label}, выключателям — булево.
  var uiconf;
  try {
    uiconf = JSON.parse(fs.readFileSync(path.join(__dirname, 'UIConfig.json'), 'utf8'));
  } catch (e) {
    uiconf = { id: 'zvuk', name: 'Звук', description: 'Каталог Звук для Volumio', sections: [] };
  }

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
        icon: 'fa-refresh',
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
          },
          {
            id: 'cleanupFiles',
            type: 'button',
            element: 'button',
            label: 'Удалить ненужные файлы',
            onClick: { type: 'plugin', endpoint: 'music_service/zvuk', method: 'cleanupUnusedFiles' }
          }
        ]
      });
    }
    // v0.0.80: подстановка сохранённых значений — селекторы объектом-вариантом,
    // совпавшая опция ищется по строковому сравнению значения
    var selectIds = { quality: 1, wave_langvocal: 1, wave_popular: 1, wave_mood: 1, wave_energy: 1 };
    uiconf.sections.forEach(function (sec) {
      (sec.content || []).forEach(function (item) {
        if (!item || !item.id) return;
        if (selectIds[item.id]) {
          var stored = self.config.get(item.id);
          var opts = item.options || [];
          var found = null;
          for (var i = 0; i < opts.length; i++) {
            if (String(opts[i].value) === String(stored)) { found = opts[i]; break; }
          }
          if (found) { item.value = { value: found.value, label: found.label }; }
        } else if (item.id.indexOf('wave_g_') === 0) {
          var sv = self.config.get(item.id);
          // ключа нет в конфиге — оставляем статический дефолт формы
          if (sv !== undefined) {
            item.value = (sv === true || sv === 'true' || sv === 1 || sv === '1');
          }
        }
      });
    });
    // v0.0.90: выбор потока в секции фильтров — форма показывает настройки выбранного потока
    var _stSel = self._streamsLoad() || self._streamsMigrate();
    var _selIdx = Number(self.config.get('wave_stream_sel'));
    if (!isFinite(_selIdx) || _selIdx < 0 || _selIdx >= _stSel.streams.length) { _selIdx = _stSel.active || 0; }
    var _selStream = _stSel.streams[_selIdx] || _stSel.streams[0];
    var _filterMap = { wave_langvocal: 'langvocal', wave_popular: 'popular', wave_mood: 'mood', wave_energy: 'energy' };
    uiconf.sections.forEach(function (sec) {
      if (sec && sec.id === 'section_wave') {
        var _btns = [];
        _stSel.streams.forEach(function (st, si) {
          self._attachEditStream(si);
          _btns.push({
            id: 'wave_edit_' + si,
            type: 'button',
            element: 'button',
            label: (si === _selIdx ? '▸ Редактируется: ' : 'Настроить: ') + (st.name || ('Поток ' + (si + 1))),
            onClick: { type: 'plugin', endpoint: 'music_service/zvuk', method: 'editStream' + si }
          });
        });
        var _wContent = sec.content || [];
        if (!(_wContent[0] && String(_wContent[0].id || '').indexOf('wave_edit_') === 0)) {
          sec.content = _btns.concat(_wContent);
        }
        (sec.content || []).forEach(function (item) {
          if (!item || !item.id) { return; }
          if (_filterMap[item.id]) {
            var _cur = String(_selStream[_filterMap[item.id]] !== undefined ? _selStream[_filterMap[item.id]] : self.config.get(item.id));
            var _opts = item.options || [];
            for (var _i = 0; _i < _opts.length; _i++) {
              if (String(_opts[_i].value) === _cur) { item.value = { value: _opts[_i].value, label: _opts[_i].label }; break; }
            }
          } else if (item.id.indexOf('wave_g_') === 0) {
            var _slug = item.id.slice(7);
            if (_selStream.genres && _selStream.genres[_slug] !== undefined) {
              item.value = _selStream.genres[_slug] === true;
            }
          }
        });
        sec.description = 'Фильтры показывают и меняют поток «' + (_selStream.name || ('Поток ' + (_selIdx + 1))) +
          '». Чтобы перейти к другому потоку, нажмите его кнопку выше — форма перерисуется (если нет — обновите страницу). Активный (играющий) поток остаётся прежним — он указан в разделе «Управление потоками».';
      }
    });
    // v0.0.89: панель потоков — динамический список удаления и живое описание
    var _stData = _stSel;
    uiconf.sections.forEach(function (sec) {
      if (sec && sec.id === 'section_streams') {
        (sec.content || []).forEach(function (item) {
          if (item && item.id === 'streams_del') {
            item.options = [{ value: '', label: 'Не удалять' }].concat(_stData.streams.map(function (st, idx) {
              return { value: String(idx), label: st.name || ('Поток ' + (idx + 1)) };
            }));
            item.value = { value: '', label: 'Не удалять' };
          }
          if (item && item.id === 'streams_del_confirm') { item.value = false; }
        });
        var _act = _stData.streams[_stData.active] || _stData.streams[0];
        sec.description = 'Потоков сейчас: ' + _stData.streams.length +
          '. Активный: «' + (_act && _act.name ? _act.name : 'Поток 1') + '». Введите название и нажмите «Сохранить», чтобы добавить поток; выберите поток и включите подтверждение, чтобы удалить. Последний поток удалить нельзя.';
      }
    });
  } catch (e) {
    self.logger.error('ZVUK: uiconf decorate failed: ' + e);
  }
  defer.resolve(uiconf);

  return defer.promise;
};

Zvuk.prototype.setUIConfig = function (data) {
  var defer = libQ.defer();
  defer.resolve({});
  return defer.promise;
};

Zvuk.prototype.saveOptions = function (data) {
  var self = this;
  var defer = libQ.defer();

  try {
    if (data && data.token !== undefined) {
      // v0.1.4: скрытое поле токена приходит пустым при каждом «Сохранить».
      // Принимаем только непустое значение; очистка — отдельной кнопкой clearToken.
      var newToken = (typeof data.token === 'string') ? data.token.trim() : '';
      if (newToken) {
        self.config.set('token', newToken);
      }
    }
    if (data && data.quality) {
      var q = (typeof data.quality === 'object') ? (data.quality.value || '') : data.quality;
      // Совместимость со старыми настройками: low = mid
      if (q === 'low') { q = 'mid'; }
      self.config.set('quality', q);
    }
    // v0.0.73: фильтры персонального потока — полный словарь, снят с сайта по HAR (снимки 6–14)
    // Правило сайта: нет поля — сервер не фильтрует; mood и popular сайт шлёт всегда
    function readVal(v) { return (typeof v === 'object' && v !== null) ? (v.value || '') : v; }
    if (data && data.wave_langvocal !== undefined) {
      var lv = readVal(data.wave_langvocal);
      if (['all', 'foreign', 'russian', 'instrumental'].indexOf(lv) >= 0) { self.config.set('wave_langvocal', lv); }
    }
    if (data && data.wave_popular !== undefined) {
      var wp = String(readVal(data.wave_popular));
      if (['null', '0', '1'].indexOf(wp) >= 0) { self.config.set('wave_popular', wp); }
    }
    // v0.0.74: Настроение, Энергия и Жанр — селекторы
    if (data && data.wave_mood !== undefined) {
      var md = readVal(data.wave_mood);
      if (['sad', 'neutral', 'fun'].indexOf(md) >= 0) { self.config.set('wave_mood', md); }
    }
    if (data && data.wave_energy !== undefined) {
      var ee = readVal(data.wave_energy);
      if (['calm', 'neutral', 'energy'].indexOf(ee) >= 0) { self.config.set('wave_energy', ee); }
    }
    // v0.0.76: жанры — одиннадцать переключателей wave_g_<slug>
    if (data) {
      for (var gi = 0; gi < WAVE_GENRES.length; gi++) {
        var gkey = 'wave_g_' + WAVE_GENRES[gi].name;
        if (data[gkey] !== undefined) {
          var gv = data[gkey];
          self.config.set(gkey, gv === true || gv === 'true' || gv === 1 || gv === '1');
        }
      }
    }
    // v0.0.91: цель редактирования — поток, выбранный кнопкой «Настроить: …»
    var _waveTouched = false;
    if (data) {
      var _wKeys = ['wave_langvocal', 'wave_popular', 'wave_mood', 'wave_energy'];
      for (var _wi = 0; _wi < _wKeys.length; _wi++) { if (data[_wKeys[_wi]] !== undefined) { _waveTouched = true; } }
      for (var _wg = 0; _wg < WAVE_GENRES.length; _wg++) { if (data['wave_g_' + WAVE_GENRES[_wg].name] !== undefined) { _waveTouched = true; } }
    }
    // v0.0.89: панель потоков — добавление и удаление
    var _streamsMsg = '';
    var _streamsTouched = false;
    if (data && data.streams_new_name !== undefined) {
      var nn = readVal(data.streams_new_name);
      if (String(nn || '').trim()) {
        var added = self._streamsAdd(String(nn));
        _streamsMsg = 'Поток «' + added + '» добавлен';
      }
      self.config.set('streams_new_name', '');
    }
    if (data && data.streams_del !== undefined) {
      var dselS = String(readVal(data.streams_del) || '');
      if (dselS !== '') {
        var dConf = data.streams_del_confirm === true || data.streams_del_confirm === 'true' || data.streams_del_confirm === 1 || data.streams_del_confirm === '1';
        if (!dConf) {
          self.commandRouter.pushToastMessage('warning', 'Звук', 'Удаление не подтверждено — включите тумблер «Подтверждаю удаление»');
          _streamsTouched = true;
        } else {
          var _res = self._streamsRemove(dselS);
          if (_res.ok) { _streamsMsg = 'Поток «' + _res.name + '» удалён'; _streamsTouched = true; }
          else if (_res.reason === 'last') { self.commandRouter.pushToastMessage('warning', 'Звук', 'Последний поток удалить нельзя'); _streamsTouched = true; }
          else { self.commandRouter.pushToastMessage('warning', 'Звук', 'Поток не найден — обновите страницу настроек'); _streamsTouched = true; }
        }
        self.config.set('streams_del', '');
      }
      self.config.set('streams_del_confirm', false);
    }
    if (_streamsMsg) { self.commandRouter.pushToastMessage('success', 'Звук', _streamsMsg); _streamsTouched = true; }
    // v0.1.3: цель выбираем уже после добавления/удаления потоков, чтобы не
    // писать настройки в сдвинувшийся индекс.
    var _saveSel = null;
    var _svd = self._streamsLoad() || self._streamsMigrate();
    var _selN = Number(self.config.get('wave_stream_sel'));
    if (isFinite(_selN) && _selN >= 0 && _svd.streams[_selN]) { _saveSel = _selN; }
    // v0.0.82: зеркало — только когда пришли поля секции «Мои потоки».
    // Сохранение токена/качества или удаление потока не должно перезаписывать фильтры.
    if (_waveTouched) {
      try { self._streamsMirrorFromConfig(_saveSel); } catch (e) { self.logger.error('ZVUK: зеркало потоков: ' + e); }
    }
    var _oldToken = self.token;
    self.token = self.config.get('token') || null;
    if (self.token !== _oldToken) {
      self._resetUserCaches();
      // Радио могло стартовать до появления токена и остаться на seed-каталоге
      // (12 FM-станций). После сохранения токена перечитываем полный каталог.
      if (self.radio && self.token) {
        self.radio.catalog = null;
        self.radio.catalogFetched = false;
        self.radio.loadCatalog().then(function () {}).fail(function () {});
      }
    }
    self.logger.info('ZVUK: options saved, token set: ' + (self.token ? 'yes' : 'no') +
      ', quality: ' + self.config.get('quality') +
      ', langvocal: ' + self.config.get('wave_langvocal') +
      ', popular: ' + self.config.get('wave_popular') +
      ', mood: ' + self.config.get('wave_mood') +
      ', energy: ' + self.config.get('wave_energy') +
      ', genres: ' + WAVE_GENRES.filter(function (x) { return self.config.get('wave_g_' + x.name) !== false; }).map(function (x) { return x.name; }).join(', '));

    // Тост: подтверждение сохранения — не дублируем тосты потоков
    if (!_streamsTouched) {
      if (_waveTouched && _saveSel !== null) {
        self.commandRouter.pushToastMessage('success', 'Звук',
          'Фильтры применены к потоку «' + (_svd.streams[_saveSel].name || ('Поток ' + (_saveSel + 1))) + '»');
      } else if (!_waveTouched) {
        self.commandRouter.pushToastMessage('success', 'Звук',
          'Настройки сохранены, токен: ' + (self.token ? 'задан' : 'не задан'));
      }
    }

    // v0.0.11: обновить описание секции без переоткрытия страницы настроек
    self._pushUIConfig();

    defer.resolve({});
  } catch (e) {
    defer.reject(new Error(e));
  }

  return defer.promise;
};

// ---------- API Звука ----------

function zvukAuthError(msg) {
  var e = new Error(msg);
  e.code = 'ZVUK_AUTH';
  return e;
}

Zvuk.prototype._gql = function (query, op, variables) {
  var self = this;
  var defer = libQ.defer();

  if (!self.token) {
    defer.reject(zvukAuthError('Токен не задан — введите его в настройках плагина Звук'));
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
      if (res.statusCode === 401) {
        defer.reject(zvukAuthError('Звук не принял токен — скопируйте свежий со страницы zvuk.com/api/tiny/profile'));
        return;
      }
      if (res.statusCode === 403) {
        defer.reject(new Error('Звук: доступ запрещён (HTTP 403)'));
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
      if (res.statusCode === 401) {
        defer.reject(zvukAuthError('Звук не принял токен (HTTP 401)'));
        return;
      }
      if (res.statusCode === 403) {
        defer.reject(new Error('Звук: доступ запрещён (HTTP 403)'));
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

// v0.1.25: GET к Tiny API с cookie jar и редиректами.
// Нужен для редакционных подборок: профиль отдаёт анонимный токен только
// после редиректа с cookie, а с пользовательским токеном grid пустой.
Zvuk.prototype._tinyGetJson = function (url, token, jar) {
  var defer = libQ.defer();
  var cookies = jar || {};
  var redirects = 0;

  function cookieHeader() {
    return Object.keys(cookies).map(function (name) {
      return name + '=' + cookies[name];
    }).join('; ');
  }

  function go(target) {
    var headers = {
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
      'Referer': 'https://zvuk.com/',
      'Origin': 'https://zvuk.com',
      'User-Agent': UA
    };
    if (token) { headers['X-Auth-Token'] = token; }
    var cookie = cookieHeader();
    if (cookie) { headers.Cookie = cookie; }

    var req = https.request(target, { method: 'GET', headers: headers }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        (res.headers['set-cookie'] || []).forEach(function (c) {
          var pair = c.split(';')[0];
          var eq = pair.indexOf('=');
          if (eq > 0) { cookies[pair.slice(0, eq)] = pair.slice(eq + 1); }
        });
        if ([301, 302, 307, 308].indexOf(res.statusCode) !== -1 &&
            res.headers.location && redirects < 5) {
          redirects++;
          return go(new URL(res.headers.location, target).toString());
        }
        if (res.statusCode !== 200) {
          defer.reject(new Error('Звук Tiny API: HTTP ' + res.statusCode));
          return;
        }
        try {
          defer.resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch (e) {
          defer.reject(new Error('Звук Tiny API: не JSON'));
        }
      });
    });
    req.on('error', function (e) { defer.reject(new Error('Звук Tiny API: ' + e.message)); });
    req.setTimeout(15000, function () {
      req.destroy();
      defer.reject(new Error('Звук Tiny API: таймаут'));
    });
    req.end();
  }

  go(url);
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
        if (e && e.code === 'ZVUK_AUTH') {
          defer.reject(e);
          return;
        }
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
        self._streamQuality[String(trackId)] = q;
        if (q !== requested) {
          self.logger.info('ZVUK: quality ' + requested + ' unavailable, playing ' + q);
        } else {
          self.logger.info('ZVUK: quality ' + q + ' for track ' + trackId);
        }
        return url;
      })
      .fail(function (e) {
        var msg = String(e && e.message ? e.message : e);
        // Токен не принят/не задан — деградировать бессмысленно, отдаём ошибку.
        // 403 может означать недоступное качество, поэтому его не считаем auth.
        if ((e && e.code === 'ZVUK_AUTH') || msg.indexOf('не принял токен') !== -1) { throw e; }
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
  var src = (img.src || '').replace('{size}', '400x400');
  // v0.0.25: у части плейлистов API отдаёт путь без хоста (/static/...) —
  // дописываем домен, иначе Volumio не может скачать картинку
  if (src && src.charAt(0) === '/') { src = 'https://zvuk.com' + src; }
  return src;
}

// v0.0.27: лечение «кракозябр» в метаданных аудиокниг (у части каталога Звука
// русские строки приходят перекодированными: байты CP1251, прочитанные как Latin-1).
// Кандидат — строка целиком из символов до U+00FF. После обратного
// декодирования должно получиться достаточно кириллицы и не должно быть
// слов, где латинские и кириллические буквы перемешаны: именно так выглядит
// нормальный латинский текст вроде «crème brûlée» или «Übermäßig».
var _CP1251_HI = 'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя';
var _CP1251_SPECIAL = { 0xA8: 'Ё', 0xB8: 'ё', 0xB9: '№', 0xAB: '«', 0xBB: '»',
  0x85: '…', 0x91: '\u2018', 0x92: '\u2019', 0x93: '\u201C', 0x94: '\u201D', 0x96: '\u2013', 0x97: '\u2014' };
function decodeCp1251Mojibake(s) {
  var out = '';
  for (var j = 0; j < s.length; j++) {
    var b = s.charCodeAt(j);
    out += (b < 0x80) ? s.charAt(j) : (b >= 0xC0 ? _CP1251_HI.charAt(b - 0xC0) : (_CP1251_SPECIAL[b] || s.charAt(j)));
  }
  return out;
}

// v0.1.15: ложные срабатывания на нормальном латинском тексте с диакритикой.
function looksLikeCp1251Mojibake(s) {
  if (typeof s !== 'string' || !s) { return false; }
  for (var i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 255) { return false; } // есть символы выше Latin-1 — строка корректна
  }
  var out = decodeCp1251Mojibake(s);
  var cyr = 0;
  var hasMixedWord = false;
  var longCyrWord = false;
  var wordHasLatin = false;
  var wordHasCyr = false;
  var wordLen = 0;
  function flushWord() {
    if (wordHasLatin && wordHasCyr) { hasMixedWord = true; }
    if (wordHasCyr && wordLen >= 2) { longCyrWord = true; }
    wordHasLatin = false;
    wordHasCyr = false;
    wordLen = 0;
  }
  for (var k = 0; k < out.length; k++) {
    var cc = out.charCodeAt(k);
    var isLatin = (cc >= 0x41 && cc <= 0x5A) || (cc >= 0x61 && cc <= 0x7A);
    var isCyr = cc >= 0x0400 && cc <= 0x04FF;
    if (isLatin || isCyr) {
      wordLen++;
      if (isLatin) { wordHasLatin = true; }
      if (isCyr) { wordHasCyr = true; cyr++; }
    } else {
      flushWord();
    }
  }
  flushWord();
  return cyr >= 3 && !hasMixedWord && longCyrWord;
}

// v0.0.32: детекция кракозябр (CP1251, прочитанный как Latin-1)
Zvuk.prototype._looksMojibake = function (s) {
  return looksLikeCp1251Mojibake(s);
};

function fixMojibake(s) {
  if (!looksLikeCp1251Mojibake(s)) { return s; }
  return decodeCp1251Mojibake(s);
}

function artistsStr(node) {
  var names = ((node || {}).artists || [])
    .map(function (a) { return fixMojibake(a.title) || ''; })
    .filter(function (t) { return t; });
  return names.join(', ');
}

// v0.1.26: данные /sapi/grid (свежие секции Звука по токену пользователя).
function gridImage(node) {
  if (!node) { return ''; }
  if (node.image && node.image.src) { return cover(node); }
  var url = node.image_url || node.imageUrl || '';
  if (url && url.charAt(0) === '/') { url = 'https://zvuk.com' + url; }
  return url;
}

function gridArtistNames(node) {
  if (!node) { return ''; }
  var list = Array.isArray(node.artist_names) ? node.artist_names : [];
  if (!list.length) {
    list = (node.artists || []).map(function (a) { return a && (a.title || a.name); });
  }
  return list.filter(function (x) { return x; }).map(function (x) { return fixMojibake(String(x)); }).join(', ');
}

function gridActionName(action) {
  var url = action && action.url;
  if (!url) { return null; }
  var m = /[?&]name=([^&]+)/.exec(url);
  if (!m) { return null; }
  try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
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
    title: fixMojibake(t.title),
    name: fixMojibake(t.title),
    artist: fixMojibake(artistsStr(t)),
    album: fixMojibake(rel.title || ''),
    albumart: art,
    icon: art ? undefined : 'fa fa-music',
    uri: 'zvuk/track/' + t.id,
    duration: t.duration || 0
  };
}

// v0.0.25: сортировка глав книги — числовые названия по номеру («2» раньше «10»),
// остальные по алфавиту; числовые идут первыми
function chapterTitleKey(t) {
  var s = String(t || '').trim();
  return /^\d+$/.test(s) ? [0, parseInt(s, 10), ''] : [1, 0, s.toLowerCase()];
}
function chapterCompare(a, b) {
  var ka = chapterTitleKey(a && a.title), kb = chapterTitleKey(b && b.title);
  if (ka[0] !== kb[0]) { return ka[0] - kb[0]; }
  if (ka[0] === 0) { return ka[1] - kb[1]; }
  return ka[2] < kb[2] ? -1 : (ka[2] > kb[2] ? 1 : 0);
}

// Метаданные треков одним пакетным запросом
// v0.0.40: обложка и исполнитель главы — из данных книги
Zvuk.prototype._applyBookMeta = function (item) {
  var self = this;
  if (!item) { return item; }
  var tid = self._trackIdFromUri(item.uri);
  var bm = tid && self._bookMeta && self._bookMeta[tid];
  if (!bm) { return item; }
  var artist = item.artist ? String(item.artist).trim() : '';
  var wasVA = !artist || /^various artists$/i.test(artist);
  // v0.0.52: первый столбец (исполнитель) — название книги, как в 0.0.40;
  // дубль убран из второго столбца — альбом главы не подменяем названием книги
  if (wasVA) { item.artist = bm.album || item.artist; }
  if (bm.album) { item.album = ''; }
  if (bm.albumart) { item.albumart = bm.albumart; item.icon = undefined; }
  return item;
};

Zvuk.prototype._getTracksMeta = function (ids) {
  var self = this;
  if (!ids || !ids.length) { return libQ.resolve([]); }
  var unique = [];
  var requested = [];
  var seen = {};
  ids.forEach(function (id) {
    if (id === null || id === undefined) { return; }
    var key = String(id);
    requested.push(id);
    if (seen[key]) { return; }
    seen[key] = true;
    unique.push(id);
  });
  if (!unique.length) { return libQ.resolve([]); }
  var byId = {};
  var batches = Math.ceil(unique.length / TRACKS_BATCH_SIZE);
  if (batches > 1) {
    self.logger.info('ZVUK: метаданные треков — ' + unique.length + ' id, пакетов ' + batches);
  }
  function fetchBatch(start) {
    if (start >= unique.length) {
      return libQ.resolve(requested.map(function (id) {
        return byId[String(id)];
      }).filter(function (x) { return x; }));
    }
    var chunk = unique.slice(start, start + TRACKS_BATCH_SIZE);
    return self._gql(Q_TRACKS, 'getTracks', { ids: chunk })
      .then(function (data) {
        (data.getTracks || []).forEach(function (t) {
          var item = trackToItem(t);
          if (item) { byId[String(t.id)] = self._applyBookMeta(item); }
        });
        return fetchBatch(start + TRACKS_BATCH_SIZE);
      });
  }
  return fetchBatch(0);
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

// v0.1.23: состав коллекции для сердечек у альбомов, исполнителей,
// плейлистов и подкастов. Кэш на 30 секунд, сбрасывается после лайка.
Zvuk.prototype._getLikedSets = function (force) {
  var self = this;
  var now = Date.now();
  if (!force && self._likedSets && (now - (self._likedSetsAt || 0)) < 30000) {
    return libQ.resolve(self._likedSets);
  }
  return self._gql(Q_COLLECTION_LIKED, 'userCollection', {})
    .then(function (data) {
      var collection = data.collection || {};
      var sets = {};
      ['tracks', 'releases', 'artists', 'playlists', 'podcasts', 'episodes'].forEach(function (key) {
        var set = {};
        (collection[key] || []).forEach(function (row) {
          if (row && row.id !== undefined && row.id !== null) { set[String(row.id)] = true; }
        });
        sets[key] = set;
      });
      self._likedSets = sets;
      self._likedSetsAt = Date.now();
      return sets;
    })
    .fail(function (e) {
      self.logger.warn('ZVUK: не удалось получить коллекцию для сердечек: ' + e);
      return { tracks: {}, releases: {}, artists: {}, playlists: {}, podcasts: {}, episodes: {} };
    });
};

Zvuk.prototype._invalidateLikedSets = function () {
  this._likedSets = null;
  this._likedSetsAt = 0;
};

// URI Звука → тип элемента коллекции Звука.
Zvuk.prototype._favouriteTargetFromUri = function (uri) {
  if (typeof uri !== 'string') { return null; }
  var m = uri.match(/^zvuk\/(track|release|artist|playlist|podcast)\/(\d+)(?:[\/?#]|$)/);
  return m ? { type: m[1], id: m[2] } : null;
};

// v0.1.22/0.1.23: отметка «сердечко» в Volumio дублируется в коллекцию Звука.
Zvuk.prototype._setLikedOnZvuk = function (type, id, liked) {
  var self = this;
  return self._gql(
    liked ? M_ADD_TO_COLLECTION : M_REMOVE_FROM_COLLECTION,
    liked ? 'addItemToCollection' : 'removeItemFromCollection',
    { id: String(id), type: type }
  );
};

// Локальное избранное Volumio: штатный путь ядра для service-трека.
Zvuk.prototype._addLocalFavourite = function (uri) {
  var self = this;
  var pm = self.commandRouter && self.commandRouter.playListManager;
  if (!pm || !pm.favouritesPlaylistFolder || typeof pm.commonAddToPlaylist !== 'function') {
    return libQ.resolve();
  }
  return pm.commonAddToPlaylist(pm.favouritesPlaylistFolder, 'favourites', 'zvuk', uri);
};

Zvuk.prototype.addToFavourites = function (data) {
  var self = this;
  var uri = data && data.uri;
  if (!uri) { return libQ.resolve(); }
  var target = self._favouriteTargetFromUri(uri);
  var addLocal = function () { return self._addLocalFavourite(uri); };

  // Радио, книги и прочие не-треки по-прежнему только локальное избранное.
  if (!target) { return addLocal(); }

  // Альбомы, исполнители, плейлисты и подкасты — только коллекция Звука:
  // для них в локальном избранном Volumio нет подходящего элемента.
  if (target.type !== 'track') {
    return self._setLikedOnZvuk(target.type, target.id, true)
      .then(function () { self._invalidateLikedSets(); })
      .fail(function (e) {
        self.logger.error('ZVUK: лайк ' + target.type + ' ' + target.id + ' не отправлен: ' + e);
        self.commandRouter.pushToastMessage('error', 'Звук',
          'Не удалось добавить в избранное Звука: ' + (e && e.message ? e.message : e));
      });
  }

  return self._setLikedOnZvuk('track', target.id, true)
    .then(function () {
      self._invalidateLikedSets();
      return addLocal();
    })
    .fail(function (e) {
      self.logger.error('ZVUK: лайк трека ' + target.id + ' не отправлен: ' + e);
      self.commandRouter.pushToastMessage('error', 'Звук',
        'Трек добавлен в избранное Volumio, но не отмечен в Звуке: ' + (e && e.message ? e.message : e));
      return addLocal();
    });
};

Zvuk.prototype.removeFromFavourites = function (data) {
  var self = this;
  var target = self._favouriteTargetFromUri(data && data.uri);
  if (!target) { return libQ.resolve(); }
  return self._setLikedOnZvuk(target.type, target.id, false)
    .then(function () { self._invalidateLikedSets(); })
    .fail(function (e) {
      self.logger.error('ZVUK: снятие лайка ' + target.type + ' ' + target.id + ' не отправлено: ' + e);
      self.commandRouter.pushToastMessage('error', 'Звук',
        'Не удалось убрать из избранного Звука: ' + (e && e.message ? e.message : e));
    });
};

// v0.1.26: свежие секции и фильтры Звука из /sapi/grid по токену пользователя.
Zvuk.prototype._resetUserCaches = function () {
  this._sapiGridCache = {};
  this._gridTitles = {};
  this._gridSectionTitles = {};
  this._likedSets = null;
  this._likedSetsAt = 0;
};

Zvuk.prototype._getSapiGrid = function (name, force) {
  var self = this;
  if (!self.token) {
    return libQ.reject(zvukAuthError('Токен не задан — введите его в настройках плагина Звук'));
  }
  var key = String(name);
  self._sapiGridCache = self._sapiGridCache || {};
  var cached = self._sapiGridCache[key];
  if (!force && cached && (Date.now() - cached.at) < 60000) {
    return libQ.resolve(cached.data);
  }
  return self._tinyGetJson(
    'https://zvuk.com/sapi/grid?name=' + encodeURIComponent(key),
    self.token, {}
  ).then(function (body) {
    var data = (body && body.result) || {};
    self._sapiGridCache[key] = { at: Date.now(), data: data };
    return data;
  });
};

Zvuk.prototype._gridItem = function (grid, row, liked, allowSynth) {
  if (!grid || !row) { return null; }
  var type = row.type;
  var id = row.id;
  if (id === undefined || id === null) { return null; }
  var key = String(id);
  liked = liked || {};

  if (type === 'playlist') {
    var p = (grid.playlists || {})[key];
    if (!p) {
      // Секция «Рекомендации» содержит синтез-плейлисты, которых нет в
      // ресурсах grid; они открываются через zvuk/synth/<id>.
      if (allowSynth) {
        return {
          service: 'zvuk', type: 'folder',
          title: 'Плейлист ' + key,
          icon: 'fa fa-list',
          uri: 'zvuk/synth/' + key
        };
      }
      return null;
    }
    if (!p.title) { return null; }
    var part = gridImage(p);
    return {
      service: 'zvuk',
      type: 'folder-with-favourites',
      favourite: !!(liked.playlists && liked.playlists[key]),
      title: fixMojibake(p.title),
      albumart: part,
      icon: part ? undefined : 'fa fa-list',
      uri: 'zvuk/playlist/' + key
    };
  }

  if (type === 'release') {
    var r = (grid.releases || {})[key];
    if (!r || !r.title) { return null; }
    var rart = gridImage(r);
    return {
      service: 'zvuk',
      type: 'folder-with-favourites',
      favourite: !!(liked.releases && liked.releases[key]),
      title: fixMojibake(r.title),
      artist: gridArtistNames(r),
      albumart: rart,
      icon: rart ? undefined : 'fa fa-music',
      uri: 'zvuk/release/' + key
    };
  }

  if (type === 'artist') {
    var a = (grid.artists || {})[key];
    if (!a || !a.title) { return null; }
    var aart = gridImage(a);
    return {
      service: 'zvuk',
      type: 'folder-with-favourites',
      favourite: !!(liked.artists && liked.artists[key]),
      title: fixMojibake(a.title),
      albumart: aart,
      icon: aart ? undefined : 'fa fa-user',
      uri: 'zvuk/artist/' + key
    };
  }

  if (type === 'track') {
    var t = (grid.tracks || {})[key];
    if (!t || !t.title) { return null; }
    var tart = gridImage(t);
    var ttitle = fixMojibake(t.title);
    return {
      service: 'zvuk',
      type: 'song',
      title: ttitle,
      name: ttitle,
      artist: gridArtistNames(t),
      album: fixMojibake(t.release_title || ''),
      albumart: tart,
      icon: tart ? undefined : 'fa fa-music',
      uri: 'zvuk/track/' + key,
      duration: t.duration || 0
    };
  }

  return null;
};

Zvuk.prototype._gridSectionItems = function (grid, section, liked, parentUri) {
  var self = this;
  var items = [];
  var allowSynth = !!(section && section.content && section.content.list === 'recommender_playlists');
  ((section && section.data) || []).forEach(function (row) {
    var item = self._gridItem(grid, row, liked, allowSynth);
    if (!item) { return; }
    if (item.type === 'song') { self._rememberMeta(item); }
    if (parentUri) {
      if (item.uri.indexOf('zvuk/playlist/') === 0) {
        self._plParents[item.uri.replace('zvuk/playlist/', '')] = parentUri;
      } else if (item.uri.indexOf('zvuk/release/') === 0) {
        self._releaseParents[item.uri.replace('zvuk/release/', '')] = parentUri;
      }
    }
    items.push(item);
  });
  return items;
};

Zvuk.prototype._gridSectionFolders = function (gridName, grid) {
  var self = this;
  var items = [];
  var sections = ((grid.page || {}).sections) || [];
  sections.forEach(function (section, index) {
    if (!section || !section.header || !section.header.title) { return; }
    if (section.type !== 'content' && section.type !== 'carousel') { return; }
    var data = section.data || [];
    if (!data.length) { return; }
    var allowSynth = !!(section.content && section.content.list === 'recommender_playlists');
    var supported = false;
    var art = '';
    for (var i = 0; i < data.length; i++) {
      var candidate = self._gridItem(grid, data[i], {}, allowSynth);
      if (!candidate) { continue; }
      supported = true;
      if (!art && candidate.albumart) { art = candidate.albumart; }
      if (art) { break; }
    }
    if (!supported) { return; }
    items.push({
      service: 'zvuk',
      type: 'folder',
      title: fixMojibake(section.header.title),
      albumart: art,
      icon: art ? undefined : 'fa fa-list',
      uri: 'zvuk/gridsection/' + encodeURIComponent(gridName) + '/' + index
    });
  });
  return items;
};

Zvuk.prototype._getRootSections = function (force) {
  var self = this;
  function safeGrid(name) {
    return self._getSapiGrid(name, force).fail(function (e) {
      self.logger.warn('ZVUK: grid ' + name + ': ' + e);
      return { page: { sections: [] } };
    });
  }
  return libQ.all([
    safeGrid('zvuk_grid_main'),
    safeGrid('zvuk_grid_new')
  ]).then(function (grids) {
    var items = [];
    var seen = {};
    function add(gridName, grid) {
      self._gridSectionFolders(gridName, grid).forEach(function (item) {
        if (seen[item.title]) { return; }
        seen[item.title] = true;
        items.push(item);
      });
    }
    add('zvuk_grid_main', grids[0]);
    add('zvuk_grid_new', grids[1]);
    return items;
  });
};

Zvuk.prototype._getGridCategories = function () {
  var self = this;
  return self._getSapiGrid('zvuk_grid_genres').then(function (grid) {
    var sections = ((grid.page || {}).sections) || [];
    var title = 'Жанры и настроения';
    var categorySection = null;
    sections.forEach(function (section) {
      if (section && section.header && section.header.title) {
        title = fixMojibake(section.header.title);
      }
      if (!categorySection && (section.data || []).some(function (row) {
        return row && row.action && row.action.url;
      })) {
        categorySection = section;
      }
    });
    self._gridTitles = self._gridTitles || {};
    var items = [];
    ((categorySection && categorySection.data) || []).forEach(function (row) {
      var name = gridActionName(row && row.action);
      if (!name || !row.title) { return; }
      self._gridTitles[name] = fixMojibake(row.title);
      var art = gridImage(row);
      items.push({
        service: 'zvuk',
        type: 'folder',
        title: fixMojibake(row.title),
        albumart: art,
        icon: art ? undefined : 'fa fa-music',
        uri: 'zvuk/grid/' + encodeURIComponent(name)
      });
    });
    return { title: title, items: items };
  });
};

Zvuk.prototype._getGridFlatItems = function (grid, parentUri) {
  var self = this;
  return self._getLikedSets().then(function (liked) {
    var items = [];
    var seen = {};
    (((grid.page || {}).sections) || []).forEach(function (section) {
      self._gridSectionItems(grid, section, liked, parentUri).forEach(function (item) {
        if (seen[item.uri]) { return; }
        seen[item.uri] = true;
        items.push(item);
      });
    });
    return items;
  });
};

Zvuk.prototype._getGridSection = function (gridName, index, parentUri) {
  var self = this;
  return libQ.all([
    self._getSapiGrid(gridName),
    self._getLikedSets()
  ]).then(function (results) {
    var grid = results[0];
    var liked = results[1];
    var section = ((((grid.page || {}).sections) || [])[index]) || null;
    if (!section) { return { title: 'Подборки', items: [] }; }
    var title = (section.header && section.header.title) || 'Подборки';
    return {
      title: fixMojibake(title),
      items: self._gridSectionItems(grid, section, liked, parentUri)
    };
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
      var ids = (p.tracks || []).filter(function (t) { return t && t.id !== null && t.id !== undefined; })
        .map(function (t) { return String(t.id); });
      return self._getTracksMeta(ids);
    });
};

// ---------- Исполнители (v0.0.20) ----------

// Список подписок из коллекции; v0.0.21: без кэша — новые подписки появляются сразу
Zvuk.prototype._getCollectionArtists = function () {
  var self = this;
  return self._gql(Q_COLLECTION_ARTISTS, 'getCollectionArtists', {})
    .then(function (data) {
      return ((data.collection || {}).artists) || [];
    })
    .fail(function (e) {
      self.logger.info('ZVUK: collection artists (full) failed, trying minimal: ' + e);
      return self._gql(Q_COLLECTION_ARTISTS_MIN, 'getCollectionArtists', {})
        .then(function (data) {
          return ((data.collection || {}).artists) || [];
        });
    });
};

// Релизы артиста; полный запрос с обложками и фолбэк без них
Zvuk.prototype._getArtistReleases = function (artistId) {
  var self = this;
  function pick(data) {
    var a = (data.getArtists || [])[0];
    if (!a) { throw new Error('Звук: артист не найден'); }
    return a;
  }
  return self._gql(Q_ARTIST, 'getArtist', { ids: [String(artistId)] })
    .then(pick)
    .fail(function (e) {
      self.logger.info('ZVUK: artist releases (full) failed, trying minimal: ' + e);
      return self._gql(Q_ARTIST_MIN, 'getArtist', { ids: [String(artistId)] }).then(pick);
    });
};

// Треки релиза: только id — метаданные добирает пакетный _getTracksMeta
Zvuk.prototype._getReleaseTracks = function (releaseId) {
  var self = this;
  return self._gql(Q_RELEASE, 'getRelease', { ids: [String(releaseId)] })
    .then(function (data) {
      var r = (data.getReleases || [])[0];
      if (!r) { throw new Error('Звук: релиз не найден'); }
      var tids = (r.tracks || [])
        .map(function (t) { return (t && t.id !== undefined) ? String(t.id) : null; })
        .filter(function (x) { return x; });
      return { release: r, trackIds: tids };
    });
};

// v0.1.2: Play на папке исполнителя — собираем треки всех его релизов.
// Повторы одного и того же трека из разных релизов не дублируем.
Zvuk.prototype._getArtistTracks = function (artistId) {
  var self = this;
  return self._getArtistReleases(artistId)
    .then(function (a) {
      var releases = [];
      var releaseSeen = {};
      ((a && a.releases) || []).forEach(function (r) {
        if (!r || r.id === undefined || r.id === null) { return; }
        var rid = String(r.id);
        if (releaseSeen[rid]) { return; }
        releaseSeen[rid] = true;
        releases.push(r);
      });
      if (!releases.length) { throw new Error('Звук: у артиста нет релизов'); }
      self.logger.info('ZVUK: исполнитель ' + artistId + ' — релизов ' + releases.length + ', собираем треки');
      return libQ.all(releases.map(function (r) {
        return self._getReleaseTracks(r.id)
          .then(function (res) { return res.trackIds || []; })
          .fail(function (e) {
            self.logger.warn('ZVUK: релиз ' + r.id + ' артиста ' + artistId + ' не прочитан: ' + e);
            return [];
          });
      }));
    })
    .then(function (groups) {
      var ids = [];
      var seen = {};
      groups.forEach(function (list) {
        (list || []).forEach(function (id) {
          var key = String(id);
          if (!seen[key]) {
            seen[key] = true;
            ids.push(key);
          }
        });
      });
      if (!ids.length) { throw new Error('Звук: в релизах артиста нет треков'); }
      self.logger.info('ZVUK: исполнитель ' + artistId + ' — уникальных треков ' + ids.length);
      return self._getTracksMeta(ids);
    });
};

// ---------- Альбомы и подкасты (v0.0.22), книги (v0.0.24) ----------

// Релизы из коллекции («Альбомы»); полный запрос с обложками и фолбэк без них
Zvuk.prototype._getCollectionReleases = function () {
  var self = this;
  return self._gql(Q_COLLECTION_RELEASES, 'getCollectionReleases', {})
    .then(function (data) {
      return ((data.collection || {}).releases) || [];
    })
    .fail(function (e) {
      self.logger.info('ZVUK: collection releases (full) failed, trying minimal: ' + e);
      return self._gql(Q_COLLECTION_RELEASES_MIN, 'getCollectionReleases', {})
        .then(function (data) {
          return ((data.collection || {}).releases) || [];
        });
    });
};

// Подкасты из коллекции; полный запрос с обложками и фолбэк без них
Zvuk.prototype._getCollectionPodcasts = function () {
  var self = this;
  return self._gql(Q_COLLECTION_PODCASTS, 'getCollectionPodcasts', {})
    .then(function (data) {
      return ((data.collection || {}).podcasts) || [];
    })
    .fail(function (e) {
      self.logger.info('ZVUK: collection podcasts (full) failed, trying minimal: ' + e);
      return self._gql(Q_COLLECTION_PODCASTS_MIN, 'getCollectionPodcasts', {})
        .then(function (data) {
          return ((data.collection || {}).podcasts) || [];
        });
    });
};

// Эпизоды подкаста: только id — метаданные добирает пакетный _getTracksMeta
Zvuk.prototype._getPodcastEpisodes = function (podcastId) {
  var self = this;
  return self._gql(Q_PODCAST, 'getPodcasts', { ids: [String(podcastId)] })
    .then(function (data) {
      var p = (data.getPodcasts || [])[0];
      if (!p) { throw new Error('Звук: подкаст не найден'); }
      var ids = (p.episodes || [])
        .map(function (e) { return (e && e.id !== undefined) ? String(e.id) : null; })
        .filter(function (x) { return x; });
      return { title: p.title || 'Подкаст', itemIds: ids };
    });
};

// Книги из коллекции; полный запрос с обложками и фолбэк без них
Zvuk.prototype._getCollectionBooks = function () {
  var self = this;
  return self._gql(Q_COLLECTION_BOOKS, 'getCollectionBooks', {})
    .then(function (data) {
      return ((data.collection || {}).books) || [];
    })
    .fail(function (e) {
      self.logger.info('ZVUK: collection books (full) failed, trying minimal: ' + e);
      return self._gql(Q_COLLECTION_BOOKS_MIN, 'getCollectionBooks', {})
        .then(function (data) {
          return ((data.collection || {}).books) || [];
        });
    });
};

// Главы книги: только id — метаданные добирает пакетный _getTracksMeta
// (разведка подтвердила: getTracks опознаёт главы книг как треки)
Zvuk.prototype._getBookChapters = function (bookId) {
  var self = this;
  return self._gql(Q_BOOK, 'getBooks', { ids: [String(bookId)] })
    .then(function (data) {
      var b = (data.getBooks || [])[0];
      if (!b) { throw new Error('Звук: книга не найдена'); }
      var ids = (b.chapters || [])
        .map(function (c) { return (c && c.id !== undefined) ? String(c.id) : null; })
        .filter(function (x) { return x; });
      // v0.0.37/0.0.38: помечаем главы при любом обращении — browse и explodeUri,
      // реестр жив на диске, мост включается с первого раза
      var self0 = self;
      var bmeta = { album: fixMojibake(b.title || 'Книга'), albumart: cover(b), bookId: String(bookId) }; // v0.0.55
      ids.forEach(function (id) {
        self0._bookChapters[id] = true;
        self0._bookMeta[id] = bmeta;
      });
      try {
        require('fs').mkdirSync(require('path').dirname(self0._bookChapterPath), { recursive: true });
        self0._atomicWrite(self0._bookChapterPath, JSON.stringify(self0._bookChapters));
        self0._atomicWrite(self0._bookMetaPath, JSON.stringify(self0._bookMeta));
      } catch (e) {
        self.logger.error('ZVUK: не удалось сохранить реестр глав книги: ' + e);
      }
      return { title: b.title || 'Книга', itemIds: ids };
    });
};

// ---------- Синтез-потоки (v0.0.15) ----------

// Прямая ссылка zvuk.com → service-ссылка плагина
Zvuk.prototype._webLinkToZvukUri = function (uri) {
  if (typeof uri !== 'string') { return null; }
  var m = uri.match(/^(https?:\/\/)?(www\.)?zvuk\.com\/(playlist|track)\/(\d+)/i);
  if (!m) { return null; }
  return 'zvuk/' + m[3] + '/' + m[4];
};

// Треки синтез-потока: id из synthesisPlaylist, метаданные — пакетный getTracks
Zvuk.prototype._getSynthTracks = function (synthId) {
  var self = this;
  return self._gql(Q_SYNTH, 'getSynth', { ids: [String(synthId)] })
    .then(function (data) {
      var p = (data.synthesisPlaylist || [])[0] || {};
      var tids = (p.tracks || [])
        .map(function (t) { return (t && t.id !== undefined) ? String(t.id) : null; })
        .filter(function (x) { return x; });
      if (!tids.length) { return []; }
      return self._getTracksMeta(tids);
    });
};

// ---------- Воспроизведение ----------

// v0.0.69: персональный поток — порция треков (как на сайте Звука)
// v0.0.73: полный словарь фильтров — снят с сайта по HAR (снимки 6–14):
//  - «Язык и вокал» — один выбор: если выбран язык, vocal всегда 1; «Без слов» — vocal 0 без языка;
//  - популярность — null (как сайт) / 0 / 1;
//  - настроение — строка energy:X,fun:Y; крайности и центр сайт шлёт целыми/короткими (1, 0, 0.5, 0.99);
//  - жанры — массив {name, type:'LVL1'}; не отмечено ничего — поле не шлём.
Zvuk.prototype._getWaveOptions = function (streamIdx) {
  var self = this;
  var opts = {};
  // v0.0.92: фильтры — из указанного потока; без индекса — из активного (старые ключи wave_* — резерв)
  var st = null;
  if (streamIdx !== undefined && streamIdx !== null && isFinite(Number(streamIdx))) {
    var sd = self._streamsLoad() || self._streamsMigrate();
    if (sd && sd.streams[Number(streamIdx)]) { st = sd.streams[Number(streamIdx)]; }
  }
  if (!st) { try { st = self._streamsGetActive(); } catch (e) { st = null; } }
  function g(key, def) {
    if (st && st[key] !== undefined && st[key] !== null && st[key] !== '') { return st[key]; }
    var v = self.config.get('wave_' + key);
    return (v === undefined || v === null || v === '') ? def : v;
  }
  var lv = g('langvocal', 'all');
  if (lv === 'foreign') { opts.language = 'foreign'; opts.vocal = 1; }
  else if (lv === 'russian') { opts.language = 'russian'; opts.vocal = 1; }
  else if (lv === 'instrumental') { opts.vocal = 0; }
  var pop = String(g('popular', 'null'));
  opts.popular = (pop === '0') ? 0 : (pop === '1') ? 1 : null;
  var MOOD_F   = { sad: 0, neutral: 0.5, fun: 1 };
  var ENERGY_E = { calm: 0, neutral: 0.5, energy: 1 };
  var mSel = g('mood', 'neutral');
  var f = MOOD_F[mSel]; if (f === undefined) { f = 0.5; }
  var eSel = g('energy', 'neutral');
  var e = ENERGY_E[eSel]; if (e === undefined) { e = 0.5; }
  function fmtWave(v) {
    var s = (Math.round(v * 100) / 100).toFixed(2);
    s = s.replace(/\.?0+$/, '');
    return s;
  }
  opts.mood = 'energy:' + fmtWave(e) + ',fun:' + fmtWave(f);
  var gOn;
  if (st && st.genres && typeof st.genres === 'object') {
    gOn = WAVE_GENRES.filter(function (x) { return st.genres[x.name] !== false; });
  } else {
    gOn = WAVE_GENRES.filter(function (x) { return self.config.get('wave_g_' + x.name) !== false; });
  }
  if (gOn.length > 0 && gOn.length < WAVE_GENRES.length) {
    opts.genre = gOn.map(function (x) { return { name: x.name, type: 'LVL1' }; });
  }
  return opts;
};

Zvuk.prototype._getPersonalWave = function (first, streamIdx) {
  var self = this;
  var f = first || WAVE_BATCH;
  var opts = self._getWaveOptions(streamIdx);
  self.logger.info('ZVUK: wave — порция ' + f + ', фильтры: ' + JSON.stringify(opts));
  return self._gql(Q_PERSONAL_WAVE, 'getPersonalWave', {
    waveSrc: 'AMAZME',
    first: f,
    options: opts
  }).then(function (data) {
    var rows = data.personalWaveContent || [];
    if (!rows.length) { throw new Error('Звук: персональный поток вернул пусто'); }
    // отсеиваем уже исполненные в этой сессии потока
    var fresh = rows.filter(function (t) { return !self._waveSeen[String(t.id)]; });
    if (!fresh.length) { self._waveSeen = {}; fresh = rows; } // всё уже играли — сброс памяти
    fresh.forEach(function (t) { self._waveSeen[String(t.id)] = true; });
    return self._getTracksMeta(fresh.map(function (t) { return String(t.id); }));
  });
};

// v0.0.69: дозаправка очереди потока — когда до конца очереди остался один трек
Zvuk.prototype._waveTick = function (state) {
  var self = this;
  if (!self._waveActive || self._waveRefilling) { return; }
  try {
    var sm = self.commandRouter.stateMachine;
    var q = sm && sm.state && sm.state.queue;
    if (!Array.isArray(q) || !q.length) { return; }
    var pos = (state && state.position !== undefined && state.position !== null) ? state.position : -1;
    if (q.length - (pos + 1) > 1) { return; }
    self._waveRefilling = true;
    self.logger.info('ZVUK: wave — дозаправка очереди (осталось ' + (q.length - pos - 1) + ')');
    self._getPersonalWave(WAVE_BATCH, self._wavePlayingIdx)
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        var cr = self.commandRouter;
        var add = null;
        if (typeof cr.addQueueItems === 'function') { add = cr.addQueueItems(items); }
        else if (sm && typeof sm.addQueueItems === 'function') { add = sm.addQueueItems(items); }
        if (!add) { self.logger.warn('ZVUK: wave — addQueueItems не найден'); return libQ.resolve(); }
        return add;
      })
      .then(function () { self.logger.info('ZVUK: wave — порция долита в очередь'); })
      .fail(function (e) { self.logger.error('ZVUK: wave дозаправка: ' + e); })
      .done(function () { self._waveRefilling = false; });
  } catch (e) { self._waveRefilling = false; }
};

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

  // v0.0.69: не-wave запуск глушит дозаправку потока
  if (uri !== 'zvuk/wave/play' && uri !== 'zvuk/wave' && !/^zvuk\/wave\/\d+$/.test(uri)) { self._waveActive = false; self._wavePlayingIdx = null; } // v0.0.92: уход с волны — сброс потока воспроизведения

  if (self._trackIdFromUri(uri)) {
    var tid = self._trackIdFromUri(uri);
    if (self._metaCache[tid]) {
      self._applyBookMeta(self._metaCache[tid]);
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
  } else if (uri.indexOf('zvuk/synth/') === 0) {
    self._getSynthTracks(uri.replace('zvuk/synth/', ''))
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve(items);
      })
      .fail(function (e) { defer.reject(e); });
  } else if (uri.indexOf('zvuk/artist/') === 0) {
    // v0.1.2: Play на папке исполнителя — все треки всех его релизов
    self._getArtistTracks(uri.replace('zvuk/artist/', ''))
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve(items);
      })
      .fail(function (e) { defer.reject(e); });
  } else if (uri.indexOf('zvuk/release/') === 0) {
    // v0.0.20: воспроизведение релиза целиком — через штатную очередь Volumio
    self._getReleaseTracks(uri.replace('zvuk/release/', ''))
      .then(function (res) {
        return self._getTracksMeta(res.trackIds);
      })
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve(items);
      })
      .fail(function (e) { defer.reject(e); });
  } else if (uri.indexOf('zvuk/podcast/') === 0) {
    // v0.0.22: эпизоды подкаста играются штатными треками (разведка это подтвердила)
    self._getPodcastEpisodes(uri.replace('zvuk/podcast/', ''))
      .then(function (res) {
        return self._getTracksMeta(res.itemIds);
      })
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve(items);
      })
      .fail(function (e) { defer.reject(e); });
  } else if (uri.indexOf('zvuk/book/') === 0) {
    // v0.0.24: главы книги играются штатными треками (разведка это подтвердила)
    // v0.0.56: bookId объявлен (регрессия 0.0.55: ReferenceError убивал PLAY на обложке);
    // суффиксы /resume и /start управляют поведением запуска
    var uriB = uri.split('?')[0];
    var bookId = uriB.replace('zvuk/book/', '').replace(/\/(resume|start)$/, '');
    var bookMode = /\/resume$/.test(uriB) ? 'resume' : (/\/start$/.test(uriB) ? 'start' : 'plain');
    self._getBookChapters(bookId)
      .then(function (res) {
        res.itemIds.forEach(function (id) { self._bookChapters[String(id)] = true; });
        try { fs.mkdirSync(path.dirname(self._bookChapterPath), { recursive: true }); } catch (e) { /* best-effort */ }
        try { self._atomicWrite(self._bookChapterPath, JSON.stringify(self._bookChapters)); } catch (e) { /* best-effort */ }
        return self._getTracksMeta(res.itemIds);
      })
      .then(function (items) {
        items.sort(chapterCompare); // v0.0.25: главы по порядку
        self._pendingBookSeek = null;
        // v0.0.56: resume — явный /resume, либо обычный uri книги с живой закладкой;
        // /start всегда играет с первой главы
        var wantResume = (bookMode === 'resume') || (bookMode === 'plain' && self._bookMarks[String(bookId)]);
        if (bookMode === 'start') { wantResume = false; }
        if (wantResume) { self._applyBookResume(items, bookId); }
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve(items);
      })
      .fail(function (e) { defer.reject(e); });
  } else if (uri === 'zvuk/wave/play' || uri === 'zvuk/wave' || /^zvuk\/wave\/\d+$/.test(uri)) {
    // v0.0.92: запуск персонального потока — играет поток своей папки (zvuk/wave/N)
    var _playIdx = (/^zvuk\/wave\/(\d+)$/.exec(uri) || [])[1];
    _playIdx = (_playIdx === undefined) ? null : parseInt(_playIdx, 10);
    self._waveActive = true;
    self._waveSeen = {}; // новая сессия потока — память повторов сбрасывается
    self._wavePlayingIdx = _playIdx;
    if (_playIdx !== null) {
      var _sd = self._streamsLoad() || self._streamsMigrate();
      if (_sd && _sd.streams[_playIdx] && _sd.active !== _playIdx) { _sd.active = _playIdx; self._streamsSave(_sd); }
    }
    self._getPersonalWave(WAVE_BATCH, _playIdx)
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve(items);
      })
      .fail(function (e) { self.logger.error('ZVUK: wave — ошибка запроса: ' + e); self._waveActive = false; defer.reject(e); });
  } else if (uri.indexOf('zvuk/radio/') === 0) {
    // v0.0.26: радиостанция — одиночный элемент очереди, играет через clearAddPlayTrack
    self.radio.getStation(uri.replace('zvuk/radio/', ''))
      .then(function (st) {
        var nm = st.name || 'Радио';
        var dash = nm.indexOf(' - ');
        defer.resolve([{
          service: 'zvuk',
          type: 'song',
          title: dash > 0 ? nm.slice(0, dash) : nm,
          artist: dash > 0 ? nm.slice(dash + 3) : 'Радио',
          albumart: st.image && st.image.src ? st.image.src : undefined,
          icon: (st.image && st.image.src) ? undefined : 'fa fa-bullhorn',
          uri: uri
        }]);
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
  if (track && track.uri && track.uri.indexOf('zvuk/radio/') === 0) {
    // v0.0.26: радио — свой путь воспроизведения
    return self._playRadio(track, defer);
  }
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
      // v0.0.35: главы книг идут через локальный мост ffmpeg без ID3-тегов —
      // битые теги CP1251 физически не доходят до MPD, перетирать нечем
      if (self._bookChapters[String(trackId)]) {
        return self.radio.startCleanBridge(url)
          .then(function (burl) {
            // v0.0.39: броня — если старый radio.js резолвит объектом, строим строку сами
            if (burl && typeof burl === 'object' && burl.port) {
              burl = 'http://127.0.0.1:' + burl.port + '/zvuk-book';
            }
            self.logger.info('ZVUK: глава книги — мост без ID3 на ' + burl);
            self._bookBridgeActive = true;
            return burl;
          })
          .fail(function (e) {
            self.logger.warn('ZVUK: мост книги не поднялся (' + e + ') — играем прямую ссылку, догляд подстрахует');
            self._bookBridgeActive = false;
            return url;
          });
      }
      self._bookBridgeActive = false;
      return url;
    })
    .then(function (playUrl) {
      self.logger.info('ZVUK: playing track ' + trackId + ' (' + playUrl.split('?')[0].split('/').slice(-1)[0] + ')');
      // v0.0.26: играется обычный трек — ffmpeg-мосты радио не нужны
      self._radioNow = null;
      self._radioStreamUrl = null;
      try { self.radio.stopAllBridges(); } catch (e) { /* best-effort */ }
      if (!self._bookBridgeActive) { try { self.radio.stopBookBridge(); } catch (e) { /* best-effort */ } } // v0.0.36: мост главы не трогаем, прежний — гасим
      self._rememberMeta(track);
      // v0.0.34/0.0.35: играемая ссылка (мост для глав или прямая) → трек
      self._streamToTrack[playUrl] = trackId;
      // v0.0.32: запоминаем играемый трек — для плановых ретагов
      self._retagInfo = { trackId: trackId, title: track.title, artist: track.artist, album: track.album, uri: playUrl };

      return mpd.sendMpdCommand('stop', [])
        .then(function () { return mpd.sendMpdCommand('clear', []); })
        .then(function () { return mpd.sendMpdCommand('addid "' + playUrl + '"', []); })
        .then(function (resp) {
          // mpd отвечает { Id: N } (Volumio-обёртка); у исходного ответа — songid в data
          var songid = (resp && resp.Id !== undefined) ? resp.Id :
                       (resp && resp.data && resp.data.songid);
          if (songid === undefined) {
            self.logger.warn('ZVUK: addid без Id в ответе: ' +
              JSON.stringify(resp).slice(0, 200) + ' — играем без тегов');
            return libQ.resolve();
          }
          if (self._retagInfo) { self._retagInfo.songid = songid; }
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
        .then(function () {
          // v0.0.55: seek закладки — сразу после play в командной цепочке MPD:
          // MPD выполняет команды по очереди, «ловить момент» не нужно
          var pid = self._pendingBookSeek;
          self._pendingBookSeek = null;
          if (pid && String(pid.chapterId) === String(trackId)) {
            var sid0 = self._retagInfo && self._retagInfo.songid;
            if (sid0 !== undefined) {
              return mpd.sendMpdCommand('seekid ' + sid0 + ' ' + Math.floor(pid.seek), [])
                .then(function () {
                  self.logger.info('ZVUK: resume книги — seek на ' + Math.floor(pid.seek) + ' с (сохранено ' + pid.saved + ', откат ' + pid.rollback + ' с)');
                })
                .fail(function (e) { self.logger.warn('ZVUK: resume seek не прошёл (' + e + ') — глава играет с начала'); });
            } else {
              self.logger.warn('ZVUK: resume книги — songid неизвестен, играем главу с начала');
            }
          }
          return libQ.resolve();
        })
        .then(function () { self._scheduleRetags(); defer.resolve({}); })
        .fail(function (e) { defer.reject(e); });
    })
    .fail(function (e) {
      self.logger.error('ZVUK: clearAddPlayTrack failed: ' + e);
      self.commandRouter.pushToastMessage('error', 'Звук', 'Не удалось получить ссылку на поток');
      defer.reject(e);
    });

  return defer.promise;
};

// v0.0.26: воспроизведение радиостанции — прямой поток в MPD напрямую,
// HLS через локальный ffmpeg-мост (MPD сам HLS не поднимает).
Zvuk.prototype._playRadio = function (track, defer) {
  var self = this;
  var rid = track.uri.replace('zvuk/radio/', '');
  self._waveActive = false; self._wavePlayingIdx = null; // v0.0.69: радио глушит дозаправку потока
  // v0.1.7: перед новой станцией гасим прежние радио- и книжный мосты.
  // Для прямого потока resolveStream() сам их не останавливает.
  try { self.radio.stopAllBridges(); } catch (e) { /* best-effort */ }
  try { self.radio.stopBookBridge(); } catch (e) { /* best-effort */ }
  self._bookBridgeActive = false;

  self.radio.loadCatalog().then(function (cat) {
    var st = null;
    for (var i = 0; i < cat.length; i++) {
      if (String(cat[i].id) === String(rid)) { st = cat[i]; break; }
    }
    if (!st) { throw new Error('радиостанция не найдена'); }
    return self.radio.resolveStream(st).then(function (url) {
      var nm = st.name || 'Радио';
      var dash = nm.indexOf(' - ');
      var title = dash > 0 ? nm.slice(0, dash) : nm;
      var artist = dash > 0 ? nm.slice(dash + 3) : 'Радио';
      var art = st.image && st.image.src ? st.image.src : undefined;

      self._radioNow = { title: title, artist: artist, albumart: art, uri: track.uri };
      self._radioStreamUrl = url;
      self._streamToTrack[url] = track.uri;
      self.logger.info('ZVUK-RADIO: играем «' + title + '» через ' + url);

      var mpd = self.mpdPlugin || self.commandRouter.pluginManager.getPlugin('music_service', 'mpd');
      if (!mpd || typeof mpd.sendMpdCommand !== 'function') {
        throw new Error('mpd plugin недоступен');
      }
      return mpd.sendMpdCommand('stop', [])
        .then(function () { return mpd.sendMpdCommand('clear', []); })
        .then(function () { return mpd.sendMpdCommand('addid "' + url + '"', []); })
        .then(function (resp) {
          var songid = (resp && resp.Id !== undefined) ? resp.Id :
                       (resp && resp.data && resp.data.songid);
          if (songid === undefined) { return libQ.resolve(); }
          return mpd.sendMpdCommandArray([
            { command: 'addtagid', parameters: [songid, 'title', title] },
            { command: 'addtagid', parameters: [songid, 'artist', artist] }
          ]);
        })
        .then(function () {
          self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
          return mpd.sendMpdCommand('play', []);
        });
    });
  })
  .then(function () { defer.resolve({}); })
  .fail(function (e) {
    try { self.radio.stopAllBridges(); } catch (e2) { /* best-effort */ }
    try { self.radio.stopBookBridge(); } catch (e2) { /* best-effort */ }
    self._bookBridgeActive = false;
    self.logger.error('ZVUK-RADIO: play failed: ' + e);
    self.commandRouter.pushToastMessage('error', 'Звук', 'Не удалось запустить радио: ' + e.message);
    defer.reject(e);
  });
};

// ---------- Управление воспроизведением ----------
// Тонкие обёртки над mpd-контроллером, как в эталоне Яндекс.Музыки:
// сначала consume-режим, затем команда mpd.

Zvuk.prototype.pause = function () {
  var self = this;
  try { self._saveBookMarkNow(); } catch (e) { /* best-effort */ } // v0.0.55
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
  try { self._saveBookMarkNow(); } catch (e) { /* best-effort */ } // v0.0.55
  self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
  return self.mpdPlugin.stop();
};

Zvuk.prototype.next = function () {
  var self = this;
  try { self._saveBookMarkNow(); } catch (e) { /* best-effort */ } // v0.0.55
  self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
  return self.mpdPlugin.next();
};

Zvuk.prototype.previous = function () {
  var self = this;
  try { self._saveBookMarkNow(); } catch (e) { /* best-effort */ } // v0.0.55
  self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
  return self.mpdPlugin.previous();
};

Zvuk.prototype.seek = function (timepos) {
  var self = this;
  self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
  return self.mpdPlugin.seek(timepos);
};

// ---------- v0.0.56: строки запуска книги ----------

// Общий resume: очередь начинается с главы-закладки, дальше по порядку;
// протухшая закладка (главы нет в реестре) удаляется
Zvuk.prototype._applyBookResume = function (items, bookId) {
  var self = this;
  var mark = self._bookMarks[String(bookId)];
  if (!mark) { return false; }
  var idx = -1;
  for (var i = 0; i < items.length; i++) {
    var iid = self._trackIdFromUri(items[i] && items[i].uri);
    if (String(iid) === String(mark.chapterId)) { idx = i; break; }
  }
  if (idx < 0) {
    delete self._bookMarks[String(bookId)];
    self._saveBookMarks();
    self.logger.info('ZVUK: протухшая закладка книги ' + bookId + ' удалена (главы нет в реестре)');
    return false;
  }
  var chapterItem = items[idx];
  var rollback = Math.floor(Math.random() * 16);
  var seekPos = Math.max(0, Math.floor(mark.seek) - rollback);
  self._pendingBookSeek = { chapterId: String(mark.chapterId), seek: seekPos, saved: Math.floor(mark.seek), rollback: rollback };
  items.splice(idx, 1);
  items.unshift(chapterItem);
  self.logger.info('ZVUK: resume книги — очередь начинается с главы-закладки («' + (chapterItem.title || '') + '») — seek на ' + seekPos + ' с (сохранено ' + Math.floor(mark.seek) + ', откат ' + rollback + ' с)');
  return true;
};

// Строка запуска для шапки списка глав (browse): только дисплей, очередь не трогает.
// Uri — книги (resume|start), при тапе плагин сам построит очередь и seek.
// Псевдо-строки в кэш меты не попадают: _trackIdFromUri не распознаёт zvuk/book/ uri
Zvuk.prototype._buildBookStartRow = function (items, bookId, bookTitle) {
  var self = this;
  var mark = self._bookMarks[String(bookId)];
  var cover = (items[0] && items[0].albumart) ? items[0].albumart : undefined;
  if (mark) {
    var ago = self._timeSince(mark.updatedAt);
    var chap = mark.chapterTitle ? String(mark.chapterTitle) : 'глава';
    return {
      service: 'zvuk', type: 'song',
      title: BOOK_RESUME_TITLE,
      subtitle: ago + ' · ' + chap,
      albumart: cover,
      uri: 'zvuk/book/' + bookId + '/resume?t=' + Date.now()
    };
  }
  return {
    service: 'zvuk', type: 'song',
    title: BOOK_START_TITLE,
    subtitle: 'с первой главы' + (bookTitle ? ' · ' + bookTitle : ''),
    albumart: cover,
    uri: 'zvuk/book/' + bookId + '/start?t=' + Date.now()
  };
};

// «N мин назад» из отметки времени закладки
Zvuk.prototype._timeSince = function (ts) {
  if (!ts) { return 'недавно'; }
  var sec = Math.floor((Date.now() - Number(ts)) / 1000);
  if (sec < 0) { sec = 0; }
  if (sec < 60) { return 'только что'; }
  var min = Math.floor(sec / 60);
  if (min < 60) { return min + ' мин назад'; }
  var hr = Math.floor(min / 60);
  if (hr < 24) { return hr + ' ч назад'; }
  var day = Math.floor(hr / 24);
  return day + ' дн назад';
};

// ---------- v0.0.55: закладки книг — автосейв и resume ----------

// ---------- v0.0.58: безопасная загрузка и атомарная запись (общие) ----------

// Безопасное чтение JSON: битый файл изолируется в .corrupt, плагин продолжает работу
Zvuk.prototype._loadJsonSafe = function (filePath, label) {
  var self = this;
  try {
    if (!fs.existsSync(filePath)) { return null; }
    var parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return (parsed && typeof parsed === 'object') ? parsed : null;
  } catch (e) {
    try {
      var corrupt = filePath + '.corrupt';
      if (fs.existsSync(corrupt)) { try { fs.unlinkSync(corrupt); } catch (e2) { /* best-effort */ } }
      fs.renameSync(filePath, corrupt);
      self.logger.error('ZVUK: ' + label + ': файл повреждён (' + e + ') — отложен в ' + corrupt);
    } catch (e3) {
      self.logger.error('ZVUK: ' + label + ': файл повреждён и не отложен: ' + e3);
    }
    return null;
  }
};

// Атомарная запись любого файла (tmp + rename): обрыв питания не оставит битого файла
Zvuk.prototype._atomicWrite = function (filePath, dataStr) {
  var self = this;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    var tmp = filePath + '.tmp';
    fs.writeFileSync(tmp, dataStr);
    fs.renameSync(tmp, filePath);
  } catch (e) {
    self.logger.error('ZVUK: атомарная запись ' + filePath + ' не удалась: ' + e);
  }
};


// ===== v0.0.81: хранилище потоков «Мои потоки» =====
// Файл streams.json рядом с конфигом: { active: <индекс>, streams: [...] }
Zvuk.prototype._streamsPath = '/data/configuration/music_service/zvuk/streams.json';

Zvuk.prototype._streamsLoad = function () {
  var self = this;
  var data = self._loadJsonSafe(self._streamsPath, 'streams');
  if (data && Array.isArray(data.streams) && data.streams.length) {
    if (typeof data.active !== 'number' || data.active < 0 || data.active >= data.streams.length) { data.active = 0; }
    return data;
  }
  return null;
};

Zvuk.prototype._streamsSave = function (data) {
  var self = this;
  self._atomicWrite(self._streamsPath, JSON.stringify(data, null, 2));
  // v0.0.94: иконки потоков пересобираются при любом изменении списка
  try {
    WaveIcons.buildAll(data, WAVE_GENRES);
  } catch (e) {
    self.logger.warn('ZVUK: иконки потоков не пересобраны: ' + e);
  }
};

// Снимок текущей волны из старых ключей config — источник миграции и зеркала
Zvuk.prototype._streamFromConfig = function (name) {
  var self = this;
  var genres = {};
  WAVE_GENRES.forEach(function (x) { genres[x.name] = self.config.get('wave_g_' + x.name) !== false; });
  return {
    name: name || 'Поток 1',
    langvocal: self.config.get('wave_langvocal') || 'all',
    popular: self.config.get('wave_popular') || 'null',
    mood: self.config.get('wave_mood') || 'neutral',
    energy: self.config.get('wave_energy') || 'neutral',
    genres: genres
  };
};

// Разовая миграция: если streams.json нет — текущая волна становится «Поток 1»
Zvuk.prototype._streamsMigrate = function () {
  var self = this;
  var data = self._streamsLoad();
  if (data) { return data; }
  data = { active: 0, streams: [self._streamFromConfig('Поток 1')] };
  self._streamsSave(data);
  self.logger.info('ZVUK: миграция потоков — текущая волна сохранена как «Поток 1»');
  return data;
};

Zvuk.prototype._streamsGetActive = function () {
  var self = this;
  var data = self._streamsLoad() || self._streamsMigrate();
  return data.streams[data.active] || data.streams[0];
};

// v0.0.89: добавить поток с указанным именем; пустое или занятое имя → «Поток N»
Zvuk.prototype._streamsAdd = function (name) {
  var self = this;
  var data = self._streamsLoad() || self._streamsMigrate();
  var clean = String(name || '').trim();
  var names = {};
  data.streams.forEach(function (st) { names[String(st.name || '').trim()] = 1; });
  if (!clean || names[clean]) {
    var n = 1;
    while (names['Поток ' + n]) { n++; }
    clean = 'Поток ' + n;
  }
  var st = self._streamFromConfig(clean);
  WAVE_GENRES.forEach(function (x) { st.genres[x.name] = false; });
  data.streams.push(st);
  self._streamsSave(data);
  self.logger.info('ZVUK: поток «' + clean + '» добавлен (всего потоков: ' + data.streams.length + ')');
  return clean;
};

// v0.0.89: удалить поток по индексу; последний удалить нельзя
Zvuk.prototype._streamsRemove = function (idx) {
  var self = this;
  var data = self._streamsLoad() || self._streamsMigrate();
  var i = Number(idx);
  if (!data.streams[i]) { return { ok: false, reason: 'notfound' }; }
  if (data.streams.length <= 1) { return { ok: false, reason: 'last' }; }
  var name = data.streams[i].name || ('Поток ' + (i + 1));
  data.streams.splice(i, 1);
  if (data.active >= data.streams.length) { data.active = data.streams.length - 1; }
  else if (i < data.active) { data.active = data.active - 1; }
  var sel = Number(self.config.get('wave_stream_sel'));
  if (isFinite(sel) && sel >= 0) {
    if (sel >= data.streams.length) { sel = data.streams.length - 1; }
    else if (i < sel) { sel = sel - 1; }
    self.config.set('wave_stream_sel', sel);
  }
  self._streamsSave(data);
  self.logger.info('ZVUK: поток «' + name + '» удалён (осталось потоков: ' + data.streams.length + ')');
  return { ok: true, name: name };
};

// v0.0.91: редактор потока — кнопки «Настроить: …» в секции фильтров
Zvuk.prototype._attachEditStream = function (idx) {
  var self = this;
  if (typeof self['editStream' + idx] === 'function') { return; }
  self['editStream' + idx] = function () {
    var d = self._streamsLoad() || self._streamsMigrate();
    if (!d.streams[idx]) {
      self.commandRouter.pushToastMessage('warning', 'Звук', 'Поток не найден — обновите страницу настроек');
      return libQ.resolve();
    }
    self.config.set('wave_stream_sel', idx);
    self.commandRouter.pushToastMessage('success', 'Звук',
      'Редактируется поток «' + (d.streams[idx].name || ('Поток ' + (idx + 1))) + '» — фильтры ниже теперь его');
    self._pushUIConfig();
    return libQ.resolve();
  };
};

// Зеркало настроек: после «Сохранить» значения едут в указанный поток
// (v0.0.90: без аргумента — в активный; с индексом — в выбранный в фильтрах)
Zvuk.prototype._streamsMirrorFromConfig = function (targetIdx) {
  var self = this;
  var data = self._streamsLoad();
  if (!data) { return; }
  var t = data.active;
  if (typeof targetIdx === 'number' && isFinite(targetIdx) && targetIdx >= 0 && data.streams[targetIdx]) { t = targetIdx; }
  var cur = data.streams[t];
  if (!cur) { return; }
  var fresh = self._streamFromConfig(cur.name);
  if (JSON.stringify(fresh) !== JSON.stringify(cur)) {
    data.streams[t] = fresh;
    self._streamsSave(data);
    self.logger.info('ZVUK: поток «' + cur.name + '» обновлён из настроек');
  }
};

// Атомарная запись закладок на диск (tmp + rename): выключение питания не оставит битого файла
Zvuk.prototype._saveBookMarks = function () {
  var self = this;
  try {
    fs.mkdirSync(path.dirname(self._bookMarksPath), { recursive: true });
    var tmp = self._bookMarksPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(self._bookMarks));
    fs.renameSync(tmp, self._bookMarksPath);
  } catch (e) { self.logger.error('ZVUK: сохранение закладок не удалось: ' + e); }
};

// Мгновенное сохранение текущего места (пауза/стоп/next/previous/onStop)
Zvuk.prototype._saveBookMarkNow = function () {
  var self = this;
  try {
    self._saveBookMarkFromState(self.commandRouter.stateMachine.getState());
  } catch (e) { /* best-effort */ }
};

// Нормализация позиции: Volumio отдаёт seek в миллисекундах (подтверждено логами),
// но сверяем с длительностью главы — если «сырое» значение превышает длительность, это мс
Zvuk.prototype._normalizeSeek = function (raw, duration) {
  var r = Number(raw);
  if (!isFinite(r) || r < 0) { return 0; }
  var dur = Number(duration);
  if (isFinite(dur) && dur > 0 && r > dur) { r = Math.round(r / 1000); }
  if (isFinite(dur) && dur > 0 && r > dur) { r = dur; }
  return Math.floor(r);
};

// Из состояния Volumio: играет ли глава книги, её id, позиция и длительность
Zvuk.prototype._bookPlayingFromState = function (state) {
  var self = this;
  if (!state || state.status !== 'play') { return null; }
  var uri = state.uri || '';
  var tid = self._trackIdFromUri(uri);
  // v0.0.58: в состоянии плеера глава приходит как мост (http://127.0.0.1:PORT/zvuk-book) —
  // резолвим по карте потоков, иначе автосейв закладок никогда не срабатывает
  if (!tid && typeof uri === 'string' && uri.indexOf('http') === 0) {
    tid = self._streamToTrack[uri] || null;
    if (!tid) {
      var baseU = uri.split('?')[0];
      for (var sk in self._streamToTrack) {
        if (sk === uri) { continue; }
        if (sk.split('?')[0] === baseU) { tid = self._streamToTrack[sk]; break; }
      }
    }
  }
  if (!tid || !self._bookChapters[String(tid)]) { return null; }
  return { chapterId: String(tid), seek: self._normalizeSeek(state.seek, state.duration), duration: Number(state.duration) || 0 };
};

// Запись закладки из состояния (тики автосейва и мгновенные сохранения)
Zvuk.prototype._saveBookMarkFromState = function (state) {
  var self = this;
  try {
    var info = self._bookPlayingFromState(state);
    if (!info) { return; }
    // у самого конца главы не пишем — иначе книга «допроигрывается» сама
    if (info.duration > 0 && info.seek > info.duration - 10) { return; }
    var meta = (self._bookMeta && self._bookMeta[info.chapterId]) || {};
    var bookId = meta.bookId;
    if (!bookId) {
      // для глав из старого реестра bookId подтянется при первом открытии книги
      self.logger.info('ZVUK: закладка отложена — у главы нет bookId (откройте книгу, он подтянется)');
      return;
    }
    var prev = self._bookMarks[bookId];
    if (prev && String(prev.chapterId) === info.chapterId && Math.abs((prev.seek || 0) - info.seek) < 2) { return; } // без сдвига — диск не трогаем
    var bookTitle = meta.album || (prev && prev.bookTitle) || '';
    var chTitle = state.title || (prev && String(prev.chapterId) === info.chapterId && prev.chapterTitle) || '';
    self._bookMarks[bookId] = {
      chapterId: info.chapterId,
      seek: info.seek,
      bookTitle: bookTitle,
      chapterTitle: chTitle,
      updatedAt: Date.now()
    };
    self._saveBookMarks();
    self.logger.info('ZVUK: закладка — ' + info.seek + ' с (длительность ' + info.duration + ' с, raw ' + (state.seek !== undefined ? state.seek : '?') + ')');
  } catch (e) { self.logger.error('ZVUK: закладка не записана: ' + e); }
};

// Тик автосейва: раз в 10 с, пишет только при сдвиге позиции
Zvuk.prototype._bookMarksTick = function () {
  var self = this;
  try {
    self._saveBookMarkFromState(self.commandRouter.stateMachine.getState());
  } catch (e) { /* best-effort */ }
};

// Чистка: сверяем закладки с сердечками (тем же запросом, что наполняет папку «Книги»).
// Пустой или не полученный список — чистка откладывается, ничего не сносим
Zvuk.prototype._cleanupBookMarks = function () {
  var self = this;
  self._getCollectionBooks()
    .then(function (list) {
      if (!Array.isArray(list) || !list.length) {
        self.logger.info('ZVUK: чистка закладок отложена — список сердечек пуст или не получен');
        return;
      }
      var alive = {};
      list.forEach(function (b) { if (b && b.id !== undefined) { alive[String(b.id)] = true; } });
      var before = Object.keys(self._bookMarks).length;
      var removed = 0;
      Object.keys(self._bookMarks).forEach(function (k) {
        if (!alive[k]) { delete self._bookMarks[k]; removed++; }
      });
      // лимит 500: старейшие вытесняются по времени обновления
      var keys = Object.keys(self._bookMarks);
      if (keys.length > 500) {
        keys.sort(function (a, b) { return (self._bookMarks[a].updatedAt || 0) - (self._bookMarks[b].updatedAt || 0); });
        while (keys.length > 500) { delete self._bookMarks[keys.shift()]; removed++; }
      }
      if (removed) { self._saveBookMarks(); }
      self.logger.info('ZVUK: чистка закладок — ' + before + ' → ' + Object.keys(self._bookMarks).length);
    })
    .fail(function (e) {
      self.logger.info('ZVUK: чистка закладок отложена — список сердечек не получен: ' + e);
    });
};

// ---------- v0.0.32: фильтр состояния + ретаги + догляд тегов ----------
// MPD после старта трека перечитывает теги из потока (у глав Звука они в CP1251)
// и затирает вшитые addtagid — в том числе при переходах по трекам внутри очереди.
// Защита тремя независимыми слоями:
// 1) фильтр состояния на всех путях проталкивания — UI не увидит битое;
// 2) плановые ретаги после старта (0.6 / 1.5 / 3 с);
// 3) догляд тегов раз в 2 с: сверяет currentsong с кэшем и вшивает обратно,
//    трек опознаётся по потоковой ссылке (не зависит от пути запуска).

// v0.1.12: сообщаем Volumio качество исходного потока (не формат вывода DAC)
Zvuk.prototype._applyStreamQuality = function (state, tid) {
  var self = this;
  var q = (tid && self._streamQuality) ? self._streamQuality[String(tid)] : null;
  if (!q) { return; }
  if (q === 'flac') {
    state.trackType = 'flac';
    state.bitrate = '';
  } else if (q === 'high') {
    state.trackType = 'mp3';
    // Старый интерфейс Volumio показывает samplerate/bitdepth и только
    // для webradio выводит bitrate. Nova же понимает формат «320 kbps»
    // в поле samplerate. Кладём битрейт туда, чтобы он был виден в обоих UI;
    // 44.1/24 — формат вывода MPD/ЦАП, а не источника.
    state.samplerate = '320 kbps';
    state.bitdepth = '';
    state.bitrate = '320 kbps';
  } else if (q === 'mid') {
    state.trackType = 'mp3';
    state.samplerate = '128 kbps';
    state.bitdepth = '';
    state.bitrate = '128 kbps';
  }
};

Zvuk.prototype._fixState = function (state, layer) {
  var self = this;
  try {
    if (!state || typeof state !== 'object') { return state; }
    var uri = state.uri || '';

    // Радио: станция вместо сырой ссылки моста/потока
    if (self._radioNow && self._radioStreamUrl && uri === self._radioStreamUrl) {
      state.name = self._radioNow.title;
      state.artist = self._radioNow.artist;
      if (self._radioNow.albumart) { state.albumart = self._radioNow.albumart; }
      return state;
    }

    // Трек Звука: метаданные из кэша плагина — перекрывают и кракозябры,
    // и «Various Artists» из тегов рипа
    var tid = self._trackIdFromUri(uri) ||
      (uri.indexOf('http') === 0 ? (self._streamToTrack[uri] || null) : null);
    var meta = tid ? self._metaCache[tid] : null;
    if (meta) {
      state.name = meta.title || state.name;
      state.artist = meta.artist || state.artist;
      state.album = meta.album || state.album;
      if (meta.albumart) { state.albumart = meta.albumart; }
      self._applyStreamQuality(state, tid);
      return state;
    }

    // Нет кэша: чиним кракозябры на месте
    var wasName = state.name;
    state.name = fixMojibake(state.name);
    state.artist = fixMojibake(state.artist);
    state.album = fixMojibake(state.album);
    if (self._looksMojibake(wasName)) {
      self.logger.warn('ZVUK: кракозябры в состоянии (слой ' + layer + ')');
      self._onMojibakeSeen();
    }
    return state;
  } catch (e) { return state; }
};

Zvuk.prototype._fixQueueItems = function (queue) {
  var self = this;
  try {
    if (!Array.isArray(queue)) { return queue; }
    queue.forEach(function (item) {
      if (!item) { return; }
      var tid = self._trackIdFromUri(item.uri) ||
        (item.uri && item.uri.indexOf('http') === 0 ? self._streamToTrack[item.uri] : null);
      var meta = tid ? self._metaCache[tid] : null;
      if (meta) {
        if (meta.title) { item.name = meta.title; }
        if (meta.artist) { item.artist = meta.artist; }
        if (meta.album) { item.album = meta.album; }
        if (meta.albumart) { item.albumart = meta.albumart; }
      } else {
        item.name = fixMojibake(item.name);
        item.artist = fixMojibake(item.artist);
        item.album = fixMojibake(item.album);
      }
    });
  } catch (e) { /* best-effort */ }
  return queue;
};

Zvuk.prototype._installStateFilter = function () {
  var self = this;
  if (self._stateFilterInstalled) { return; }
  var cr = self.commandRouter;
  var sm = cr && cr.stateMachine;
  self._stateFilterWraps = self._stateFilterWraps || [];

  function wrap(obj, method, layer) {
    if (!obj || typeof obj[method] !== 'function') { return; }
    var orig = obj[method];
    var bound = orig.bind(obj);
    var wrapper = function () {
      var args = Array.prototype.slice.call(arguments);
      if (args.length && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
        args[0] = self._fixState(args[0], layer);
      }
      try { if (args[0] && args[0].status === 'play') { self._waveTick(args[0]); } } catch (e) { /* best-effort */ }
      return bound.apply(null, args);
    };
    obj[method] = wrapper;
    self._stateFilterWraps.push({ obj: obj, method: method, orig: orig, wrapper: wrapper });
  }

  // Вход от MPD — главный путь затирания тегов
  wrap(cr, 'servicePushState', 'servicePushState');
  wrap(sm, 'syncState', 'syncState');
  wrap(sm, 'getState', 'getState');
  wrap(sm, 'pushState', 'pushState');
  wrap(cr, 'pushState', 'pushState');
  if (typeof cr.volumioPushState === 'function') {
    wrap(cr, 'volumioPushState', 'volumioPushState');
  }
  if (typeof cr.pushStateMultiDevice === 'function') {
    wrap(cr, 'pushStateMultiDevice', 'pushStateMultiDevice');
  }
  // Очередь в UI
  if (sm && typeof sm.getQueue === 'function') {
    var origGQ = sm.getQueue;
    var boundGQ = origGQ.bind(sm);
    var wrapperGQ = function () {
      var res = boundGQ.apply(null, arguments);
      if (res && typeof res.then === 'function') {
        return res.then(function (q) { return self._fixQueueItems(q); });
      }
      return self._fixQueueItems(res);
    };
    sm.getQueue = wrapperGQ;
    self._stateFilterWraps.push({ obj: sm, method: 'getQueue', orig: origGQ, wrapper: wrapperGQ });
  }
  self._stateFilterInstalled = true;
  self.logger.info('ZVUK: фильтр состояния установлен (v0.1.6)');
};

Zvuk.prototype._restoreStateFilter = function () {
  var self = this;
  (self._stateFilterWraps || []).forEach(function (w) {
    try {
      if (w.obj && w.obj[w.method] === w.wrapper) {
        w.obj[w.method] = w.orig;
      }
    } catch (e) { /* best-effort */ }
  });
  self._stateFilterWraps = [];
  self._stateFilterInstalled = false;
};

Zvuk.prototype._scheduleRetags = function () {
  var self = this;
  self._retagTimers.forEach(function (t) { clearTimeout(t); });
  self._retagTimers = [];
  // v0.0.34: залп продлён до 30 с — позднее затирание MPD больше не вне зоны
  [600, 1500, 3000, 5000, 8000, 12000, 18000, 24000, 30000].forEach(function (ms) {
    self._retagTimers.push(setTimeout(function () {
      try { self._retagCurrent('план ' + ms + ' мс'); } catch (e) {
        self.logger.warn('ZVUK: плановый ретаг: исключение погашено: ' + e);
      }
    }, ms));
  });
};

Zvuk.prototype._retagCurrent = function (reason) {
  var self = this;
  var info = self._retagInfo;
  if (!info || info.songid === undefined) { return libQ.resolve(); }
  return self._retagSongid(info.songid, info, reason);
};

Zvuk.prototype._retagSongid = function (songid, meta, reason) {
  var self = this;
  var mpd = self.mpdPlugin;
  if (!mpd || typeof mpd.sendMpdCommandArray !== 'function') { return libQ.resolve(); }
  var cmds = [];
  if (meta.title) { cmds.push({ command: 'addtagid', parameters: [songid, 'title', meta.title] }); }
  if (meta.artist) { cmds.push({ command: 'addtagid', parameters: [songid, 'artist', meta.artist] }); }
  if (meta.album) { cmds.push({ command: 'addtagid', parameters: [songid, 'album', meta.album] }); }
  if (!cmds.length) { return libQ.resolve(); }
  self.logger.info('ZVUK: ретаг трека (songid=' + songid + ', причина: ' + reason + ')');
  var req;
  try {
    req = mpd.sendMpdCommandArray(cmds);
  } catch (e) {
    self.logger.warn('ZVUK: ретаг: MPD не готов (' + e + ') — пропускаем');
    return libQ.resolve();
  }
  if (!req || typeof req.then !== 'function') {
    self.logger.warn('ZVUK: ретаг: MPD не вернул промис — пропускаем');
    return libQ.resolve();
  }
  return req
    .then(function () { return self._fixQueue(songid, meta); })
    .then(function () { return self._pushFixedState(); })
    .fail(function (e) { self.logger.error('ZVUK: ретаг не удался: ' + e); });
};

Zvuk.prototype._fixQueue = function (songid, meta) {
  var self = this;
  try {
    var sm = self.commandRouter && self.commandRouter.stateMachine;
    var q = sm && sm.state && sm.state.queue;
    if (Array.isArray(q)) {
      q.forEach(function (item) {
        if (!item) { return; }
        var tid = self._trackIdFromUri(item.uri) ||
          (item.uri && item.uri.indexOf('http') === 0 ? self._streamToTrack[item.uri] : null);
        if (tid && self._metaCache[tid]) {
          var m = self._metaCache[tid];
          if (m.title) { item.name = m.title; }
          if (m.artist) { item.artist = m.artist; }
          if (m.album) { item.album = m.album; }
          if (m.albumart) { item.albumart = m.albumart; }
        }
      });
    }
  } catch (e) { /* best-effort */ }
  return libQ.resolve();
};

Zvuk.prototype._pushFixedState = function () {
  var self = this;
  try {
    var state = self.commandRouter.stateMachine.getState();
    self._fixState(state, 'pushFixedState');
    self.commandRouter.volumioPushState(state);
  } catch (e) { /* best-effort */ }
  return libQ.resolve();
};

Zvuk.prototype._onMojibakeSeen = function () {
  var self = this;
  var now = Date.now();
  if (now - (self._lastRetagAt || 0) < 4000) { return; }
  self._lastRetagAt = now;
  self._watchTags();
};

Zvuk.prototype._installTagWatcher = function () {
  var self = this;
  if (self._tagWatchTimer) { clearInterval(self._tagWatchTimer); self._tagWatchTimer = null; }
  if (self._tagWatchFirstTimer) { clearTimeout(self._tagWatchFirstTimer); self._tagWatchFirstTimer = null; }
  self._tagWatchActive = true;
  // v0.0.33: первый тик через 15 с (MPD уже заведён), дальше каждые 2 с;
  // весь тик под try/catch — таймер не может уронить процесс
  self._tagWatchTimer = setInterval(function () {
    try { self._watchTags(); } catch (e) {
      self.logger.warn('ZVUK: догляд: исключение погашено: ' + e);
    }
  }, 2000);
  try {
    self._tagWatchFirstTimer = setTimeout(function () {
      self._tagWatchFirstTimer = null;
      try { self._watchTags(); } catch (e) {
        self.logger.warn('ZVUK: догляд: исключение в первом тике: ' + e);
      }
    }, 15000);
  } catch (e) { /* best-effort */ }
  self.logger.info('ZVUK: догляд тегов включён (интервал 2 с, первый тик через 15 с)');
};

// v0.0.33: неготовый MPD — не падаем, а тихо ждём (не чаще раза в минуту)
Zvuk.prototype._logWatchNotReady = function (why) {
  var self = this;
  var now = Date.now();
  if (now - (self._lastWatchNoticeAt || 0) < 60000) { return; }
  self._lastWatchNoticeAt = now;
  self.logger.warn('ZVUK: догляд: ' + why + ' — тик пропущен');
};

// v0.1.6: опознание только по ссылке, которую запускал этот плагин:
// 1) точное совпадение в карте; 2) совпадение без query-параметров.
// Глобальный резерв «последний трек» убран: он мог переназначить чужой трек.
Zvuk.prototype._tidFromStreamUri = function (uri) {
  var self = this;
  if (!uri || typeof uri !== 'string') { return null; }
  if (self._streamToTrack[uri]) { return self._streamToTrack[uri]; }
  var base = uri.split('?')[0];
  for (var k in self._streamToTrack) {
    if (k === uri) { continue; }
    if (k.split('?')[0] === base) { return self._streamToTrack[k]; }
  }
  return null;
};

Zvuk.prototype._extractMpdSong = function (resp) {
  try {
    var d = (resp && resp.data !== undefined) ? resp.data : resp;
    if (d && typeof d === 'object' && !Array.isArray(d) && (d.file || d.Id !== undefined)) {
      return { file: d.file, Id: d.Id, Title: d.Title, Artist: d.Artist, Album: d.Album };
    }
    if (typeof d !== 'string') { return null; }
    var out = {};
    d.split('\n').forEach(function (line) {
      var i = line.indexOf(':');
      if (i > 0) { out[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
    });
    return (out.file || out.Id) ? out : null;
  } catch (e) { return null; }
};

Zvuk.prototype._watchTags = function () {
  var self = this;
  if (!self._tagWatchActive) { return; }
  if (self._watchBusy) { return; }
  self._watchBusy = true;
  var mpd = self.mpdPlugin;
  if (!mpd || typeof mpd.sendMpdCommand !== 'function') {
    self._watchBusy = false; return;
  }
  // v0.0.33: MPD-плагин в момент тика может не иметь соединения — тогда метод
  // возвращает undefined. Проверяем промис перед .then: без брони это падение.
  var req;
  try {
    req = mpd.sendMpdCommand('currentsong', []);
  } catch (e) {
    self._watchBusy = false;
    // Плагин MPD до установки соединения может синхронно бросить
    // TypeError: Cannot read properties of undefined (reading 'then').
    // Это штатный старт, следующий тик повторит запрос; лог не засоряем.
    if (e && /reading 'then'/.test(String(e.message || e))) {
      return;
    }
    self._logWatchNotReady('исключение: ' + e);
    return;
  }
  if (!req || typeof req.then !== 'function') {
    self._watchBusy = false;
    self._logWatchNotReady('MPD ещё не готов');
    return;
  }
  req.then(function (resp) {
      self._watchBusy = false;
      if (!self._tagWatchActive) { return; }
      var cur = self._extractMpdSong(resp);
      if (!cur || !cur.file || cur.file === self._radioStreamUrl) { return; }
      // v0.1.6: только ссылки, которые запускал плагин (точное или без query)
      var tid = self._tidFromStreamUri(cur.file);
      // Если MPD отдал не тот URL, сверяемся с текущим URI состояния Volumio.
      // Берём только service-ссылку Звука или ранее запущенный этим плагином поток.
      if (!tid) {
        try {
          var st = self.commandRouter.stateMachine.getState();
          if (st && st.uri) {
            tid = self._trackIdFromUri(st.uri) ||
              (st.uri.indexOf('http') === 0 ? self._streamToTrack[st.uri] : null);
          }
        } catch (e) { /* best-effort */ }
      }
      var meta = tid ? self._metaCache[tid] : null;
      if (!meta || !meta.title) { return; }
      // v0.0.34: вшиваем при любом расхождении с эталоном — U+FFFD и «Various Artists» не проскакивают
      var need = !cur.Title || self._looksMojibake(cur.Title) ||
        (cur.Title && cur.Title !== meta.title && self._looksMojibake(cur.Title)) ||
        (meta.artist && cur.Artist && cur.Artist !== meta.artist) ||
        (meta.album && cur.Album && cur.Album !== meta.album);
      if (!need) { return; }
      self.logger.info('ZVUK: догляд: MPD затёр теги (songid=' + cur.Id + ') — вшиваем обратно');
      return self._retagSongid(cur.Id, meta, 'догляд').fail(function () {});
    })
    .fail(function (e) {
      self._watchBusy = false;
      if (e) { self.logger.error('ZVUK: догляд: ' + e); }
    })
    .done(function () {}, function () {});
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
    self._applyStreamQuality(state, tid);
    state.uri = 'zvuk/track/' + tid;
  }

  // v0.0.26: радио — показываем станцию вместо сырой ссылки моста/потока
  if (!meta && self._radioNow && state.uri && state.uri === self._radioStreamUrl) {
    state.service = 'zvuk';
    state.trackType = 'mp3';
    state.duration = null;
    state.name = self._radioNow.title;
    state.artist = self._radioNow.artist;
    if (self._radioNow.albumart) { state.albumart = self._radioNow.albumart; }
    state.uri = self._radioNow.uri;
  }

  return state;
};

// v0.1.24: общий поиск Volumio. Возвращаем массив секций, как MPD.
Zvuk.prototype.search = function (query) {
  var self = this;
  var value = query && query.value ? String(query.value).trim() : '';
  if (!value) { return libQ.resolve([]); }

  return libQ.all([
    self._gql(Q_SEARCH, 'search', { query: value, limit: 20 }),
    self._getLikedSets()
  ]).then(function (results) {
    var search = (results[0] || {}).search || {};
    var liked = results[1] || {};
    var sections = [];

    var tracks = ((search.tracks || {}).items || []).map(trackToItem).filter(function (item) { return item; });
    if (tracks.length) {
      tracks.forEach(function (item) { self._rememberMeta(item); });
      sections.push({ title: 'Треки', availableListViews: ['list'], items: tracks });
    }

    var artists = ((search.artists || {}).items || [])
      .filter(function (a) { return a && a.id !== undefined && a.title; })
      .map(function (a) {
        var art = cover(a);
        return {
          service: 'zvuk',
          type: 'folder-with-favourites',
          favourite: !!(liked.artists && liked.artists[String(a.id)]),
          title: fixMojibake(a.title),
          albumart: art,
          icon: art ? undefined : 'fa fa-user',
          uri: 'zvuk/artist/' + a.id
        };
      });
    if (artists.length) {
      sections.push({ title: 'Исполнители', availableListViews: ['grid', 'list'], items: artists });
    }

    var releases = ((search.releases || {}).items || [])
      .filter(function (r) { return r && r.id !== undefined && r.title; })
      .map(function (r) {
        var art = cover(r);
        return {
          service: 'zvuk',
          type: 'folder-with-favourites',
          favourite: !!(liked.releases && liked.releases[String(r.id)]),
          title: fixMojibake(r.title),
          artist: fixMojibake(artistsStr(r)),
          albumart: art,
          icon: art ? undefined : 'fa fa-music',
          uri: 'zvuk/release/' + r.id
        };
      });
    if (releases.length) {
      sections.push({ title: 'Альбомы', availableListViews: ['grid', 'list'], items: releases });
    }

    var playlists = ((search.playlists || {}).items || [])
      .filter(function (p) { return p && p.id !== undefined && p.title; })
      .map(function (p) {
        var art = cover(p);
        return {
          service: 'zvuk',
          type: 'folder-with-favourites',
          favourite: !!(liked.playlists && liked.playlists[String(p.id)]),
          title: fixMojibake(p.title),
          albumart: art,
          icon: art ? undefined : 'fa fa-list',
          uri: 'zvuk/playlist/' + p.id
        };
      });
    if (playlists.length) {
      sections.push({ title: 'Плейлисты', availableListViews: ['grid', 'list'], items: playlists });
    }

    var podcasts = ((search.podcasts || {}).items || [])
      .filter(function (p) { return p && p.id !== undefined && p.title; })
      .map(function (p) {
        var art = cover(p);
        var authors = (p.authors || []).map(function (a) { return fixMojibake(a && a.name); }).filter(Boolean).join(', ');
        return {
          service: 'zvuk',
          type: 'folder-with-favourites',
          favourite: !!(liked.podcasts && liked.podcasts[String(p.id)]),
          title: fixMojibake(p.title),
          artist: authors,
          albumart: art,
          icon: art ? undefined : 'fa fa-podcast',
          uri: 'zvuk/podcast/' + p.id
        };
      });
    if (podcasts.length) {
      sections.push({ title: 'Подкасты', availableListViews: ['grid', 'list'], items: podcasts });
    }

    var books = ((search.books || {}).items || [])
      .filter(function (b) { return b && b.id !== undefined && b.title; })
      .map(function (b) {
        var authors = Array.isArray(b.authorNames) ? b.authorNames.join(', ') : (b.authorNames || '');
        return {
          service: 'zvuk',
          type: 'folder',
          title: fixMojibake(b.title),
          artist: fixMojibake(authors),
          icon: 'fa fa-book',
          uri: 'zvuk/book/' + b.id + '?t=' + Date.now()
        };
      });
    if (books.length) {
      sections.push({ title: 'Книги', availableListViews: ['list'], items: books });
    }

    return sections;
  }).fail(function (e) {
    self.logger.warn('ZVUK: поиск не удался: ' + e);
    return [];
  });
};

// ---------- Браузинг ----------

Zvuk.prototype.onLibraryChanged = function () {};

Zvuk.prototype._iconUrl = function (name) {
  var url = '/albumart?sourceicon=music_service/zvuk/icons/' + name;
  try {
    var stat = fs.statSync(path.join(__dirname, 'icons', name));
    url += '&v=' + Math.floor(stat.mtimeMs) + '-' + stat.size;
  } catch (e) { /* best-effort */ }
  return url;
};

// v0.1.34: подсказка-прогресс в списке радио, чтобы ожидание было понятным.
Zvuk.prototype._radioStatusItem = function (status) {
  if (!status) { return null; }
  if (status.catalogBusy) {
    return {
      service: 'zvuk', type: 'item-no-action',
      title: 'Загружаем список радиостанций…',
      subtitle: 'Это займёт несколько секунд; цифровые станции и логотипы появятся автоматически.',
      icon: 'fa fa-spinner fa-spin', uri: ''
    };
  }
  if (status.logoBusy) {
    var width = 12;
    var filled = Math.round(width * (status.logoPercent || 0) / 100);
    var bar = '[' + new Array(filled + 1).join('#') + new Array(width - filled + 1).join('.') + ']';
    return {
      service: 'zvuk', type: 'item-no-action',
      title: 'Загружаем логотипы станций: ' + status.logoDone + ' из ' + status.logoTotal,
      subtitle: bar + ' ' + (status.logoPercent || 0) + '% — можно слушать уже сейчас',
      icon: 'fa fa-spinner fa-spin', uri: ''
    };
  }
  return null;
};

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
                title: 'Избранное',
                albumart: '/albumart?sourceicon=music_service/zvuk/icons/favorites.png',
                uri: 'zvuk/favorites'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Плейлисты',
                albumart: '/albumart?sourceicon=music_service/zvuk/icons/playlists.png',
                uri: 'zvuk/playlists'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Подборки Zvuk',
                albumart: self._iconUrl('editorial.png'),
                uri: 'zvuk/editorial'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Исполнители',
                albumart: '/albumart?sourceicon=music_service/zvuk/icons/artists.png',
                uri: 'zvuk/artists'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Альбомы',
                // v0.0.83: иконка albums.png из комплекта, как у радио
                albumart: '/albumart?sourceicon=music_service/zvuk/icons/albums.png',
                uri: 'zvuk/albums'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Подкасты',
                albumart: '/albumart?sourceicon=music_service/zvuk/icons/podcasts.png',
                uri: 'zvuk/podcasts'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Книги',
                albumart: '/albumart?sourceicon=music_service/zvuk/icons/books.png',
                uri: 'zvuk/books'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Радио',
                albumart: '/albumart?sourceicon=music_service/zvuk/icons/radio_stations.png',
                uri: 'zvuk/radio'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'Мои потоки',
                albumart: '/albumart?sourceicon=music_service/zvuk/icons/my_streams.png',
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
  } else if (uri === 'zvuk/editorial') {
    self._resetUserCaches();
    self._getRootSections(true)
      .then(function (items) {
        items.unshift({
          service: 'zvuk',
          type: 'folder',
          title: 'Жанры и настроения',
          icon: 'fa fa-sliders',
          uri: 'zvuk/grid/genres'
        });
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Подборки Zvuk', availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: подборки: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri === 'zvuk/grid/genres') {
    self._getGridCategories()
      .then(function (res) {
        var items = res.items;
        if (!items.length) {
          items = [{
            service: 'zvuk', type: 'item-no-action',
            title: 'Жанры и настроения недоступны',
            subtitle: 'Звук не отдал список категорий. Попробуйте открыть позже.',
            icon: 'fa fa-info-circle', uri: ''
          }];
        }
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/editorial' },
            lists: [{ title: res.title || 'Жанры и настроения', availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: жанры и настроения: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/editorial' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri.indexOf('zvuk/gridsection/') === 0) {
    var sectionRest = uri.slice('zvuk/gridsection/'.length);
    var sectionSlash = sectionRest.lastIndexOf('/');
    var sectionGrid = decodeURIComponent(sectionRest.slice(0, sectionSlash));
    var sectionIndex = parseInt(sectionRest.slice(sectionSlash + 1), 10);
    self._getGridSection(sectionGrid, sectionIndex, uri)
      .then(function (res) {
        var items = res.items;
        if (!items.length) {
          items = [{
            service: 'zvuk', type: 'item-no-action',
            title: 'В этой секции пока пусто',
            icon: 'fa fa-info-circle', uri: ''
          }];
        }
        var prevUri = (sectionGrid === 'zvuk_grid_main' || sectionGrid === 'zvuk_grid_new')
          ? 'zvuk/editorial'
          : 'zvuk/grid/' + encodeURIComponent(sectionGrid);
        defer.resolve({
          navigation: {
            prev: { uri: prevUri },
            lists: [{ title: res.title || 'Подборки', availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: секция ' + sectionGrid + '/' + sectionIndex + ': ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/editorial' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri.indexOf('zvuk/grid/') === 0) {
    var gridName = decodeURIComponent(uri.slice('zvuk/grid/'.length));
    self._getSapiGrid(gridName)
      .then(function (grid) {
        var items = self._gridSectionFolders(gridName, grid);
        if (!items.length) {
          return self._getGridFlatItems(grid, uri).then(function (flat) {
            return {
              title: (self._gridTitles && self._gridTitles[gridName]) || 'Подборки',
              items: flat
            };
          });
        }
        return {
          title: (self._gridTitles && self._gridTitles[gridName]) || 'Подборки',
          items: items
        };
      })
      .then(function (res) {
        var items = res.items;
        if (!items.length) {
          items = [{
            service: 'zvuk', type: 'item-no-action',
            title: 'Подборки пока пусты',
            icon: 'fa fa-info-circle', uri: ''
          }];
        }
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/grid/genres' },
            lists: [{ title: res.title, availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: grid ' + gridName + ': ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/grid/genres' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri === 'zvuk/wave') {
    // v0.0.88: тап по «Мои потоки» — список папок-потоков из хранилища streams.json
    var _stData = self._streamsLoad() || self._streamsMigrate();
    var _stItems = _stData.streams.map(function (st, idx) {
      // v0.1.5: версия в URL заставляет браузер/albumart перечитать иконку
      // после удаления потока и сдвига индексов. Без неё остаётся старая картинка.
      var _iconFile = path.join(__dirname, 'icons', 'wave_' + idx + '.png');
      var _iconUrl;
      if (fs.existsSync(_iconFile)) {
        var _iconV = '';
        try {
          var _iconStat = fs.statSync(_iconFile);
          _iconV = '&v=' + Math.floor(_iconStat.mtimeMs) + '-' + _iconStat.size;
        } catch (e) { /* best-effort */ }
        _iconUrl = '/albumart?sourceicon=music_service/zvuk/icons/wave_' + idx + '.png' + _iconV;
      } else {
        _iconUrl = '/albumart?sourceicon=music_service/zvuk/icons/my_streams.png';
      }
      return {
        service: 'zvuk',
        type: 'folder',
        title: st.name || ('Поток ' + (idx + 1)),
        albumart: _iconUrl,
        uri: 'zvuk/wave/' + idx
      };
    });
    defer.resolve({
      navigation: {
        prev: { uri: 'zvuk' },
        lists: [{ title: 'Мои потоки', availableListViews: ['grid', 'list'], items: _stItems }]
      }
    });
  } else if (uri.indexOf('zvuk/wave/') === 0 && /^zvuk\/wave\/\d+$/.test(uri)) {
    // v0.0.88: тап по папке потока — треки этого потока
    // (v0.0.92: персональная волна с фильтрами именно этого потока)
    var _stIdx = parseInt(uri.split('/')[2], 10);
    var _stData2 = self._streamsLoad() || self._streamsMigrate();
    var _stName = (_stData2.streams[_stIdx] && _stData2.streams[_stIdx].name) || ('Поток ' + (_stIdx + 1));
    self._waveSeen = {};
    self._getPersonalWave(WAVE_BATCH, _stIdx)
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/wave' },
            lists: [{ title: _stName, availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: wave failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/wave' },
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
  } else if (uri.indexOf('zvuk/synth/') === 0) {
    var sId = uri.replace('zvuk/synth/', '');
    self._getSynthTracks(sId)
      .then(function (items) {
        items.forEach(function (i) { self._rememberMeta(i); });
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/wave' },
            lists: [{ title: 'Поток ' + sId, availableListViews: ['list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: synth ' + sId + ' failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/wave' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri === 'zvuk/artists') {
    // v0.0.20: подписки на артистов из коллекции Звука
    self._getCollectionArtists()
      .then(function (list) {
        var items = list
          .filter(function (a) { return a && a.id !== undefined && a.title; })
          .map(function (a) {
            var art = cover(a);
            return {
              service: 'zvuk',
              type: 'folder-with-favourites',
              favourite: true,
              title: a.title,
              albumart: art,
              icon: art ? undefined : 'fa fa-user',
              uri: 'zvuk/artist/' + a.id
            };
          });
        if (!items.length) {
          items = [{
            service: 'zvuk', type: 'item-no-action',
            title: 'Подписок пока нет',
            subtitle: 'Нажмите «Подписаться» на странице артиста в приложении Звука — он появится здесь',
            icon: 'fa fa-user-o', uri: ''
          }];
        }
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Исполнители', availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: artists failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri.indexOf('zvuk/artist/') === 0) {
    // v0.0.20: релизы артиста; prev ведёт на список «Исполнители»
    var artId = uri.replace('zvuk/artist/', '');
    self._getArtistReleases(artId)
      .then(function (a) {
        return self._getLikedSets().then(function (liked) {
          var items = (a.releases || [])
            .filter(function (r) { return r && r.id !== undefined; })
            .map(function (r) {
              // запоминаем родителя для честной кнопки «назад» у релиза
              self._releaseParents[String(r.id)] = String(artId);
              var art = cover(r);
              return {
                service: 'zvuk',
                type: 'folder-with-favourites',
                favourite: !!(liked.releases && liked.releases[String(r.id)]),
                title: r.title || 'Релиз ' + r.id,
                albumart: art,
                icon: art ? undefined : 'fa fa-music',
                uri: 'zvuk/release/' + r.id
              };
            });
          if (!items.length) {
            items = [{
              service: 'zvuk', type: 'item-no-action',
              title: 'Релизов пока нет', icon: 'fa fa-info-circle', uri: ''
            }];
          }
          return { title: a.title, items: items };
        });
      })
      .then(function (res) {
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/artists' },
            lists: [{ title: res.title || 'Артист', availableListViews: ['grid', 'list'], items: res.items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: artist ' + artId + ' failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/artists' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri.indexOf('zvuk/release/') === 0) {
    // v0.0.20: треки релиза через пакетный _getTracksMeta — с обложками и метаданными
    var relId = uri.replace('zvuk/release/', '');
    self._getReleaseTracks(relId)
      .then(function (res) {
        return self._getTracksMeta(res.trackIds).then(function (items) {
          items.forEach(function (i) { self._rememberMeta(i); });
          defer.resolve({
            navigation: {
              prev: { uri: self._releaseParents[String(relId)] || 'zvuk/artists' },
              lists: [{ title: res.release.title || 'Релиз', availableListViews: ['list'], items: items }]
            }
          });
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: release ' + relId + ' failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: self._releaseParents[String(relId)] || 'zvuk/artists' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri === 'zvuk/albums') {
    // v0.0.22: альбомы из коллекции; релиз запоминает своего родителя,
    // чтобы «назад» с треков вёл в «Альбомы», а не к чужому артисту
    self._getCollectionReleases()
      .then(function (list) {
        var items = list
          .filter(function (r) { return r && r.id !== undefined; })
          .map(function (r) {
            self._releaseParents[String(r.id)] = 'zvuk/albums';
            var art = cover(r);
            return {
              service: 'zvuk',
              type: 'folder-with-favourites',
              favourite: true,
              title: r.title || 'Релиз ' + r.id,
              albumart: art,
              icon: art ? undefined : 'fa fa-music',
              uri: 'zvuk/release/' + r.id
            };
          });
        if (!items.length) {
          items = [{
            service: 'zvuk', type: 'item-no-action',
            title: 'Альбомов пока нет',
            subtitle: 'Добавьте альбом в коллекцию на сайте Звука — он появится здесь',
            icon: 'fa fa-info-circle', uri: ''
          }];
        }
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Альбомы', availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: albums failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri === 'zvuk/podcasts') {
    // v0.0.22: подписки на подкасты из коллекции Звука
    self._getCollectionPodcasts()
      .then(function (list) {
        var items = list
          .filter(function (p) { return p && p.id !== undefined && p.title; })
          .map(function (p) {
            var art = cover(p);
            return {
              service: 'zvuk',
              type: 'folder-with-favourites',
              favourite: true,
              title: p.title,
              albumart: art,
              icon: art ? undefined : 'fa fa-podcast',
              uri: 'zvuk/podcast/' + p.id
            };
          });
        if (!items.length) {
          items = [{
            service: 'zvuk', type: 'item-no-action',
            title: 'Подписок пока нет',
            subtitle: 'Нажмите «Подписаться» на странице подкаста в приложении Звука — он появится здесь',
            icon: 'fa fa-podcast-o', uri: ''
          }];
        }
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Подкасты', availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: podcasts failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri.indexOf('zvuk/podcast/') === 0) {
    // v0.0.22: эпизоды подкаста как обычные треки — с обложками и длительностью
    var podId = uri.replace('zvuk/podcast/', '');
    self._getPodcastEpisodes(podId)
      .then(function (res) {
        return self._getTracksMeta(res.itemIds).then(function (items) {
          items.forEach(function (i) { self._rememberMeta(i); });
          defer.resolve({
            navigation: {
              prev: { uri: 'zvuk/podcasts' },
              lists: [{ title: fixMojibake(res.title), availableListViews: ['list'], items: items }]
            }
          });
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: podcast ' + podId + ' failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/podcasts' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri === 'zvuk/books') {
    // v0.0.24: подписки на книги из коллекции Звука
    self._getCollectionBooks()
      .then(function (list) {
        var items = list
          .filter(function (b) { return b && b.id !== undefined && b.title; })
          .map(function (b) {
            var art = cover(b);
            return {
              service: 'zvuk',
              type: 'folder',
              title: fixMojibake(b.title),
              albumart: art,
              icon: art ? undefined : 'fa fa-book',
              uri: 'zvuk/book/' + b.id + '?t=' + Date.now()
            };
          });
        if (!items.length) {
          items = [{
            service: 'zvuk', type: 'item-no-action',
            title: 'Книг пока нет',
            subtitle: 'Добавьте аудиокнигу в коллекцию на сайте Звука — она появится здесь',
            icon: 'fa fa-book', uri: ''
          }];
        }
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Книги', availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: books failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri.indexOf('zvuk/book/') === 0) {
    // v0.0.24: главы книги как обычные треки — с названиями и длительностью
    var bookId = uri.replace('zvuk/book/', '').split('?')[0];
    self._getBookChapters(bookId)
      .then(function (res) {
        return self._getTracksMeta(res.itemIds).then(function (items) {
          items.sort(chapterCompare); // v0.0.25: главы по порядку
          items.forEach(function (i) { self._rememberMeta(i); });
          // v0.0.56: строка запуска с закладки — в шапке списка глав
          var startRow = self._buildBookStartRow(items, bookId, res.title);
          if (startRow) { items.unshift(startRow); }
          defer.resolve({
            navigation: {
              prev: { uri: 'zvuk/books' },
              lists: [{ title: res.title, availableListViews: ['list'], items: items }]
            }
          });
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: book ' + bookId + ' failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/books' },
            lists: [{ title: 'Ошибка: ' + e.message, availableListViews: ['list'], items: [] }]
          }
        });
      });
  } else if (uri === 'zvuk/radio') {
    // v0.0.60: корень радио — две папки, каталог разделён через BroadcastType
    var radioItems = [
      { service: 'zvuk', type: 'folder', title: 'FM-радио', albumart: '/albumart?sourceicon=music_service/zvuk/icons/radio_fm.png', uri: 'zvuk/radio/group/fm' },
      { service: 'zvuk', type: 'folder', title: 'Цифровые станции', albumart: '/albumart?sourceicon=music_service/zvuk/icons/radio_digital.png', uri: 'zvuk/radio/group/digital' }
    ];
    var radioStatusItem = self._radioStatusItem(self.radio.loadStatus ? self.radio.loadStatus() : null);
    if (radioStatusItem) { radioItems.unshift(radioStatusItem); }
    defer.resolve({
      navigation: {
        prev: { uri: 'zvuk' },
        lists: [{
          title: 'Радио',
          availableListViews: ['grid', 'list'],
          items: radioItems
        }]
      }
    });
  } else if (uri === 'zvuk/radio/group/fm' || uri === 'zvuk/radio/group/digital') {
    // v0.0.60: список станций группы
    var group = uri === 'zvuk/radio/group/fm' ? 'fm' : 'digital';
    self.radio.getGroup(group)
      .then(function (cat) {
        var items = cat.map(function (st) {
          var nm = st.name || 'Радио';
          var dash = nm.indexOf(' - ');
          var title = dash > 0 ? nm.slice(0, dash) : nm;
          var artist = dash > 0 ? nm.slice(dash + 3) : 'Радио';
          var art = st.logo || (st.image && st.image.src) || undefined;
          return {
            service: 'zvuk',
            type: 'song',
            title: title,
            artist: artist,
            albumart: art,
            icon: art ? undefined : 'fa fa-bullhorn',
            uri: 'zvuk/radio/' + st.id
          };
        });
        var groupStatusItem = self._radioStatusItem(self.radio.loadStatus ? self.radio.loadStatus() : null);
        if (groupStatusItem) { items.unshift(groupStatusItem); }
        if (!items.length) {
          items = [{
            service: 'zvuk', type: 'item-no-action',
            title: 'Станции не загрузились',
            subtitle: 'Нажмите «Радио» ещё раз через минуту',
            icon: 'fa fa-bullhorn', uri: ''
          }];
        }
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/radio' },
            lists: [{ title: group === 'fm' ? 'FM-радио' : 'Цифровые станции', availableListViews: ['grid', 'list'], items: items }]
          }
        });
      })
      .fail(function (e) {
        self.logger.error('ZVUK: radio group failed: ' + e);
        defer.resolve({
          navigation: {
            prev: { uri: 'zvuk/radio' },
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
    self._resetUserCaches();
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
  desc += ' Кнопка «Удалить ненужные файлы» уберёт исходный клон репозитория, временные файлы установщика и старые .bak; настройки, плагин и логотипы не тронет.';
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

// v0.0.64: бинарное скачивание (PNG-иконки) — без перекодировки в текст
Zvuk.prototype._rawBin = function (filePath) {
  var self = this;
  return self._resolveRepo().then(function (repo) {
    return self._rawBinFrom(repo, 'main', filePath)
      .fail(function () { return self._rawBinFrom(repo, 'master', filePath); });
  });
};

Zvuk.prototype._rawBinFrom = function (repo, branch, filePath) {
  var defer = libQ.defer();
  var url = 'https://raw.githubusercontent.com/' + repo + '/' + branch + '/' + filePath;
  var req = https.get(url, { headers: { 'User-Agent': UA } }, function (res) {
    var chunks = [];
    res.on('data', function (c) { chunks.push(c); });
    res.on('end', function () {
      if (res.statusCode === 200) {
        defer.resolve(Buffer.concat(chunks));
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


// Скачивание файла из raw GitHub: сначала ветка main, при неудаче — master
Zvuk.prototype._githubRaw = function (filePath) {
  var self = this;
  return self._resolveRepo().then(function (repo) {
    return self._rawFromBranch(repo, 'main', filePath)
      .fail(function () { return self._rawFromBranch(repo, 'master', filePath); });
  });
};

Zvuk.prototype._rawFromBranch = function (repo, branch, filePath) {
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
    // v0.0.98: сравнение версий больше не блокирует обновление — сверяем файлы
    // по git-хэшам из дерева репо: коммит без бампа версии тоже дойдёт до малины.
    // v0.0.98: список файлов берём из GitHub API (дерево репо) — любой новый файл
    // попадает в обновление автоматически, вручную держать список больше не нужно.
    var fetched = [];
    var aborted = false;
    var queue = [];      // текстовые файлы к скачиванию
    var textQueue = [];  // v0.0.98: собирается из дерева репо
    var binQueue = [];   // бинарные файлы к скачиванию
    var shaMap = {};     // git-хэши файлов из репо

    // v0.0.27: строгое обновление — текстовые файлы обязательны. Один не скачался —
    // обновление отменяется целиком: файлы пишутся только после того, как
    // скачались все, поэтому установленная версия остаётся рабочей.
    function abortUpdate(f, reason) {
      if (aborted) { return; }
      aborted = true;
      queue = [];
      binQueue = [];
      self.logger.error('ZVUK: update aborted on required file ' + f + ': ' + reason);
      self.commandRouter.pushToastMessage('error', 'Звук',
        'Обновление не удалось: ' + f + ' — ' + reason + '. Установленная версия не изменена.');
    }

    // v0.0.98: git-blob sha1 локального содержимого — чтобы не качать неизменившееся
    function nextOne() {
      if (aborted) { return; }
      if (!queue.length) { self._fetchBinaries(remoteVersion, fetched, binQueue, shaMap, abortUpdate); return; }
      var f = queue.shift();
      self._githubRaw(f).then(function (body) {
        if (!body || !String(body).length) {
          abortUpdate(f, 'пустой ответ с GitHub');
          return;
        }
        var expected = shaMap[f];
        if (expected && UpdateGuard.gitBlobSha(body) !== expected) {
          abortUpdate(f, 'SHA-1 не совпал с GitHub');
          return;
        }
        fetched.push({ file: f, body: body });
        self.logger.info('ZVUK: update: fetched ' + f + ' (' + String(body).length + ' байт)');
        nextOne();
      }).fail(function (e) {
        abortUpdate(f, e && e.message ? e.message : String(e));
      });
    }

    self._treeFiles().then(function (allFiles) {
      if (aborted) { return; }
      (allFiles || []).forEach(function (t) { shaMap[t.path] = t.sha; });
      if (shaMap['package.json'] && UpdateGuard.gitBlobSha(pkgText) !== shaMap['package.json']) {
        abortUpdate('package.json', 'SHA-1 не совпал с GitHub');
        return;
      }
      // бинарные папки (иконки, обложки, шрифты) — некритичны; остальной текст — обязателен
      var BIN_PREFIXES = ['icons/', 'assets/', 'fonts/'];
      // config.json не обновляем: там живые настройки пользователя
      var SKIP = ['config.json', '.gitignore', '.gitattributes'];
      (allFiles || []).forEach(function (t) {
        var f = t.path;
        if (SKIP.indexOf(f) >= 0) { return; }
        var isBin = BIN_PREFIXES.some(function (p) { return f.indexOf(p) === 0; });
        if (!isBin && !fs.existsSync(path.join(__dirname, f))) {
          textQueue.push(f); // нового файла нет на устройстве — обязательно докачать
          return;
        }
        var localSha = null;
        try { localSha = UpdateGuard.gitBlobSha(fs.readFileSync(path.join(__dirname, f))); } catch (e) { localSha = null; }
        if (t.sha && localSha && t.sha === localSha) {
          self.logger.info('ZVUK: update: без изменений, пропускаю ' + f);
          return;
        }
        (isBin ? binQueue : textQueue).push(f);
      });
      self.logger.info('ZVUK: update: к обновлению — текстовых ' + textQueue.length + ', бинарных ' + binQueue.length);
      if (!textQueue.length && !binQueue.length) {
        self.commandRouter.pushToastMessage('success', 'Звук',
          'Все файлы актуальны: установлена ' + remoteVersion + '.');
        return;
      }
      queue = textQueue;
      nextOne();
    }).fail(function (e) {
      abortUpdate('(список файлов)', e && e.message ? e.message : String(e));
    });
  }).fail(function (e) {
    self.logger.error('ZVUK: updateAndRestart failed: ' + e);
    self.commandRouter.pushToastMessage('error', 'Звук', 'Обновление не удалось: ' + e.message);
  });
};

// v0.0.98: бинарники (иконки, обложки, шрифты) докачиваются; сетевая ошибка
// такого файла не критична, но с v0.1.17 несовпадение SHA-1 отменяет обновление.
// Список приходит из дерева репо — новые папки и файлы подхватываются автоматически.
Zvuk.prototype._fetchBinaries = function (remoteVersion, fetched, binList, shaMap, abortUpdate) {
  var self = this;
  function next(i) {
    if (i >= binList.length) { self._applyUpdate(remoteVersion, fetched); return; }
    self._rawBin(binList[i]).then(function (buf) {
      var expected = shaMap ? shaMap[binList[i]] : null;
      if (expected && UpdateGuard.gitBlobSha(buf) !== expected) {
        if (abortUpdate) { abortUpdate(binList[i], 'SHA-1 не совпал с GitHub'); }
        return;
      }
      fetched.push({ file: binList[i], body: buf, binary: true });
      self.logger.info('ZVUK: update: fetched ' + binList[i]);
      next(i + 1);
    }).fail(function (e) {
      self.logger.info('ZVUK: update: бинарный файл ' + binList[i] + ' не скачался (' + (e && e.message ? e.message : String(e)) + ') — ставим обновление без него');
      next(i + 1);
    });
  }
  next(0);
};

// v0.0.98: полный список файлов репо из GitHub API — заменяет ручной список
Zvuk.prototype._treeFiles = function () {
  var self = this;
  return self._resolveRepo().then(function (repo) {
    return self._treeFromBranch(repo, 'main')
      .fail(function () { return self._treeFromBranch(repo, 'master'); });
  });
};

Zvuk.prototype._treeFromBranch = function (repo, branch) {
  var defer = libQ.defer();
  var url = 'https://api.github.com/repos/' + repo + '/git/trees/' + branch + '?recursive=1';
  var req = https.get(url, { headers: { 'User-Agent': UA } }, function (res) {
    var chunks = [];
    res.on('data', function (c) { chunks.push(c); });
    res.on('end', function () {
      if (res.statusCode !== 200) {
        defer.reject(new Error('HTTP ' + res.statusCode + ' (дерево ' + branch + ')'));
        return;
      }
      try {
        var data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (data.truncated) {
          defer.reject(new Error('Список файлов GitHub усечён'));
          return;
        }
        var files = (data.tree || [])
          .filter(function (t) { return t.type === 'blob'; })
          .map(function (t) { return { path: t.path, sha: t.sha || null }; });
        defer.resolve(files);
      } catch (e) {
        defer.reject(new Error('GitHub вернул некорректный список файлов'));
      }
    });
  });
  req.on('error', function (e) { defer.reject(new Error('Сеть: ' + e.message)); });
  req.setTimeout(15000, function () {
    req.destroy();
    defer.reject(new Error('Таймаут списка файлов'));
  });
  return defer.promise;
};


// v0.1.36: кнопка «Удалить ненужные файлы» в секции «Обновления».
Zvuk.prototype.cleanupUnusedFiles = function () {
  var self = this;
  var removed = 0;
  var freed = 0;
  var errors = [];

  function sizeOf(p) {
    try {
      var st = fs.lstatSync(p);
      if (st.isSymbolicLink()) { return 0; }
      if (!st.isDirectory()) { return st.size || 0; }
      var total = 0;
      fs.readdirSync(p).forEach(function (name) {
        total += sizeOf(path.join(p, name));
      });
      return total;
    } catch (e) { return 0; }
  }

  function remove(p, label) {
    if (!fs.existsSync(p)) { return; }
    var size = sizeOf(p);
    try {
      fs.rmSync(p, { recursive: true, force: true });
      removed++;
      freed += size;
      self.logger.info('ZVUK: cleanup: удалено ' + p + ' (' + size + ' байт)');
    } catch (e) {
      errors.push(label + ': ' + (e && e.message ? e.message : e));
      self.logger.warn('ZVUK: cleanup: не удалось удалить ' + p + ': ' + e);
    }
  }

  var clone = '/home/volumio/SberZvuk';
  if (fs.existsSync(clone) && fs.existsSync(path.join(clone, '.git'))) {
    remove(clone, 'клон репозитория');
  }
  remove('/tmp/plugins', 'временные файлы установщика');
  remove('/data/temp/downloaded_plugin', 'временные файлы установщика');
  remove('/tmp/installog', 'лог установщика');
  remove('/tmp/zvuk-npm-install.log', 'лог установки зависимостей');

  var backups = [];
  function findBackups(dir, depth) {
    if (depth > 3) { return; }
    var entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    entries.forEach(function (entry) {
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') { return; }
        findBackups(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && /\.bak$/.test(entry.name)) {
        backups.push(path.join(dir, entry.name));
      }
    });
  }
  findBackups(__dirname, 0);
  backups.forEach(function (p) { remove(p, 'резервная копия'); });

  var freedMb = (freed / 1048576).toFixed(1).replace('.', ',');
  var removedText = 'Удалено объектов: ' + removed + ', освобождено ' + freedMb + ' МБ.';
  if (errors.length) {
    var errText = 'Очистка завершена с ошибками: ' + errors.slice(0, 2).join('; ');
    if (errors.length > 2) { errText += ' и ещё ' + (errors.length - 2); }
    if (removed) { errText = removedText + ' ' + errText; }
    self.commandRouter.pushToastMessage('warning', 'Звук', errText);
  } else if (removed) {
    self.commandRouter.pushToastMessage('success', 'Звук', removedText);
  } else {
    self.commandRouter.pushToastMessage('success', 'Звук', 'Лишних файлов не найдено.');
  }
  self.logger.info('ZVUK: cleanup: объектов ' + removed + ', ошибок ' + errors.length + ', освобождено ' + freed + ' байт');
  return libQ.resolve();
};

Zvuk.prototype._applyUpdate = function (remoteVersion, fetched) {
  var self = this;
  var tx;
  try {
    tx = UpdateGuard.applyFiles(__dirname, fetched);
  } catch (e) {
    self.logger.error('ZVUK: update: validation/write failed: ' + (e && e.message ? e.message : e));
    self.commandRouter.pushToastMessage('error', 'Звук',
      'Обновление не удалось: ' + (e && e.message ? e.message : e) + '. Установленная версия не изменена.');
    return;
  }
  self.logger.info('ZVUK: update: written ' + tx.written + ' files, version ' + remoteVersion);

  function finishSuccess(installRan) {
    // v0.0.98: пересборка волны-иконок — сносим кэш, новый код перерисует при рестарте
    try {
      var iconsDir = path.join(__dirname, 'icons');
      fs.readdirSync(iconsDir).forEach(function (f) {
        if (/^wave_\d+\.(png|json)$/.test(f)) { fs.unlinkSync(path.join(iconsDir, f)); }
      });
      self.logger.info('ZVUK: update: кэш волны-иконок очищен');
    } catch (e) { self.logger.error('ZVUK: update: cache clear: ' + e); }
    var names = fetched.map(function (r) { return r.file; }).join(', ');
    self.commandRouter.pushToastMessage('success', 'Звук',
      'Обновление до ' + remoteVersion + ' установлено (' + tx.written + ' файл.' +
      (installRan ? ', зависимости проверены' : '') + '): ' + names.slice(0, 140) +
      '. Перезапуск через 5 секунд...');
    setTimeout(function () {
      exec('sudo systemctl restart volumio', function (err) {
        if (err) { self.logger.error('ZVUK: restart failed: ' + err); }
      });
    }, 5000);
  }

  var installPath = path.join(__dirname, 'install.sh');
  if (!fs.existsSync(installPath)) {
    self.logger.warn('ZVUK: update: install.sh не найден — зависимости не проверялись');
    finishSuccess(false);
    return;
  }
  try {
    execFile('/bin/bash', [installPath], {
      cwd: __dirname,
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024
    }, function (err, stdout, stderr) {
      if (err) {
        self.logger.error('ZVUK: update: install.sh failed: ' + (err && err.message ? err.message : err) +
          (stderr ? ' / ' + String(stderr).trim().slice(-1000) : ''));
        tx.rollback();
        self.logger.warn('ZVUK: update: файлы возвращены к предыдущей версии');
        self.commandRouter.pushToastMessage('error', 'Звук',
          'Обновление отменено: install.sh завершился с ошибкой. Файлы возвращены.');
        return;
      }
      if (stdout) { self.logger.info('ZVUK: update: install.sh: ' + String(stdout).trim().slice(-1000)); }
      if (stderr) { self.logger.info('ZVUK: update: install.sh stderr: ' + String(stderr).trim().slice(-1000)); }
      finishSuccess(true);
    });
  } catch (e) {
    self.logger.error('ZVUK: update: install.sh launch failed: ' + (e && e.message ? e.message : e));
    tx.rollback();
    self.logger.warn('ZVUK: update: файлы возвращены к предыдущей версии');
    self.commandRouter.pushToastMessage('error', 'Звук',
      'Обновление отменено: не удалось запустить install.sh. Файлы возвращены.');
  }
};
