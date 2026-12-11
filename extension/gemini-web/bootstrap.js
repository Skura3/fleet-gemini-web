(function (root) {
  'use strict';
  root.FLEET_GWEB_BOOTSTRAP = root.FLEET_GWEB_BOOTSTRAP || {
    wsUrl: 'ws://127.0.0.1:18766/ws/extension',
    httpUrl: 'http://127.0.0.1:18766',
    token: '',
    profileId: 'default'
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);