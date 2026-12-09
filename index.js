'use strict';

const fs = require('fs');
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

Zvuk.prototype.getName = function () {
  return 'zvuk';
};

Zvuk.prototype.getCategory = function () {
  return 'music_service';
};

Zvuk.prototype.onVolumioStart = function () {
  var self = this;
  var configFile = '/data/configuration/music_service/zvuk/config.json';

  if (fs.existsSync(configFile)) {
    self.config.loadFile(configFile);
  }
  return Promise.resolve();
};

Zvuk.prototype.onStart = function () {
  var self = this;
  self.token = self.config.get('token') || null;
  self.logger.info('ZVUK: plugin starting, token set: ' + (self.token ? 'yes' : 'no'));
  return Promise.resolve();
};

Zvuk.prototype.onStop = function () {
  return Promise.resolve();
};

Zvuk.prototype.getConfigurationFiles = function () {
  return ['config.json'];
};

// ---- Настройки (страница плагина) ----

Zvuk.prototype.getUIConfig = function () {
  var self = this;
  var uiconf = JSON.parse(fs.readFileSync(__dirname + '/UIConfig.json', 'utf8'));

  uiconf.sections[0].content[0].value = self.config.get('token') || '';
  uiconf.sections[0].content[1].value = self.config.get('quality') || 'high';

  return Promise.resolve(uiconf);
};

Zvuk.prototype.saveOptions = function (data) {
  var self = this;
  var configFile = '/data/configuration/music_service/zvuk/config.json';

  self.config.set('token', data['token'] || '');
  self.config.set('quality', data['quality'] || 'high');

  // Надёжная запись: правим value в существующей структуре файла
  try {
    var saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (saved.token) { saved.token.value = self.config.get('token'); }
    if (saved.quality) { saved.quality.value = self.config.get('quality'); }
    fs.writeFileSync(configFile, JSON.stringify(saved, null, 2));
  } catch (e) {
    self.logger.error('ZVUK: cannot write config: ' + e);
  }

  self.commandRouter.pushToastMessage('success', 'Zvuk', 'Настройки сохранены');
  return Promise.resolve({});
};

// ---- Браузинг: плитки Плейлисты / Избранное ----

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
  self.logger.info('ZVUK: browse ' + uri);

  if (uri === 'zvuk') {
    return {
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
    };
  }

  return { navigation: { prev: { uri: 'zvuk' }, lists: [] } };
};
