'use strict';

const fs = require('fs');
const path = require('path');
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

Zvuk.prototype.onVolumioStart = function () {
  var self = this;
  var configFile = self.commandRouter.pluginConfigFile(self.getPluginId() + '/config.json');
  self.config.loadFile(configFile);
};

Zvuk.prototype.onStart = function () {
  var self = this;
  self.token = self.config.get('token') || null;
  self.logger.info('ZVUK: plugin starting, token set: ' + (self.token ? 'yes' : 'no'));
  return libQ.resolve();
};

Zvuk.prototype.onStop = function () {
  var self = this;
  return libQ.resolve();
};

Zvuk.prototype.getConfigurationFiles = function () {
  return ['config.json'];
};

Zvuk.prototype.getPluginId = function () {
  return 'music_service/zvuk';
};

// ─── Браузинг: плитки Плейлисты / Избранное ───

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
