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

  self.config
