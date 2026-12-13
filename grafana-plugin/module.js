define(['@grafana/data', 'react'], function (data, React) {
  'use strict';

  var AppPlugin = data.AppPlugin || (data.default && data.default.AppPlugin);
  var createElement = React.createElement || (React.default && React.default.createElement);

  function buildReplaySrc(props) {
    if (typeof window !== 'undefined' && window.location && window.location.search) {
      return '/replay/' + window.location.search;
    }
    var query = props && props.query;
    if (query && typeof query === 'object') {
      var params = new URLSearchParams();
      Object.keys(query).forEach(function (key) {
        var val = query[key];
        if (val === undefined || val === null || val === '') return;
        if (Array.isArray(val)) {
          val.forEach(function (item) {
            if (item !== undefined && item !== null && item !== '') params.append(key, String(item));
          });
        } else {
          params.set(key, String(val));
        }
      });
      var qs = params.toString();
      if (qs) return '/replay/?' + qs;
    }
    return '/replay/';
  }

  function ReplayPage(props) {
    return createElement('iframe', {
      src: buildReplaySrc(props),
      title: 'TelemetryKit Replay',
      style: {
        width: '100%',
        height: '100%',
        minHeight: 'calc(100vh - 56px)',
        flex: '1 1 auto',
        border: '0',
        display: 'block',
      },
    });
  }

  var plugin = new AppPlugin().setRootPage(ReplayPage);
  return { plugin: plugin };
});
