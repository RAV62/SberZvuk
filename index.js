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
  return Promise.resolve();
};

Zvuk.prototype.onStop = function () {
  var self = this;
  return Promise.resolve();
};

Zvuk.prototype.getConfigurationFiles = function () {
  return ['config.json'];
};

Zvuk.prototype.getPluginId = function () {
  return 'music_service/zvuk';
};

// в”Ђв”Ђв”Ђ Р‘СЂР°СѓР·РёРЅРі: РїР»РёС‚РєРё РџР»РµР№Р»РёСЃС‚С‹ / РР·Р±СЂР°РЅРЅРѕРµ в”Ђв”Ђв”Ђ

Zvuk.prototype.onLibraryChanged = function () {};

Zvuk.prototype.getBrowseSources = function () {
  return [{
    name: 'Р—РІСѓРє',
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
            title: 'Р—РІСѓРє',
            availableListViews: ['grid', 'list'],
            items: [
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'РџР»РµР№Р»РёСЃС‚С‹',
                icon: 'fa fa-list',
                uri: 'zvuk/playlists'
              },
              {
                service: 'zvuk',
                type: 'item-no-action',
                title: 'РР·Р±СЂР°РЅРЅРѕРµ',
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

