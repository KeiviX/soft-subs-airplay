// Runs in every frame. Collects what page-hook.js saw on the network, plus the page's <video> elements
// and text tracks, and reports it to the popup when asked.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  // The popup injects this again into pages that were open before the extension updated: their first copy
  // can't reach the new extension, though Safari may still report it as connected. So always run; a second
  // copy in a frame only answers the popup twice, which it merges.
  const frameKey = Math.random().toString(36).slice(2);
  const streams = new Map();
  const networkSubtitles = new Map();
  // Sites that encrypt their playlists: the encrypted responses (in the order they arrived) and the playlists
  // the page's player decrypted (in the order it decrypted them). Paired by position when scanned.
  const encrypted = [];
  const decrypted = [];
  const MAX_NETWORK_SUBTITLES = 30;
  const STREAM = /\.(m3u8|mpd|mp4|m4v|mov)(\?|#|$)/i;

  const typeOf = (url) => (/\.m3u8/i.test(url) ? 'hls' : /\.mpd/i.test(url) ? 'dash' : 'file');

  const addStream = (url, type = typeOf(url)) => {
    if (/^https?:/.test(url) && !streams.has(url)) streams.set(url, { url, type, order: streams.size });
  };

  // What arrived from page-hook.js, for the helper's log.
  const heard = { hello: [], messages: 0 };

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.source !== 'softsubs-hook') return;
    // From this frame only. Safari doesn't always give messages from the page's world this window as
    // their source, so its origin counts too.
    if (event.source !== window && event.origin !== location.origin) return;
    heard.messages++;
    if (data.kind === 'hello' && heard.hello.length < 4) heard.hello.push(data.via);
    if (data.kind === 'stream') addStream(data.url, data.type);
    if (data.kind === 'subtitles' && networkSubtitles.size < MAX_NETWORK_SUBTITLES) networkSubtitles.set(data.url, data.text);
    if (data.kind === 'encrypted' && encrypted.length < 40) encrypted.push({ url: data.url, order: data.order });
    if (data.kind === 'decrypted' && decrypted.length < 20) decrypted.push(data.text);
  });

  // Also add page-hook.js to the page as a script tag, straight away: Safari may run the manifest's copy in a
  // world of its own, where it sees none of the page's requests. A copy that finds one already running in
  // the page's world does nothing.
  {
    const script = document.createElement('script');
    script.src = api.runtime.getURL('page-hook.js');
    script.onload = script.onerror = () => script.remove();
    (document.head || document.documentElement)?.append(script);
  }

  const cuesOf = (track) => {
    try {
      return track?.cues
        ? Array.from(track.cues, (cue) => ({ start: cue.startTime, end: cue.endTime, text: cue.text ?? '' })).filter((cue) => cue.text)
        : [];
    } catch {
      return [];
    }
  };

  const describe = (video) => {
    const rect = video.getBoundingClientRect();
    const src = video.currentSrc || video.src || '';
    return {
      currentTime: video.currentTime,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      paused: video.paused,
      area: Math.round(rect.width * rect.height),
      src: /^https?:/.test(src) ? src : null,
      // A blob: source means the page's player feeds the video in itself, so its address isn't on the element.
      sourceKind: /^https?:/.test(src) ? 'url' : /^blob:/.test(src) ? 'blob' : src ? 'other' : 'none',
      drm: !!video.mediaKeys,
    };
  };

  const labelFromUrl = (url) => {
    try {
      return decodeURIComponent(new URL(url).pathname.split('/').pop()).replace(/\.\w+$/, '') || 'Subtitles';
    } catch {
      return 'Subtitles';
    }
  };

  const bestVideo = () =>
    [...document.querySelectorAll('video')].sort(
      (a, b) => (!b.paused) - (!a.paused) || b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight
    )[0];

  function scan() {
    for (const entry of performance.getEntriesByType('resource')) {
      if (STREAM.test(entry.name)) addStream(entry.name);
    }

    const videos = [...document.querySelectorAll('video')];
    const subtitles = [];
    videos.forEach((video, videoIndex) => {
      const src = video.currentSrc || video.src;
      if (/^https?:/.test(src)) addStream(src);

      const elements = [...video.querySelectorAll('track')];
      for (const element of elements) {
        if (!['subtitles', 'captions', ''].includes(element.kind) || !element.src) continue;
        subtitles.push({
          id: `track:${element.src}`,
          label: element.label || element.srclang || 'Subtitles',
          language: element.srclang || '',
          src: element.src,
          showing: element.track?.mode === 'showing',
          cues: cuesOf(element.track),
        });
      }
      Array.from(video.textTracks).forEach((track, trackIndex) => {
        if (!['subtitles', 'captions'].includes(track.kind)) return;
        if (elements.some((element) => element.track === track)) return;
        const cues = cuesOf(track);
        if (!cues.length) return;
        subtitles.push({
          id: `texttrack:${videoIndex}:${trackIndex}`,
          label: track.label || track.language || 'Subtitles',
          language: track.language || '',
          showing: track.mode === 'showing',
          cues,
        });
      });
    });

    for (const [url, text] of networkSubtitles) {
      // HLS subtitle segments carry X-TIMESTAMP-MAP; they're fragments, not whole files.
      if (/X-TIMESTAMP-MAP/.test(text)) continue;
      const cues = SoftSubs.parse(text);
      if (cues.length) subtitles.push({ id: `net:${url}`, label: labelFromUrl(url), language: '', cues });
    }

    const best = bestVideo();
    // Embedded players, largest first, so the popup can name one it couldn't see into.
    const iframes = [...document.querySelectorAll('iframe')]
      .map((iframe) => ({ src: iframe.src, area: iframe.clientWidth * iframe.clientHeight }))
      .filter((iframe) => /^https?:/.test(iframe.src) && iframe.area > 0)
      .sort((a, b) => b.area - a.area);
    return {
      frameKey,
      pageUrl: location.href,
      isTop: window === window.top,
      video: best ? describe(best) : null,
      streams: [...streams.values()],
      subtitles,
      iframes,
      // For the helper's log: whether the page script runs in this frame and what it caught.
      capture: {
        hooked: document.documentElement?.getAttribute('data-softsubs-hooked') ?? false,
        hello: heard.hello,
        messages: heard.messages,
        streams: streams.size,
        encrypted: encrypted.length,
        decrypted: decrypted.length,
      },
      playlists: (() => {
        const sorted = [...encrypted].sort((a, b) => a.order - b.order);
        return decrypted.map((text, index) => ({ url: sorted[index]?.url ?? null, text }));
      })(),
    };
  }

  api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'softsubs:scan') {
      const result = scan();
      // Frames without a video only broadcast, so they can't win the race to answer the popup.
      Promise.resolve(api.runtime.sendMessage({ type: 'softsubs:scan-result', result })).catch(() => {});
      if (!result.video) return false;
      sendResponse(result);
      return false;
    }
    if (message?.type === 'softsubs:pause' && message.frameKey === frameKey) {
      bestVideo()?.pause();
    }
    return false;
  });
})();
