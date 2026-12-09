'use strict';

const fs = require('fs');
const path = require('path');
const libQ = require('kew');
const vconf = require('v-conf');

module.exports = Zvuk;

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

// ---------- Браузинг: плитки Плейлисты / Избранное ----------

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
  } else {
    defer.resolve({ navigation: { prev: { uri: 'zvuk' }, lists: [] } });
  }

  return defer.promise;
};
