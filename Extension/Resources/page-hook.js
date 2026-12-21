// Runs in the page's own JavaScript world. Watches fetch/XHR for video streams and subtitle files
// (their text included, since the page's cookies and tokens are already applied) and hands them
// to content.js with window.postMessage.
(() => {
  // Safari may run this manifest entry in the extension's own world instead of the page's, where patching
  // fetch or TextDecoder sees nothing the page does. There the extension API is visible; in the page it isn't.
  // Leave it to content.js, which adds this file to the page as a script tag when the marker below is missing.
  // (Pages can see a little of the extension API when it lets them message it, but never getURL.)
  if (typeof globalThis.browser?.runtime?.getURL === 'function' || typeof globalThis.chrome?.runtime?.getURL === 'function') return;
  if (window.__softSubsHooked) return;
  window.__softSubsHooked = true;
  // How this copy got here, for the helper's log: content.js also adds it as a script tag, in case Safari
  // ran the manifest's copy somewhere the page's own code doesn't see.
  const via = document.currentScript ? 'tag' : 'manifest';
  document.documentElement?.setAttribute('data-softsubs-hooked', via);

  const STREAM = /\.(m3u8|mpd|mp4|m4v|mov)(\?|#|$)/i;
  const SUBTITLE_URL = /\.(vtt|webvtt|srt|ttml|dfxp)(\?|#|$)/i;
  const SUBTITLE_TYPE = /vtt|ttml|srt|subrip|text\/plain|xml/i;
  const MAX_TEXT = 5 * 1024 * 1024;

  const post = (message) => window.postMessage({ source: 'softsubs-hook', ...message }, '*');
  post({ kind: 'hello', via });

  const streamType = (url, contentType) => {
    if (/mpegurl/i.test(contentType) || /\.m3u8/i.test(url)) return 'hls';
    if (/dash\+xml/i.test(contentType) || /\.mpd/i.test(url)) return 'dash';
    return 'file';
  };

  const looksLikeSubtitles = (text) =>
    /^﻿?WEBVTT/.test(text) ||
    /<tt[\s>]/.test(text.slice(0, 4000)) ||
    /^﻿?\s*\d+\s*\r?\n\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(text);

  // Playlists are often served from URLs without an extension and with a generic type, so also check
  // whether a response starts like one. Media and images are skipped; only the first bytes are read.
  const PLAYLIST_START = /^\uFEFF?\s*#EXTM3U/;
  const NOT_A_PLAYLIST = /^(video|audio|image|font)\/|javascript|css/i;

  // Some sites encrypt their playlists and decrypt them in their own player. Responses that claim to be a
  // playlist but aren't readable are numbered in the order they arrive, and the decrypted playlists caught
  // below in the order they appear, so content.js can pair each decrypted playlist with its URL.
  let responses = 0;

  const inspect = (rawUrl, contentType, readText, readStart) => {
    let url;
    try { url = new URL(rawUrl, location.href).href; } catch { return; }
    if (!/^https?:/.test(url)) return;
    const known = STREAM.test(url) || /mpegurl|dash\+xml/i.test(contentType);
    const hls = /\.m3u8/i.test(url) || /mpegurl/i.test(contentType);
    if (known) post({ kind: 'stream', url, type: streamType(url, contentType) });
    if ((!known || hls) && !NOT_A_PLAYLIST.test(contentType)) {
      const order = ++responses;
      // Called now, not in a later microtask: the page may start reading the body straight away.
      new Promise((resolve) => resolve(readStart()))
        .then((start) => {
          if (typeof start !== 'string') return;
          if (PLAYLIST_START.test(start)) {
            if (!known) post({ kind: 'stream', url, type: 'hls' });
          } else if (hls) {
            post({ kind: 'encrypted', url, order });
          }
        })
        .catch(() => {});
    }
    if (!SUBTITLE_URL.test(url) && !SUBTITLE_TYPE.test(contentType)) return;
    Promise.resolve()
      .then(readText)
      .then((text) => {
        if (typeof text === 'string' && text.length < MAX_TEXT && looksLikeSubtitles(text)) {
          post({ kind: 'subtitles', url, text });
        }
      })
      .catch(() => {});
  };

  const decoder = new TextDecoder();
  const decodeStart = (bytes) => decoder.decode(bytes.subarray(0, 64));

  // Decrypted playlists: watch what the page's own code turns into text. The check is cheap (the first few
  // characters), as some of these run often.
  const MAX_DECRYPTED = 20;
  const decrypted = new Set();
  const caught = (value) => {
    if (typeof value !== 'string' || value.length > MAX_TEXT || decrypted.size >= MAX_DECRYPTED) return;
    if (!PLAYLIST_START.test(value.slice(0, 32)) || !/#EXT-X-STREAM-INF|#EXTINF/.test(value) || decrypted.has(value)) return;
    decrypted.add(value);
    post({ kind: 'decrypted', text: value });
  };
  const watchResult = (owner, name) => {
    const original = owner?.[name];
    if (typeof original !== 'function') return;
    owner[name] = function () {
      const result = original.apply(this, arguments);
      try { caught(result); } catch {}
      return result;
    };
  };
  watchResult(window, 'atob');
  watchResult(window, 'decodeURIComponent');
  if (window.TextDecoder) watchResult(TextDecoder.prototype, 'decode');
  if (window.SubtleCrypto?.prototype.decrypt) {
    const originalDecrypt = SubtleCrypto.prototype.decrypt;
    SubtleCrypto.prototype.decrypt = function () {
      const promise = originalDecrypt.apply(this, arguments);
      promise.then((buffer) => {
        const bytes = new Uint8Array(buffer);
        if (bytes.byteLength < MAX_TEXT && PLAYLIST_START.test(decodeStart(bytes))) caught(decoder.decode(bytes));
      }).catch(() => {});
      return promise;
    };
  }
  // Players that hand the decrypted playlist to their HLS library as a blob: URL.
  if (URL.createObjectURL) {
    const originalCreate = URL.createObjectURL;
    URL.createObjectURL = function (object) {
      const result = originalCreate.apply(this, arguments);
      try {
        if (object instanceof Blob && object.size < MAX_TEXT && !NOT_A_PLAYLIST.test(object.type)) {
          object.text().then(caught, () => {});
        }
      } catch {}
      return result;
    };
  }

  // Reads one chunk of a copy of the body, then cancels it, so big responses aren't buffered twice.
  const readResponseStart = async (response) => {
    const reader = response.clone().body?.getReader();
    if (!reader) return null;
    try {
      const { value } = await reader.read();
      return value ? decodeStart(value) : null;
    } finally {
      reader.cancel().catch(() => {});
    }
  };

  const originalFetch = window.fetch;
  window.fetch = function (input, init) {
    const promise = originalFetch.apply(this, arguments);
    promise.then((response) => {
      const url = response.url || (input && input.url) || String(input);
      inspect(url, response.headers.get('content-type') || '', () => response.clone().text(), () => readResponseStart(response));
    }, () => {});
    return promise;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__softSubsUrl = url;
    return originalOpen.apply(this, arguments);
  };

  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', () => {
      inspect(this.responseURL || String(this.__softSubsUrl), this.getResponseHeader('content-type') || '', () => {
        if (this.responseType === '' || this.responseType === 'text') return this.responseText;
        if (this.response instanceof ArrayBuffer && this.response.byteLength < MAX_TEXT) {
          return new TextDecoder().decode(this.response);
        }
        return null;
      }, () => {
        if (this.responseType === '' || this.responseType === 'text') return this.responseText.slice(0, 64);
        if (this.response instanceof ArrayBuffer) return decodeStart(new Uint8Array(this.response));
        return null;
      });
    });
    return originalSend.apply(this, arguments);
  };
})();
