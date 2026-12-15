define(['@grafana/data', '@grafana/runtime', 'react'], function (data, runtime, React) {
  'use strict';

  var AppPlugin = data.AppPlugin || (data.default && data.default.AppPlugin);
  var locationService = runtime.locationService || (runtime.default && runtime.default.locationService);
  var R = React.createElement ? React : React.default;
  var MESSAGE_TYPE = 'telemetrykit-replay:navigate';

  // Only a query string ("" or "?..."), never a path: the player can change filters and the session, nothing else.
  function cleanSearch(search) {
    if (typeof search !== 'string' || search.length > 2048) return null;
    if (search === '' || search === '?') return '';
    return search.charAt(0) === '?' ? search : null;
  }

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

  // The player runs in a same-origin iframe. Its navigation (session list <-> session, filters, pages) is mirrored into
  // Grafana's URL, so a refresh, a copied link or Back/Forward return to the same view. A Grafana URL change that did not
  // come from the player (Back/Forward, a pasted link) points the iframe at it.
  function ReplayPage(props) {
    var srcState = R.useState(function () {
      return buildReplaySrc(props);
    });
    var src = srcState[0];
    var setSrc = srcState[1];
    var frameRef = R.useRef(null);
    var lastSearch = R.useRef(window.location.search || '');

    R.useEffect(function () {
      function onMessage(e) {
        var frame = frameRef.current;
        if (e.origin !== window.location.origin || !frame || e.source !== frame.contentWindow) return;
        var msg = e.data;
        if (!msg || msg.type !== MESSAGE_TYPE) return;
        var search = cleanSearch(msg.search);
        if (search === null || search === (window.location.search || '')) return;
        lastSearch.current = search;
        if (locationService) {
          locationService.push({ pathname: locationService.getLocation().pathname, search: search });
        } else {
          window.history.pushState(null, '', window.location.pathname + search);
        }
      }
      window.addEventListener('message', onMessage);

      function onLocation(search) {
        search = search || '';
        if (search === lastSearch.current) return;
        lastSearch.current = search;
        // location.replace adds no history entry (changing src would, and that drops the Forward entries)
        var win = frameRef.current && frameRef.current.contentWindow;
        if (win) win.location.replace('/replay/' + search);
        else setSrc('/replay/' + search);
      }
      var unlisten = null;
      var history = locationService && locationService.getHistory && locationService.getHistory();
      if (history && history.listen) {
        unlisten = history.listen(function (loc) {
          onLocation((loc && loc.location ? loc.location : loc).search);
        });
      } else {
        var onPop = function () {
          onLocation(window.location.search);
        };
        window.addEventListener('popstate', onPop);
        unlisten = function () {
          window.removeEventListener('popstate', onPop);
        };
      }
      return function () {
        window.removeEventListener('message', onMessage);
        if (unlisten) unlisten();
      };
    }, []);

    return R.createElement('iframe', {
      ref: frameRef,
      src: src,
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
