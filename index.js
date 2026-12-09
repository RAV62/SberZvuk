var fs=require('fs-extra');
var path=require('path');
var libQ=require('kew');
var vconf=require('v-conf');

module.exports=ControllerZvuk;

function ControllerZvuk(context) {
  var self=this;
  self.context=context;
  self.commandRouter=context.coreCommand;
  self.logger=context.logger;
  self.configManager=context.configManager;
}

ControllerZvuk.prototype.onVolumioStart=function() {
  var self=this;
  var configFile=self.commandRouter.pluginConfigurationFile;
  self.config=new (require('v-conf'))();
  self.config.loadFile(configFile);
  self.logger.info('ZVUK: plugin starting, token set: ' + (self.config.get('token') ? 'yes' : 'no'));
  return libQ.resolve();
};

ControllerZvuk.prototype.onStart=function() {
  var self=this;
  self.addToBrowseSources();
  return libQ.resolve();
};

ControllerZvuk.prototype.onStop=function() {
  return libQ.resolve();
};

ControllerZvuk.prototype.getConfigurationFiles=function() {
  return ['config.json'];
};

/* ---------- Источники ---------- */

ControllerZvuk.prototype.addToBrowseSources=function() {
  var self=this;
  self.commandRouter.volumioAddToBrowseSources({
    name: 'Звук',
    uri: 'zvuk',
    plugin_type: 'music_service',
    plugin_name: 'zvuk',
    albumart: '/albumart?sourceicon=music_service/zvuk/icons/zvuk.png'
  });
};

ControllerZvuk.prototype.handleBrowseUri=function(curUri) {
  var self=this;
  self.logger.info('ZVUK: browse ' + curUri);
  switch (curUri) {
    case 'zvuk':
      return libQ.resolve({
        navigation: {
          prev: { uri: 'music', title: 'Музыка' },
          lists: [{
            title: 'Звук',
            icon: 'fa-music',
            availableListViews: ['list', 'grid'],
            items: [
              { service: 'zvuk', type: 'folder', title: 'Плейлисты', uri: 'zvuk/playlists', icon: 'fa-list' },
              { service: 'zvuk', type: 'folder', title: 'Избранное', uri: 'zvuk/favorites', icon: 'fa-heart' }
            ]
          }]
        }
      });
    default:
      return libQ.reject(new Error('ZVUK: unknown uri ' + curUri));
  }
};

/* ---------- Настройки ---------- */

ControllerZvuk.prototype.getUIConfig=function() {
  var self=this;
  var defer=libQ.defer();
  defer.resolve({
    page: { label: 'Звук', icon: 'fa-music' },
    sections: [{
      id: 'section_account',
      element: 'section',
      label: 'Аккаунт Звук',
      icon: 'fa-plug',
      onSave: { type: 'controller', endpoint: 'music_service/zvuk', method: 'saveOptions' },
      saveButton: { label: 'Сохранить', data: ['token', 'quality'] },
      content: [
        { id: 'token', type: 'text', element: 'input', label: 'Токен', value: self.config.get('token') },
        { id: 'quality', type: 'select', element: 'select', label: 'Качество', value: self.config.get('quality'),
          options: [
            { value: 'high', label: 'Высокое' },
            { value: 'mid', label: 'Среднее' },
            { value: 'low', label: 'Низкое' }
          ] }
      ]
    }]
  });
  return defer.promise;
};

ControllerZvuk.prototype.saveOptions=function(data) {
  var self=this;
  if (data.token) self.config.set('token', data.token.trim());
  if (data.quality) self.config.set('quality', data.quality);
  self.commandRouter.pushToastMessage('success', 'Звук', 'Настройки сохранены');
  return libQ.resolve();
};
