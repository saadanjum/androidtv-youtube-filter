/**
 * YouTube Mix — Real-Time InnerTube JSON Sanitizer & Transcript Scanner
 * Supports both Android TV (https://www.youtube.com/tv) and Tablet Mode (https://m.youtube.com)
 */
(function () {
  if (window.__YOUTUBE_MIX_INJECTED__) return;
  window.__YOUTUBE_MIX_INJECTED__ = true;

  function isYouTubeTvPage() {
    try {
      return (
        window.location.hostname.includes('youtube.com') &&
        window.location.pathname.startsWith('/tv')
      );
    } catch (_) {
      return false;
    }
  }

  function isYouTubeKidsPage() {
    try {
      return window.location.hostname.includes('youtubekids.com');
    } catch (_) {
      return false;
    }
  }

  function isMobileYouTubePage() {
    try {
      return (
        isYouTubeKidsPage() ||
        (window.location.hostname.includes('youtube.com') &&
          !window.location.pathname.startsWith('/tv'))
      );
    } catch (_) {
      return false;
    }
  }

  // Hook window.close() so when YouTube TV's "Exit" dialog or root Back button is triggered, the native Android TV app exits cleanly
  const originalWindowClose = window.close.bind(window);
  window.close = function () {
    try {
      if (window.YouTubeMixBridge && window.YouTubeMixBridge.closeApp) {
        window.YouTubeMixBridge.closeApp();
        return;
      }
    } catch (_) {}
    originalWindowClose();
  };

  // Android TV Cobalt Virtual Microphone Bridge (only needed on youtube.com/tv; tablets use native keyboard/mic)
  if (isYouTubeTvPage()) {
    try {
      if (navigator.mediaDevices) {
      if (navigator.mediaDevices.enumerateDevices) {
        const origEnumerate = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
        navigator.mediaDevices.enumerateDevices = async function () {
          let devices = [];
          try {
            devices = await origEnumerate();
          } catch (_) {}
          const hasAudioInput = devices.some((d) => d && d.kind === 'audioinput');
          if (!hasAudioInput) {
            devices.push({
              deviceId: 'default',
              kind: 'audioinput',
              label: 'Android TV Voice Remote Microphone',
              groupId: 'default',
              toJSON() {
                return this;
              }
            });
          }
          return devices;
        };
      }

      const origGetUserMedia = navigator.mediaDevices.getUserMedia
        ? navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
        : null;

      navigator.mediaDevices.getUserMedia = async function (constraints) {
        if (constraints && constraints.audio) {
          // Return a silent WebAudio MediaStream so WebView does NOT grab exclusive hardware mic lock!
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          const ctx = new AudioCtx();
          const dest = ctx.createMediaStreamDestination();
          return dest.stream;
        }
        if (origGetUserMedia) {
          return origGetUserMedia(constraints);
        }
        throw new DOMException('NotSupported', 'NotSupportedError');
      };
    }

    class NativeBridgeMediaRecorder {
      constructor(stream, options = {}) {
        this.stream = stream;
        this.mimeType = (options && options.mimeType) || 'audio/webm;codecs=opus';
        this.state = 'inactive';
        this.ondataavailable = null;
        this.onstart = null;
        this.onstop = null;
        this.onerror = null;
        this._listeners = { dataavailable: [], start: [], stop: [], error: [] };
      }

      addEventListener(type, cb) {
        if (this._listeners[type]) this._listeners[type].push(cb);
      }

      removeEventListener(type, cb) {
        if (this._listeners[type]) {
          this._listeners[type] = this._listeners[type].filter((fn) => fn !== cb);
        }
      }

      _emit(type, eventObj) {
        const handler = this[`on${type}`];
        if (typeof handler === 'function') {
          try {
            handler(eventObj);
          } catch (_) {}
        }
        if (this._listeners[type]) {
          this._listeners[type].forEach((fn) => {
            try {
              fn(eventObj);
            } catch (_) {}
          });
        }
      }

      start(timeslice) {
        if (this.state !== 'inactive') return;
        this.state = 'recording';
        window.__activeYouTubeMixRecorder = this;
        this._emit('start', new Event('start'));

        if (window.YouTubeMixBridge && window.YouTubeMixBridge.startNativeVoiceSearch) {
          try {
            window.YouTubeMixBridge.startNativeVoiceSearch();
          } catch (_) {}
        }
      }

      stop() {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        if (window.__activeYouTubeMixRecorder === this) {
          window.__activeYouTubeMixRecorder = null;
        }
        if (window.YouTubeMixBridge && window.YouTubeMixBridge.stopNativeVoiceSearch) {
          try {
            window.YouTubeMixBridge.stopNativeVoiceSearch();
          } catch (_) {}
        }
        this._emit('stop', new Event('stop'));
      }

      pause() {
        this.state = 'paused';
      }

      resume() {
        this.state = 'recording';
      }
    }

    window.MediaRecorder = function (stream, options) {
      return new NativeBridgeMediaRecorder(stream, options);
    };

    window.MediaRecorder.isTypeSupported = function () {
      return true;
    };
  } catch (e) {
    console.warn('[YouTubeMix] Audio bridge error:', e);
  }
  } // end if (isYouTubeTvPage())

  // Called by MainActivity when background SpeechRecognizer finishes recognizing speech from the TV remote
  window.__onNativeVoiceEnded = function () {
    if (window.__activeYouTubeMixRecorder) {
      try {
        window.__activeYouTubeMixRecorder.stop();
      } catch (_) {}
    }
  };

  const blockedVideoIds = new Set();

  function loadConfig() {
    try {
      if (window.YouTubeMixBridge && window.YouTubeMixBridge.getFilterConfig) {
        const raw = window.YouTubeMixBridge.getFilterConfig();
        return JSON.parse(raw);
      }
    } catch (e) {
      console.warn('[YouTubeMix] Failed to load config from bridge:', e);
    }
    return {
      hideShorts: true,
      blockCensoredCaptions: true,
      titleKeywords: [],
      transcriptPhrases: ['what the heck', 'what the hell'],
      blockedChannels: []
    };
  }

  function isWatchScreen() {
    const hash = window.location.hash || '';
    const pathname = window.location.pathname || '';
    const href = window.location.href || '';
    return hash.includes('/watch') || pathname.startsWith('/watch') || href.includes('/watch?');
  }

  // Force hardware-decoded <=1080p streams in MediaSource Extensions
  // On Android TV: enforces H.264 (avc1) <=30fps <=1080p to eliminate WebView GPU texture stutter.
  // On Tablets: rejects software-heavy AV1 (av01) and >1080p for smooth battery-friendly playback.
  try {
    if (window.MediaSource && typeof window.MediaSource.isTypeSupported === 'function') {
      const origIsTypeSupported = window.MediaSource.isTypeSupported.bind(window.MediaSource);
      window.MediaSource.isTypeSupported = function (mimeType) {
        if (typeof mimeType === 'string') {
          const lower = mimeType.toLowerCase();
          if (lower.startsWith('video/')) {
            if (lower.includes('av01') || lower.includes('vp09.02') || lower.includes('vp9.2')) {
              return false;
            }
            if (isYouTubeTvPage() && (lower.includes('vp9') || lower.includes('vp09'))) {
              return false;
            }
          }
          if (isYouTubeTvPage()) {
            const fpsMatch = lower.match(/framerate=(\d+)/);
            if (fpsMatch && parseInt(fpsMatch[1], 10) > 30) {
              return false;
            }
          }
          const heightMatch = lower.match(/height=(\d+)/);
          if (heightMatch && parseInt(heightMatch[1], 10) > 1080) {
            return false;
          }
          const widthMatch = lower.match(/width=(\d+)/);
          if (widthMatch && parseInt(widthMatch[1], 10) > 1920) {
            return false;
          }
        }
        return origIsTypeSupported(mimeType);
      };
    }
  } catch (e) {
    console.warn('[YouTubeMix] MediaSource codec filter error:', e);
  }

  let currentConfig = loadConfig();
  window.__updateYouTubeMixConfig = function (newConfig) {
    if (typeof newConfig === 'string') {
      try {
        currentConfig = JSON.parse(newConfig);
      } catch (_) {}
    } else if (newConfig && typeof newConfig === 'object') {
      currentConfig = newConfig;
    } else {
      currentConfig = loadConfig();
    }
    applyMobileTabletStyles();
    if (!isWatchScreen()) {
      sweepLiveDomShelvesAndTiles();
    }
  };

  // Clean up "Open in YouTube App" upsells & Shorts UI chrome on Tablet Mode (m.youtube.com)
  function applyMobileTabletStyles() {
    if (!isMobileYouTubePage()) return;
    try {
      const cfg = currentConfig || loadConfig();
      if (!document.head) return;
      let style = document.getElementById('ytmix-mobile-fix');
      if (!style) {
        style = document.createElement('style');
        style.id = 'ytmix-mobile-fix';
        document.head.appendChild(style);
      }
      style.textContent = `
        ytm-app-promo-banner,
        ytm-mealbar-promo-renderer,
        .open-app-button,
        a[href^="intent://"],
        a[href^="vnd.youtube:"] {
          display: none !important;
        }
        ${
          cfg.hideShorts
            ? `
        ytm-reel-shelf-renderer,
        ytm-shorts-lockup-view-model,
        ytm-pivot-bar-item-renderer:has(.pivot-shorts),
        a[href^="/shorts"] {
          display: none !important;
        }
        `
            : ''
        }
      `;
    } catch (_) {}
  }

  // Normalize 1080p Android TV WebView viewport & prevent post-login scroll/offset cut-offs (TV Mode ONLY)
  function enforceTvViewportFit() {
    if (!isYouTubeTvPage() || isWatchScreen()) return;
    try {
      // 1. Ensure viewport meta matches device-width 1.0 without user-scalable shifts
      let vp = document.querySelector('meta[name="viewport"]');
      if (!vp && document.head) {
        vp = document.createElement('meta');
        vp.name = 'viewport';
        document.head.appendChild(vp);
      }
      if (vp && vp.content !== 'width=device-width, initial-scale=1.0, maximum-scale=1.0, minimum-scale=1.0, user-scalable=no') {
        vp.content = 'width=device-width, initial-scale=1.0, maximum-scale=1.0, minimum-scale=1.0, user-scalable=no';
      }

      // 2. Inject strict fullscreen positioning CSS so youtube.com/tv never shifts negative top/left after OAuth redirect
      if (document.head && !document.getElementById('ytmix-viewport-fix')) {
        const style = document.createElement('style');
        style.id = 'ytmix-viewport-fix';
        style.textContent = `
          html, body {
            margin: 0 !important;
            padding: 0 !important;
            width: 100vw !important;
            height: 100vh !important;
            overflow: hidden !important;
            position: fixed !important;
            top: 0 !important;
            left: 0 !important;
            background: #000 !important;
          }
          ytlr-app, #app, #container {
            top: 0 !important;
            left: 0 !important;
            margin: 0 !important;
          }
        `;
        document.head.appendChild(style);
      }

      // 3. Reset any accidental scroll offset caused by login input focus
      if (window.scrollX !== 0 || window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
    } catch (_) {}
  }

  document.addEventListener('DOMContentLoaded', () => {
    enforceTvViewportFit();
    applyMobileTabletStyles();
  });
  window.addEventListener('load', () => {
    enforceTvViewportFit();
    applyMobileTabletStyles();
    if (!isWatchScreen()) sweepLiveDomShelvesAndTiles();
  });
  window.addEventListener('resize', enforceTvViewportFit);
  window.addEventListener('hashchange', enforceTvViewportFit);
  window.addEventListener('scroll', () => {
    if (isYouTubeTvPage() && (window.scrollX !== 0 || window.scrollY !== 0)) {
      window.scrollTo(0, 0);
    }
  });

  // Helper to extract human-readable text from YouTube InnerTube Text objects
  function extractText(node) {
    if (!node) return '';
    if (typeof node === 'string') return node;
    if (typeof node.simpleText === 'string') return node.simpleText;
    if (Array.isArray(node.runs)) {
      return node.runs.map((r) => r.text || '').join('');
    }
    if (node.accessibility && node.accessibility.accessibilityData && node.accessibility.accessibilityData.label) {
      return node.accessibility.accessibilityData.label;
    }
    return '';
  }

  // Extract metadata from any video renderer node (TV tileRenderer + Mobile/Tablet videoWithContextRenderer, richItemRenderer, lockupViewModel, etc.)
  function inspectVideoNode(item) {
    if (!item || typeof item !== 'object') return null;

    // Unwrap richItemRenderer (used heavily on m.youtube.com & desktop Home feeds)
    const unwrapped =
      (item.richItemRenderer && item.richItemRenderer.content) || item;

    const renderer =
      unwrapped.tileRenderer ||
      unwrapped.videoWithContextRenderer ||
      unwrapped.kidsCompactVideoRenderer ||
      unwrapped.kidsVideoRenderer ||
      unwrapped.kidsCompactPlaylistRenderer ||
      unwrapped.videoRenderer ||
      unwrapped.compactVideoRenderer ||
      unwrapped.gridVideoRenderer ||
      unwrapped.watchCardCompactVideoRenderer ||
      unwrapped.watchCardHeroVideoRenderer ||
      unwrapped.lockupViewModel ||
      unwrapped.reelItemRenderer ||
      unwrapped.shortsLockupViewModel ||
      unwrapped.shortsLockupViewModelV2 ||
      (unwrapped.content && unwrapped.content.tileRenderer) ||
      null;

    if (!renderer) return null;

    // Immediate Shorts lockup check
    if (
      unwrapped.reelItemRenderer ||
      unwrapped.shortsLockupViewModel ||
      unwrapped.shortsLockupViewModelV2 ||
      renderer.contentType === 'LOCKUP_CONTENT_TYPE_SHORTS'
    ) {
      return {
        isShorts: true,
        videoId: renderer.videoId || renderer.contentId || '',
        title:
          extractText(renderer.headline || renderer.title) ||
          (renderer.overlayMetadata &&
            extractText(renderer.overlayMetadata.primaryText)) ||
          'YouTube Short',
        channel: ''
      };
    }

    const lockupMeta =
      renderer.metadata && renderer.metadata.lockupMetadataViewModel;
    const lockupRows =
      lockupMeta &&
      lockupMeta.metadata &&
      lockupMeta.metadata.contentMetadataViewModel &&
      lockupMeta.metadata.contentMetadataViewModel.metadataRows;

    const videoId =
      renderer.videoId ||
      renderer.contentId ||
      (renderer.onSelectCommand &&
        renderer.onSelectCommand.watchEndpoint &&
        renderer.onSelectCommand.watchEndpoint.videoId) ||
      (renderer.onSelectCommand &&
        renderer.onSelectCommand.reelWatchEndpoint &&
        renderer.onSelectCommand.reelWatchEndpoint.videoId) ||
      (renderer.navigationEndpoint &&
        renderer.navigationEndpoint.watchEndpoint &&
        renderer.navigationEndpoint.watchEndpoint.videoId) ||
      (renderer.navigationEndpoint &&
        renderer.navigationEndpoint.reelWatchEndpoint &&
        renderer.navigationEndpoint.reelWatchEndpoint.videoId) ||
      '';

    const meta = (renderer.metadata && renderer.metadata.tileMetadataRenderer) || renderer;

    const title =
      extractText(meta.title) ||
      extractText(lockupMeta && lockupMeta.title) ||
      extractText(renderer.title) ||
      extractText(renderer.headline) ||
      '';

    const channel =
      extractText(meta.lines && meta.lines[0] && meta.lines[0].lineRenderer && meta.lines[0].lineRenderer.items && meta.lines[0].lineRenderer.items[0] && meta.lines[0].lineRenderer.items[0].lineItemRenderer && meta.lines[0].lineRenderer.items[0].lineItemRenderer.text) ||
      extractText(
        lockupRows &&
          lockupRows[0] &&
          lockupRows[0].metadataParts &&
          lockupRows[0].metadataParts[0] &&
          lockupRows[0].metadataParts[0].text
      ) ||
      extractText(renderer.shortBylineText) ||
      extractText(renderer.longBylineText) ||
      extractText(renderer.ownerText) ||
      extractText(renderer.byline) ||
      '';

    const a11yLabel =
      (renderer.accessibility &&
        renderer.accessibility.accessibilityData &&
        renderer.accessibility.accessibilityData.label) ||
      (renderer.headline &&
        renderer.headline.accessibility &&
        renderer.headline.accessibility.accessibilityData &&
        renderer.headline.accessibility.accessibilityData.label) ||
      (meta.title &&
        meta.title.accessibility &&
        meta.title.accessibility.accessibilityData &&
        meta.title.accessibility.accessibilityData.label) ||
      '';

    // Detect Shorts on TV & Mobile (tileStyle, reelWatchEndpoint, #shorts in title/a11y)
    const isShorts = Boolean(
      renderer.style === 'TILE_STYLE_YTLR_SHORTS' ||
        renderer.tileStyle === 'TILE_STYLE_YTLR_SHORTS' ||
        (renderer.onSelectCommand && renderer.onSelectCommand.reelWatchEndpoint) ||
        (renderer.navigationEndpoint && renderer.navigationEndpoint.reelWatchEndpoint) ||
        (renderer.rendererContext &&
          renderer.rendererContext.commandContext &&
          renderer.rendererContext.commandContext.onTap &&
          renderer.rendererContext.commandContext.onTap.innertubeCommand &&
          renderer.rendererContext.commandContext.onTap.innertubeCommand.reelWatchEndpoint) ||
        /\b#shorts\b/i.test(title) ||
        /\bshorts\b/i.test(a11yLabel)
    );

    if (!title && !a11yLabel && !videoId && !isShorts) {
      return null;
    }

    return {
      videoId,
      title: title || a11yLabel,
      channel,
      a11yLabel,
      isShorts
    };
  }

  // Try to parse channel name from accessibility label if lineRenderer didn't have it explicitly
  // e.g. "Minecraft Build Tutorial by Wattles 120,000 views 15 minutes"
  function inferChannelFromA11y(info) {
    if (info.channel && info.channel.trim().length > 0) return info.channel.trim();
    if (!info.a11yLabel) return '';
    const byMatch = info.a11yLabel.match(/\bby\s+([^•,]+?)\s+(?:\d|views|streamed|ago|minutes|hours|seconds)/i);
    if (byMatch && byMatch[1]) {
      return byMatch[1].trim();
    }
    return '';
  }

  function shouldBlockVideo(info) {
    const cfg = currentConfig || loadConfig();

    if (info.videoId && blockedVideoIds.has(info.videoId)) {
      return { blocked: true, type: 'TRANSCRIPT_PHRASE', rule: 'Previously flagged transcript' };
    }

    // 1. Check Shorts
    if (cfg.hideShorts && info.isShorts) {
      return { blocked: true, type: 'SHORTS', rule: 'YouTube Shorts Hidden' };
    }

    const resolvedChannel = inferChannelFromA11y(info);
    const channelLower = resolvedChannel.toLowerCase();
    const combinedText = `${info.title || ''} ${info.a11yLabel || ''}`.toLowerCase();

    // 2. Check Channel Blacklist
    if (Array.isArray(cfg.blockedChannels) && cfg.blockedChannels.length > 0) {
      for (const blockedChan of cfg.blockedChannels) {
        if (!blockedChan) continue;
        const target = blockedChan.toLowerCase().trim();
        if (!target) continue;
        if (
          (channelLower && (channelLower === target || channelLower.includes(target))) ||
          combinedText.includes(`by ${target} `)
        ) {
          return { blocked: true, type: 'CHANNEL', rule: blockedChan };
        }
      }
    }

    // 3. Check Title Keywords
    if (Array.isArray(cfg.titleKeywords) && cfg.titleKeywords.length > 0) {
      for (const kw of cfg.titleKeywords) {
        if (!kw) continue;
        const target = kw.toLowerCase().trim();
        if (!target) continue;
        if (combinedText.includes(target)) {
          return { blocked: true, type: 'TITLE_KEYWORD', rule: kw };
        }
      }
    }

    // Queue seen channel asynchronously (deduplicated) so we NEVER block the main thread with synchronous JNI calls during JSON parsing!
    if (resolvedChannel) {
      queueSeenChannelReport(resolvedChannel, info.title || '');
    }

    return { blocked: false };
  }

  // Deduplicated async JNI reporting queue so JSON parsing never blocks on cross-thread IPC
  const seenChannelCache = new Set();
  const pendingChannelReports = [];
  const pendingBlockedReports = [];
  let reportFlushTimer = null;

  function scheduleJniReportFlush() {
    if (reportFlushTimer) return;
    reportFlushTimer = setTimeout(() => {
      reportFlushTimer = null;
      try {
        if (window.YouTubeMixBridge) {
          while (pendingChannelReports.length > 0) {
            const item = pendingChannelReports.shift();
            if (window.YouTubeMixBridge.reportSeenChannel) {
              window.YouTubeMixBridge.reportSeenChannel(item.channel, item.title);
            }
          }
          while (pendingBlockedReports.length > 0) {
            const item = pendingBlockedReports.shift();
            if (window.YouTubeMixBridge.reportBlockedItem) {
              window.YouTubeMixBridge.reportBlockedItem(item.type, item.title, item.channel, item.rule);
            }
          }
        }
      } catch (_) {}
    }, 2200);
  }

  function queueSeenChannelReport(channel, title) {
    const key = channel.toLowerCase().trim();
    if (!key || seenChannelCache.has(key)) return;
    seenChannelCache.add(key);
    pendingChannelReports.push({ channel, title });
    scheduleJniReportFlush();
  }

  function queueBlockedItemReport(type, title, channel, rule) {
    pendingBlockedReports.push({ type, title, channel, rule });
    scheduleJniReportFlush();
  }

  // Extract header title from any YouTube TV or Mobile shelf / row renderer
  function extractShelfTitle(shelfNode) {
    if (!shelfNode || typeof shelfNode !== 'object') return '';
    const shelf =
      shelfNode.shelfRenderer ||
      shelfNode.richShelfRenderer ||
      shelfNode.reelShelfRenderer ||
      shelfNode.gridRenderer ||
      shelfNode.gridShelfViewModel ||
      (shelfNode.richSectionRenderer &&
        shelfNode.richSectionRenderer.content &&
        (shelfNode.richSectionRenderer.content.richShelfRenderer ||
          shelfNode.richSectionRenderer.content.reelShelfRenderer ||
          shelfNode.richSectionRenderer.content.gridShelfViewModel)) ||
      shelfNode;

    return (
      extractText(shelf.title) ||
      extractText(
        shelf.headerRenderer &&
          shelf.headerRenderer.shelfHeaderRenderer &&
          shelf.headerRenderer.shelfHeaderRenderer.title
      ) ||
      extractText(
        shelf.headerRenderer &&
          shelf.headerRenderer.shelfHeaderRenderer &&
          shelf.headerRenderer.shelfHeaderRenderer.avatarLockup &&
          shelf.headerRenderer.shelfHeaderRenderer.avatarLockup.avatarLockupRenderer &&
          shelf.headerRenderer.shelfHeaderRenderer.avatarLockup.avatarLockupRenderer.title
      ) ||
      extractText(
        shelf.header &&
          shelf.header.sectionHeaderViewModel &&
          shelf.header.sectionHeaderViewModel.headline
      ) ||
      extractText(shelf.header && shelf.header.gridHeaderRenderer && shelf.header.gridHeaderRenderer.title) ||
      ''
    ).trim();
  }

  // Check if a shelf (row) or Shorts bottom-nav pivot item should be removed
  function shouldRemoveShelf(elem, afterSanitizingChildren = false) {
    if (!elem || typeof elem !== 'object') return false;
    const cfg = currentConfig || loadConfig();

    // Remove the Shorts bottom tab on m.youtube.com when hideShorts is enabled
    if (cfg.hideShorts && elem.pivotBarItemRenderer) {
      const p = elem.pivotBarItemRenderer;
      const pTitle = extractText(p.title).toLowerCase().trim();
      const pId = (p.pivotIdentifier || '').toLowerCase();
      const browseId =
        (p.navigationEndpoint &&
          p.navigationEndpoint.browseEndpoint &&
          p.navigationEndpoint.browseEndpoint.browseId) ||
        '';
      if (pId === 'feshorts' || browseId.toLowerCase() === 'feshorts' || pTitle === 'shorts') {
        return true;
      }
    }

    const isShelfObject = Boolean(
      elem.shelfRenderer ||
        elem.richShelfRenderer ||
        elem.reelShelfRenderer ||
        elem.richSectionRenderer ||
        elem.gridShelfViewModel ||
        elem.itemSectionRenderer ||
        elem.gridRenderer
    );
    if (!isShelfObject) return false;

    const headerTitle = extractShelfTitle(elem);
    const headerLower = headerTitle.toLowerCase();

    // 1. Shorts shelf
    if (
      cfg.hideShorts &&
      (elem.reelShelfRenderer ||
        (elem.richSectionRenderer &&
          elem.richSectionRenderer.content &&
          elem.richSectionRenderer.content.reelShelfRenderer) ||
        /^shorts$/i.test(headerTitle))
    ) {
      return true;
    }

    // 2. Does the shelf heading itself match a blocked keyword or blocked channel? (e.g., "Super Mario" topic/channel shelf)
    if (headerLower) {
      if (Array.isArray(cfg.blockedChannels)) {
        for (const ch of cfg.blockedChannels) {
          const target = (ch || '').toLowerCase().trim();
          if (target && headerLower.includes(target)) {
            return true;
          }
        }
      }
      if (Array.isArray(cfg.titleKeywords)) {
        for (const kw of cfg.titleKeywords) {
          const target = (kw || '').toLowerCase().trim();
          if (target && headerLower.includes(target)) {
            return true;
          }
        }
      }
    }

    // 3. After sanitizing children: if the shelf's horizontal list/grid/contents now has 0 items left, remove the whole shelf so no empty placeholders remain!
    if (afterSanitizingChildren) {
      const shelf =
        elem.shelfRenderer ||
        elem.richShelfRenderer ||
        elem.gridRenderer ||
        elem.gridShelfViewModel ||
        (elem.richSectionRenderer &&
          elem.richSectionRenderer.content &&
          (elem.richSectionRenderer.content.richShelfRenderer ||
            elem.richSectionRenderer.content.gridShelfViewModel ||
            elem.richSectionRenderer.content.reelShelfRenderer)) ||
        elem;
      const horizontalItems =
        (shelf.content &&
          shelf.content.horizontalListRenderer &&
          shelf.content.horizontalListRenderer.items) ||
        (shelf.content &&
          shelf.content.gridRenderer &&
          shelf.content.gridRenderer.items) ||
        (shelf.content &&
          shelf.content.expandedShelfContentsRenderer &&
          shelf.content.expandedShelfContentsRenderer.items) ||
        shelf.contents ||
        shelf.items ||
        elem.contents;

      if (Array.isArray(horizontalItems) && horizontalItems.length === 0) {
        return true;
      }
    }

    return false;
  }

  // Recursively walk and sanitize any InnerTube JSON payload
  function sanitizeInnerTubeTree(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 35) return node;

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        const elem = node[i];
        if (!elem || typeof elem !== 'object') continue;

        // Check if entire shelf should be stripped immediately (Shorts shelf or shelf heading matches blocked keyword/channel)
        if (shouldRemoveShelf(elem, false)) {
          node.splice(i, 1);
          continue;
        }

        const videoInfo = inspectVideoNode(elem);
        if (videoInfo) {
          const decision = shouldBlockVideo(videoInfo);
          if (decision.blocked) {
            queueBlockedItemReport(
              decision.type,
              videoInfo.title || 'Untitled',
              inferChannelFromA11y(videoInfo),
              decision.rule
            );
            node.splice(i, 1);
            continue;
          }
        }

        // Recursively sanitize child arrays first
        sanitizeInnerTubeTree(elem, depth + 1);

        // If this was a shelf and all of its videos were filtered out, remove the empty shelf itself!
        if (shouldRemoveShelf(elem, true)) {
          node.splice(i, 1);
          continue;
        }

        // Sync visibleItemCount / totalItemCount if this is a horizontalListRenderer so YouTube TV doesn't render blank black placeholder slots!
        const horiz =
          elem.horizontalListRenderer ||
          (elem.content && elem.content.horizontalListRenderer) ||
          (elem.shelfRenderer && elem.shelfRenderer.content && elem.shelfRenderer.content.horizontalListRenderer);
        if (horiz && Array.isArray(horiz.items)) {
          if (typeof horiz.visibleItemCount === 'number' && horiz.visibleItemCount > horiz.items.length) {
            horiz.visibleItemCount = horiz.items.length;
          }
        }
      }
      return node;
    }

    for (const key of Object.keys(node)) {
      // Strip inline thumbnail preview autoplay triggers so resting the cursor on a video card never auto-plays it!
      if (
        key === 'inlinePlaybackEndpoint' ||
        key === 'inlinePlaybackRenderer' ||
        key === 'movingThumbnailDetails' ||
        key === 'richThumbnail'
      ) {
        delete node[key];
        continue;
      }
      // If onFocusCommand triggers inline playback, delete it without calling expensive JSON.stringify
      if (key === 'onFocusCommand' && node[key] && node[key].inlinePlaybackEndpoint) {
        delete node[key];
        continue;
      }

      const val = node[key];
      if (val && typeof val === 'object') {
        sanitizeInnerTubeTree(val, depth + 1);
      }
    }

    // Also clamp horizontalListRenderer counts on direct objects
    if (node.horizontalListRenderer && Array.isArray(node.horizontalListRenderer.items)) {
      const h = node.horizontalListRenderer;
      if (typeof h.visibleItemCount === 'number' && h.visibleItemCount > h.items.length) {
        h.visibleItemCount = h.items.length;
      }
    }

    return node;
  }

  // Stop current video playback and navigate back ONLY if the user actually opened the fullscreen player (#/watch)
  function abortForbiddenVideoPlayback(videoId, videoTitle, channelName, matchedPhrase) {
    if (videoId) {
      blockedVideoIds.add(videoId);
    }

    // Always silence/stop the <video> element (whether it's an inline hover preview or fullscreen player)
    try {
      const videos = document.querySelectorAll('video');
      videos.forEach((v) => {
        v.pause();
        v.muted = true;
        v.removeAttribute('src');
        v.load();
      });
    } catch (_) {}

    // Also hide the offending thumbnail tile on the browse/search grid so they don't even click it!
    try {
      const tiles = document.querySelectorAll(
        'ytlr-tile-renderer, ytm-rich-item-renderer, ytm-video-with-context-renderer, ytm-compact-video-renderer, ytm-lockup-view-model, ytk-compact-video-renderer, ytk-video-renderer'
      );
      tiles.forEach((tile) => {
        const text = ((tile.textContent || '') + ' ' + (tile.getAttribute('aria-label') || '')).toLowerCase();
        if (videoTitle && text.includes(videoTitle.toLowerCase().slice(0, 25))) {
          tile.style.display = 'none';
        }
      });
    } catch (_) {}

    if (!isWatchScreen()) {
      queueBlockedItemReport('TRANSCRIPT_PHRASE', videoTitle || 'Preview Video', channelName || '', matchedPhrase);
      return;
    }

    // User actually clicked into the video player (#/watch or /watch) — show toast and exit back to browse screen
    if (window.YouTubeMixBridge && window.YouTubeMixBridge.notifyTranscriptBlocked) {
      try {
        window.YouTubeMixBridge.notifyTranscriptBlocked(
          videoTitle || 'Video',
          channelName || '',
          matchedPhrase
        );
      } catch (_) {}
    }

    setTimeout(() => {
      try {
        if (isYouTubeTvPage() && (window.location.hash || '').includes('/watch')) {
          const escEvent = new KeyboardEvent('keydown', {
            key: 'Escape',
            code: 'Escape',
            keyCode: 27,
            which: 27,
            bubbles: true,
            cancelable: true
          });
          document.dispatchEvent(escEvent);
        } else if (isMobileYouTubePage() && isWatchScreen()) {
          if (window.history.length > 1) {
            window.history.back();
          } else {
            window.location.href = isYouTubeKidsPage()
              ? 'https://www.youtubekids.com/'
              : 'https://m.youtube.com/';
          }
        }
      } catch (_) {}
    }, 100);
  }

  // Decode XML entities in YouTube timedtext transcripts
  function decodeEntities(str) {
    return str
      .replace(/&amp;/g, '&')
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\s+/g, ' ');
  }

  const originalFetch = window.fetch.bind(window);
  let pendingCaptionTimer = null;

  // Layer 1: Spoken Transcript / Caption Scanner
  function inspectPlayerPayloadAndTranscript(playerJson) {
    if (!playerJson || typeof playerJson !== 'object') return;
    const cfg = currentConfig || loadConfig();

    const details = playerJson.videoDetails || {};
    const videoId = details.videoId || '';
    const title = details.title || '';
    const author = details.author || '';
    const shortDescription = details.shortDescription || '';

    if (author) {
      queueSeenChannelReport(author, title);
    }

    // Check title, author, and description against rules immediately (0ms)
    const metaCheck = shouldBlockVideo({
      videoId,
      title: `${title} ${shortDescription}`,
      channel: author,
      a11yLabel: '',
      isShorts: Boolean(details.isShort || details.isShortsEligible)
    });

    if (metaCheck.blocked) {
      abortForbiddenVideoPlayback(videoId, title, author, metaCheck.rule);
      return;
    }

    // Extract caption track URL from player response
    const tracklist =
      playerJson.captions &&
      playerJson.captions.playerCaptionsTracklistRenderer &&
      playerJson.captions.playerCaptionsTracklistRenderer.captionTracks;

    if (!Array.isArray(tracklist) || tracklist.length === 0) return;

    // Prefer English track or fallback to first available track
    const preferredTrack =
      tracklist.find((t) => t.languageCode && t.languageCode.startsWith('en')) ||
      tracklist[0];

    if (!preferredTrack || !preferredTrack.baseUrl) return;
    const captionUrl = preferredTrack.baseUrl;

    // Defer the network fetch & XML regex scan by 1.8s so the video startup buffer and player UI animations run at 100% full speed!
    if (pendingCaptionTimer) {
      clearTimeout(pendingCaptionTimer);
    }
    pendingCaptionTimer = setTimeout(async () => {
      pendingCaptionTimer = null;
      if (!isWatchScreen()) return;
      try {
        const resp = await originalFetch(captionUrl);
        const rawCaptionText = await resp.text();
        if (!rawCaptionText || !isWatchScreen()) return;

        // Strip XML tags if XML format, or extract text segments
        const plainTranscript = decodeEntities(
          rawCaptionText.replace(/<[^>]+>/g, ' ')
        ).toLowerCase();

        // 1. Check YouTube's "[ __ ]" auto-censored profanity tags
        if (cfg.blockCensoredCaptions && /\[\s*__\s*\]/.test(plainTranscript)) {
          abortForbiddenVideoPlayback(videoId, title, author, '[ __ ] (Strong Language)');
          return;
        }

        // 2. Check Parent's Custom Spoken Transcript Phrases (e.g., "what the heck", "what the hell")
        if (Array.isArray(cfg.transcriptPhrases)) {
          for (const phrase of cfg.transcriptPhrases) {
            if (!phrase) continue;
            const cleanPhrase = phrase.toLowerCase().trim();
            if (!cleanPhrase) continue;
            if (plainTranscript.includes(cleanPhrase)) {
              abortForbiddenVideoPlayback(videoId, title, author, phrase);
              return;
            }
          }
        }
      } catch (err) {
        console.warn('[YouTubeMix] Caption scan error:', err);
      }
    }, 1800);
  }

  // Filter streamingData.adaptiveFormats for smooth hardware playback
  // TV: <=1080p <=30fps H.264 (avc1); Tablet: <=1080p SDR (no AV1)
  function optimizePlayerStreamingFormats(playerJson) {
    try {
      if (!playerJson || !playerJson.streamingData) return;
      const adaptive = playerJson.streamingData.adaptiveFormats;
      if (!Array.isArray(adaptive) || adaptive.length === 0) return;

      const tvMode = isYouTubeTvPage();
      const filtered = adaptive.filter((fmt) => {
        if (!fmt || typeof fmt.mimeType !== 'string') return true;
        const mime = fmt.mimeType.toLowerCase();
        // Keep all audio tracks untouched
        if (mime.startsWith('audio/')) return true;

        if (mime.includes('av01') || mime.includes('vp09.02') || mime.includes('vp9.2')) {
          return false;
        }
        if (tvMode && (mime.includes('vp9') || mime.includes('vp09'))) {
          return false;
        }
        if (tvMode && typeof fmt.fps === 'number' && fmt.fps > 30) {
          return false;
        }
        // Cap video resolution at 1080p (1920x1080)
        if (typeof fmt.height === 'number' && fmt.height > 1080) {
          return false;
        }
        if (typeof fmt.width === 'number' && fmt.width > 1920) {
          return false;
        }
        return true;
      });

      // Only apply if at least one video stream remains after filtering
      const hasVideoLeft = filtered.some(
        (f) => f && typeof f.mimeType === 'string' && f.mimeType.toLowerCase().startsWith('video/')
      );
      if (hasVideoLeft) {
        playerJson.streamingData.adaptiveFormats = filtered;
      }
    } catch (e) {
      console.warn('[YouTubeMix] Format optimization error:', e);
    }
  }

  let lastPlayerPayload = null;
  let lastInspectedVideoId = null;

  // Block inline thumbnail video previews from playing when not on the watch screen
  const origVideoPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (!isWatchScreen()) {
      try {
        this.pause();
      } catch (_) {}
      return Promise.resolve();
    }
    return origVideoPlay.apply(this, args);
  };

  function handleRouteChange() {
    const cfg = currentConfig || loadConfig();
    if (cfg.hideShorts && isMobileYouTubePage() && window.location.pathname.startsWith('/shorts')) {
      try {
        if (window.history.length > 1) {
          window.history.back();
        } else {
          window.location.href = 'https://m.youtube.com/';
        }
      } catch (_) {}
      return;
    }

    if (isWatchScreen() && lastPlayerPayload) {
      const vid = lastPlayerPayload.videoDetails && lastPlayerPayload.videoDetails.videoId;
      if (vid && vid !== lastInspectedVideoId) {
        lastInspectedVideoId = vid;
        inspectPlayerPayloadAndTranscript(lastPlayerPayload);
      }
      // Resume video playback if it was held back just before route updated to /watch
      try {
        const videos = document.querySelectorAll('video');
        videos.forEach((v) => {
          if (v.paused && v.src) {
            origVideoPlay.call(v).catch(() => {});
          }
        });
      } catch (_) {}
    } else if (!isWatchScreen()) {
      setTimeout(sweepLiveDomShelvesAndTiles, 300);
    }
  }

  window.addEventListener('hashchange', handleRouteChange);
  window.addEventListener('popstate', handleRouteChange);
  window.addEventListener('yt-navigate-finish', handleRouteChange);

  // Hook History API so m.youtube.com SPA navigations (/watch, /shorts, /results) trigger handleRouteChange immediately
  try {
    const origPushState = history.pushState;
    history.pushState = function (...args) {
      const res = origPushState.apply(this, args);
      handleRouteChange();
      return res;
    };
    const origReplaceState = history.replaceState;
    history.replaceState = function (...args) {
      const res = origReplaceState.apply(this, args);
      handleRouteChange();
      return res;
    };
  } catch (_) {}

  // Intercept window.ytInitialData & window.ytInitialPlayerResponse on m.youtube.com SSR pages
  function hookGlobalInitialPayload(propName) {
    try {
      let currentVal = window[propName];
      if (currentVal && typeof currentVal === 'object') {
        processInnerTubeObject(currentVal);
      }
      Object.defineProperty(window, propName, {
        configurable: true,
        enumerable: true,
        get() {
          return currentVal;
        },
        set(val) {
          if (val && typeof val === 'object') {
            processInnerTubeObject(val);
          }
          currentVal = val;
        }
      });
    } catch (_) {}
  }

  // Zero-copy, deduplicated InnerTube payload processor (never runs twice on the same payload, zero JSON.stringify overhead!)
  const processedPayloads = new WeakSet();

  function processInnerTubeObject(parsed) {
    if (!parsed || typeof parsed !== 'object' || !parsed.responseContext) return parsed;
    if (processedPayloads.has(parsed)) return parsed;
    processedPayloads.add(parsed);

    try {
      // 1. If it's a /youtubei/v1/player response
      if (parsed.videoDetails || parsed.streamingData || parsed.captions) {
        optimizePlayerStreamingFormats(parsed);
        lastPlayerPayload = parsed;
        if (isWatchScreen()) {
          const vid = parsed.videoDetails && parsed.videoDetails.videoId;
          lastInspectedVideoId = vid || null;
          inspectPlayerPayloadAndTranscript(parsed);
        }
      }
      // 2. If it's a browse, search, or next response
      if (
        parsed.contents ||
        parsed.onResponseReceivedActions ||
        parsed.onResponseReceivedEndpoints ||
        parsed.continuationContents
      ) {
        sanitizeInnerTubeTree(parsed);
      }
    } catch (e) {
      console.warn('[YouTubeMix] Sanitizer error:', e);
    }
    return parsed;
  }

  // Hook JSON.parse for XHR / text-based responses
  const originalJsonParse = JSON.parse;
  JSON.parse = function (text, reviver) {
    const parsed = originalJsonParse.call(this, text, reviver);
    if (!reviver && parsed && typeof parsed === 'object' && parsed.responseContext) {
      processInnerTubeObject(parsed);
    }
    return parsed;
  };

  // Hook Response.prototype.json for Fetch API responses (zero response.clone() and zero JSON.stringify()!)
  if (window.Response && window.Response.prototype && typeof window.Response.prototype.json === 'function') {
    const origResponseJson = window.Response.prototype.json;
    window.Response.prototype.json = async function (...args) {
      const data = await origResponseJson.apply(this, args);
      if (data && typeof data === 'object' && data.responseContext) {
        processInnerTubeObject(data);
      }
      return data;
    };
  }

  if (isMobileYouTubePage()) {
    hookGlobalInitialPayload('ytInitialData');
    hookGlobalInitialPayload('ytInitialPlayerResponse');
  }

  // Also sanitize initial page data or live-rendered DOM shelves/tiles when rules change dynamically
  // Never run during fullscreen video playback (/watch) so the main thread stays 100% idle for smooth video!
  function sweepLiveDomShelvesAndTiles() {
    if (isWatchScreen()) return;
    try {
      const cfg = currentConfig || loadConfig();
      const keywords = (cfg.titleKeywords || []).map((k) => (k || '').toLowerCase().trim()).filter(Boolean);
      const channels = (cfg.blockedChannels || []).map((c) => (c || '').toLowerCase().trim()).filter(Boolean);

      function matchesBlockedText(textLower) {
        for (const kw of keywords) {
          if (textLower.includes(kw)) return true;
        }
        for (const ch of channels) {
          if (textLower.includes(ch)) return true;
        }
        return false;
      }

      if (isMobileYouTubePage()) {
        // Hide Shorts shelves and Shorts bottom tab on m.youtube.com
        if (cfg.hideShorts) {
          document
            .querySelectorAll('ytm-reel-shelf-renderer, ytm-shorts-lockup-view-model')
            .forEach((el) => {
              el.style.display = 'none';
            });
          document.querySelectorAll('ytm-pivot-bar-item-renderer').forEach((tab) => {
            if ((tab.textContent || '').trim().toLowerCase() === 'shorts') {
              tab.style.display = 'none';
            }
          });
          document.querySelectorAll('ytm-rich-section-renderer, ytm-grid-shelf-view-model').forEach((sec) => {
            if (
              sec.querySelector('ytm-shorts-lockup-view-model, ytm-reel-shelf-renderer') ||
              (sec.textContent || '').trim().toLowerCase().startsWith('shorts')
            ) {
              sec.style.display = 'none';
            }
          });
        }

        // Sweep rendered mobile/tablet & YouTube Kids video cards
        const mobileCards = document.querySelectorAll(
          'ytm-rich-item-renderer, ytm-video-with-context-renderer, ytm-compact-video-renderer, ytm-lockup-view-model, ytk-compact-video-renderer, ytk-video-renderer, ytk-compact-playlist-renderer'
        );
        mobileCards.forEach((card) => {
          if (card.style.display === 'none') return;
          const cardText = ((card.textContent || '') + ' ' + (card.getAttribute('aria-label') || '')).toLowerCase();
          if (matchesBlockedText(cardText)) {
            const container = card.closest('ytm-rich-item-renderer') || card;
            container.style.display = 'none';
          }
        });
        return;
      }

      // TV Mode: Check rendered shelves (ytlr-shelf-renderer, ytlr-rich-shelf-renderer)
      const shelves = document.querySelectorAll('ytlr-shelf-renderer, ytlr-rich-shelf-renderer');
      shelves.forEach((shelfEl) => {
        const headerEl = shelfEl.querySelector('ytlr-shelf-header-renderer, .ytlr-shelf-header-renderer');
        const headerText = (headerEl ? headerEl.textContent || '' : '').toLowerCase().trim();

        let hideWholeShelf = false;
        if (cfg.hideShorts && headerText === 'shorts') {
          hideWholeShelf = true;
        }
        if (!hideWholeShelf && headerText && matchesBlockedText(headerText)) {
          hideWholeShelf = true;
        }

        // Also check if all visible tiles inside the shelf are hidden or empty placeholders
        const tiles = shelfEl.querySelectorAll('ytlr-tile-renderer');
        let visibleTiles = 0;
        tiles.forEach((tile) => {
          const tileText = ((tile.textContent || '') + ' ' + (tile.getAttribute('aria-label') || '')).toLowerCase();
          if (matchesBlockedText(tileText)) {
            tile.style.display = 'none';
          } else if (tile.style.display !== 'none' && tileText.trim().length > 0) {
            visibleTiles++;
          }
        });

        if (hideWholeShelf || (tiles.length > 0 && visibleTiles === 0)) {
          shelfEl.style.display = 'none';
        }
      });
    } catch (_) {}
  }

  setInterval(sweepLiveDomShelvesAndTiles, 2500);

  // Touch-to-DPAD Swipe Scroller for Android Tablets (e.g., Galaxy Tab S6 Lite)
  // Translates vertical & horizontal finger drags/flicks on youtube.com/tv into native DPAD arrow steps,
  // while leaving normal taps and non-TV login pages (accounts.google.com) 100% untouched.
  (function setupTabletTouchScroll() {
    let tracking = false;
    let hasDragged = false;
    let axis = null; // 'x' | 'y'
    let startX = 0;
    let startY = 0;
    let lastStepX = 0;
    let lastStepY = 0;
    let prevMoveX = 0;
    let prevMoveY = 0;
    let prevMoveTime = 0;
    let velocityX = 0;
    let velocityY = 0;
    let lastDragEndTime = 0;
    let momentumTimers = [];

    function cancelMomentum() {
      while (momentumTimers.length > 0) {
        clearTimeout(momentumTimers.pop());
      }
    }

    function sendDpad(direction) {
      try {
        if (window.YouTubeMixBridge && window.YouTubeMixBridge.sendDpadKey) {
          window.YouTubeMixBridge.sendDpadKey(direction);
          return;
        }
      } catch (_) {}

      // Fallback synthetic KeyboardEvent if native bridge method is absent
      const map = {
        UP: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
        DOWN: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
        LEFT: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
        RIGHT: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 }
      };
      const info = map[direction];
      if (!info) return;
      const target = document.activeElement || document.body || document;
      ['keydown', 'keyup'].forEach((type) => {
        const ev = new KeyboardEvent(type, {
          key: info.key,
          code: info.code,
          keyCode: info.keyCode,
          which: info.keyCode,
          bubbles: true,
          cancelable: true
        });
        target.dispatchEvent(ev);
      });
    }

    function focusTileAt(x, y) {
      try {
        const el = document.elementFromPoint(x, y);
        if (!el) return false;
        const target = el.closest(
          'ytlr-tile-renderer, ytlr-pivot-button-renderer, ytlr-guide-entry-renderer, ytlr-chip-cloud-chip-renderer, ytlr-button-renderer'
        );
        if (!target) return false;
        const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window };
        target.dispatchEvent(new MouseEvent('mouseover', opts));
        target.dispatchEvent(new MouseEvent('mousemove', opts));
        return true;
      } catch (_) {
        return false;
      }
    }

    window.addEventListener(
      'touchstart',
      (e) => {
        if (!isYouTubeTvPage()) return;
        cancelMomentum();
        if (!e.touches || e.touches.length !== 1) {
          tracking = false;
          return;
        }
        const t = e.touches[0];
        tracking = true;
        hasDragged = false;
        axis = null;
        startX = t.clientX;
        startY = t.clientY;
        lastStepX = startX;
        lastStepY = startY;
        prevMoveX = startX;
        prevMoveY = startY;
        prevMoveTime = Date.now();
        velocityX = 0;
        velocityY = 0;
      },
      { capture: true, passive: true }
    );

    window.addEventListener(
      'touchmove',
      (e) => {
        if (!tracking || !isYouTubeTvPage()) return;
        if (!e.touches || e.touches.length !== 1) {
          tracking = false;
          return;
        }
        const t = e.touches[0];
        const curX = t.clientX;
        const curY = t.clientY;
        const now = Date.now();
        const dt = now - prevMoveTime;
        if (dt > 0) {
          velocityX = (curX - prevMoveX) / dt;
          velocityY = (curY - prevMoveY) / dt;
        }
        prevMoveX = curX;
        prevMoveY = curY;
        prevMoveTime = now;

        const totalDx = curX - startX;
        const totalDy = curY - startY;
        const touchSlop = 18;

        if (!hasDragged) {
          if (Math.abs(totalDx) < touchSlop && Math.abs(totalDy) < touchSlop) {
            return;
          }
          hasDragged = true;
          axis = Math.abs(totalDx) > Math.abs(totalDy) ? 'x' : 'y';

          // Prevent accidental click/scroll once drag is locked
          if (e.cancelable) e.preventDefault();
          e.stopPropagation();

          if (axis === 'x') {
            // Focus the touched shelf/tile before stepping horizontally so swiping row 2 scrolls row 2
            const focused = focusTileAt(startX, startY);
            const firstDir = totalDx < 0 ? 'RIGHT' : 'LEFT';
            lastStepX = curX;
            if (focused) {
              const timerId = setTimeout(() => sendDpad(firstDir), 28);
              momentumTimers.push(timerId);
            } else {
              sendDpad(firstDir);
            }
          } else {
            const firstDir = totalDy < 0 ? 'DOWN' : 'UP';
            lastStepY = curY;
            sendDpad(firstDir);
          }
          return;
        }

        if (e.cancelable) e.preventDefault();
        e.stopPropagation();

        if (axis === 'x') {
          const stepX = Math.max(70, Math.min(130, Math.round(window.innerWidth * 0.1)));
          const deltaX = curX - lastStepX;
          if (Math.abs(deltaX) >= stepX) {
            sendDpad(deltaX < 0 ? 'RIGHT' : 'LEFT');
            lastStepX = curX;
          }
        } else if (axis === 'y') {
          const stepY = Math.max(65, Math.min(120, Math.round(window.innerHeight * 0.13)));
          const deltaY = curY - lastStepY;
          if (Math.abs(deltaY) >= stepY) {
            sendDpad(deltaY < 0 ? 'DOWN' : 'UP');
            lastStepY = curY;
          }
        }
      },
      { capture: true, passive: false }
    );

    window.addEventListener(
      'touchend',
      (e) => {
        if (!tracking) return;
        tracking = false;

        if (hasDragged) {
          lastDragEndTime = Date.now();
          if (e.cancelable) e.preventDefault();
          e.stopPropagation();

          // Smooth flick momentum (1–2 extra steps on fast swipes)
          if (axis === 'x' && Math.abs(velocityX) > 0.7) {
            const dir = velocityX < 0 ? 'RIGHT' : 'LEFT';
            const extraSteps = Math.abs(velocityX) > 1.4 ? 2 : 1;
            for (let i = 1; i <= extraSteps; i++) {
              momentumTimers.push(setTimeout(() => sendDpad(dir), i * 110));
            }
          } else if (axis === 'y' && Math.abs(velocityY) > 0.7) {
            const dir = velocityY < 0 ? 'DOWN' : 'UP';
            const extraSteps = Math.abs(velocityY) > 1.4 ? 2 : 1;
            for (let i = 1; i <= extraSteps; i++) {
              momentumTimers.push(setTimeout(() => sendDpad(dir), i * 120));
            }
          }
        }
        hasDragged = false;
        axis = null;
      },
      { capture: true, passive: false }
    );

    window.addEventListener(
      'touchcancel',
      () => {
        tracking = false;
        hasDragged = false;
        axis = null;
        cancelMomentum();
      },
      { capture: true, passive: true }
    );

    // Block any residual synthetic click right after a swipe ends so swiping never accidentally opens a video
    window.addEventListener(
      'click',
      (e) => {
        if (Date.now() - lastDragEndTime < 280) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { capture: true }
    );
  })();

  console.log('[YouTubeMix] Content Filter & Transcript Scanner active.');
})();
