// ==UserScript==
// @name         X & 810video 동영상 다운로더 (Safari)
// @namespace    https://github.com/valternt/X-downloader
// @version      1.3.1
// @description  x.com(트위터) 및 810video.com(PeerTube)의 고화질 동영상 및 GIF를 Safari에서 간편하고 안전하게 다운로드합니다. (100% 로컬 오픈소스)
// @author       valternt
// @match        https://x.com/*
// @match        https://twitter.com/*
// @match        https://810video.com/*
// @run-at       document-end
// @inject-into  content
// @grant        GM.xmlHttpRequest
// @grant        GM_xmlhttpRequest
// @connect      x.com
// @connect      twitter.com
// @connect      cdn.syndication.twimg.com
// @connect      video.twimg.com
// @connect      abs.twimg.com
// @connect      810video.com
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  // Prevent duplicate execution
  if (window.__X_DOWNLOADER_USERSCRIPT_INITIALIZED__) return;
  window.__X_DOWNLOADER_USERSCRIPT_INITIALIZED__ = true;

  const is810Video = window.location.hostname.includes('810video.com');
  const isTwitter = window.location.hostname.includes('x.com') || window.location.hostname.includes('twitter.com');

  const BEARER_TOKEN = 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
  const tweetMediaMap = new Map();

  // Cached live GraphQL info observed from X.com
  let liveTweetDetailUrl = null;
  let liveGraphQLFeatures = null;
  let liveGraphQLFieldToggles = null;
  let cachedQueryIds = null; // { TweetResultByRestId, TweetDetail }

  // Cross-manager GM_xmlhttpRequest wrapper (supports Safari Userscripts & Tampermonkey)
  const gmXhr = (typeof GM !== 'undefined' && typeof GM.xmlHttpRequest === 'function')
    ? GM.xmlHttpRequest.bind(GM)
    : (typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : null);

  function getCsrfToken() {
    const match = document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }

  function computeSyndicationToken(tweetId) {
    return ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  }

  // Observe all resource URLs (avoids Safari's 250-entry PerformanceResourceTiming buffer cap)
  function inspectResourceUrl(name) {
    if (!name || !name.includes('/i/api/graphql/')) return;
    try {
      if (name.includes('/TweetDetail')) {
        liveTweetDetailUrl = name;
      }
      const u = new URL(name, window.location.origin);
      const features = u.searchParams.get('features');
      if (features && (!liveGraphQLFeatures || features.length > liveGraphQLFeatures.length)) {
        liveGraphQLFeatures = features;
      }
      const fieldToggles = u.searchParams.get('fieldToggles');
      if (fieldToggles && !liveGraphQLFieldToggles) {
        liveGraphQLFieldToggles = fieldToggles;
      }
    } catch (e) {}
  }

  if (isTwitter) {
    try {
      const existing = performance.getEntriesByType('resource');
      for (let i = 0; i < existing.length; i++) {
        inspectResourceUrl(existing[i].name);
      }
    } catch (e) {}

    try {
      if (typeof PerformanceObserver !== 'undefined') {
        const perfObserver = new PerformanceObserver((list) => {
          const entries = list.getEntries();
          for (let i = 0; i < entries.length; i++) {
            inspectResourceUrl(entries[i].name);
          }
        });
        perfObserver.observe({ type: 'resource', buffered: true });
      }
    } catch (e) {}
  }

  // =========================================================================
  // 1. MEDIA PARSING & ON-DEMAND EXTRACTION (CSP-safe in content context)
  // =========================================================================

  function parseVariantInfo(variant) {
    let resolution = '';
    let label = '';
    const url = variant.url || variant.src || '';
    const contentType = variant.content_type || variant.type || 'video/mp4';

    const dimMatch = url.match(/\/(\d+)x(\d+)\//);
    if (dimMatch) {
      const w = parseInt(dimMatch[1], 10);
      const h = parseInt(dimMatch[2], 10);
      const minDim = Math.min(w, h);
      resolution = `${w}x${h}`;

      if (minDim >= 1080) {
        label = `1080p FHD (${resolution})`;
      } else if (minDim >= 720) {
        label = `720p HD (${resolution})`;
      } else if (minDim >= 480) {
        label = `480p SD (${resolution})`;
      } else if (minDim >= 360) {
        label = `360p (${resolution})`;
      } else {
        label = `${minDim}p (${resolution})`;
      }
    } else if (variant.bitrate) {
      const kbps = Math.round(variant.bitrate / 1000);
      if (kbps >= 2000) label = `고화질 (~${kbps} kbps)`;
      else if (kbps >= 800) label = `일반화질 (~${kbps} kbps)`;
      else label = `저용량 (~${kbps} kbps)`;
    } else {
      label = 'MP4 비디오';
    }

    // Estimate sort key when bitrate is absent (e.g. syndication video.variants)
    let sortScore = variant.bitrate || 0;
    if (!sortScore && dimMatch) {
      sortScore = parseInt(dimMatch[1], 10) * parseInt(dimMatch[2], 10);
    }

    return {
      bitrate: variant.bitrate || 0,
      sortScore: sortScore,
      url: url,
      contentType: contentType,
      resolution: resolution,
      label: label
    };
  }

  function parseDataForVideos(root) {
    if (!root || typeof root !== 'object') return [];
    const discovered = [];

    function processMediaList(mediaList, tweetId, authorInfo, fullText) {
      if (!Array.isArray(mediaList)) return;

      const mediaItems = [];
      for (const m of mediaList) {
        if (!m || (m.type !== 'video' && m.type !== 'animated_gif')) continue;
        const videoInfo = m.video_info;
        if (!videoInfo || !Array.isArray(videoInfo.variants)) continue;

        const mp4Variants = videoInfo.variants
          .filter(v => v && (v.content_type === 'video/mp4' || v.type === 'video/mp4') && (v.url || v.src))
          .map(parseVariantInfo)
          .sort((a, b) => b.sortScore - a.sortScore);

        const hlsVariant = videoInfo.variants.find(v => v && (v.content_type === 'application/x-mpegURL' || v.type === 'application/x-mpegURL'));

        if (mp4Variants.length > 0 || hlsVariant) {
          mediaItems.push({
            mediaId: m.id_str || m.id || String(Date.now()),
            type: m.type,
            poster: m.media_url_https || '',
            durationMs: videoInfo.duration_millis || 0,
            aspectRatio: videoInfo.aspect_ratio || [16, 9],
            variants: mp4Variants,
            hlsUrl: hlsVariant ? (hlsVariant.url || hlsVariant.src) : null
          });
        }
      }

      if (mediaItems.length > 0 && tweetId) {
        discovered.push({
          tweetId: String(tweetId),
          username: authorInfo.screen_name || authorInfo.username || '',
          name: authorInfo.name || '',
          text: (fullText || '').trim(),
          media: mediaItems,
          variants: mediaItems[0].variants,
          poster: mediaItems[0].poster,
          type: mediaItems[0].type,
          durationMs: mediaItems[0].durationMs,
          timestamp: Date.now()
        });
      }
    }

    function walk(node, currentTweetId = null, currentAuthor = {}, currentText = '') {
      if (!node || typeof node !== 'object') return;

      let tweetId = currentTweetId;
      let author = currentAuthor;
      let text = currentText;

      if (typeof node.rest_id === 'string' && /^\d+$/.test(node.rest_id)) {
        tweetId = node.rest_id;
      } else if (typeof node.id_str === 'string' && /^\d+$/.test(node.id_str)) {
        tweetId = node.id_str;
      }

      if (node.core?.user_results?.result?.legacy) {
        author = node.core.user_results.result.legacy;
      } else if (node.core?.user_results?.result?.core) {
        author = node.core.user_results.result.core;
      } else if (node.user) {
        author = node.user;
      }

      if (typeof node.legacy?.full_text === 'string') {
        text = node.legacy.full_text;
      } else if (typeof node.note_tweet?.note_tweet_results?.result?.text === 'string') {
        text = node.note_tweet.note_tweet_results.result.text;
      } else if (typeof node.full_text === 'string') {
        text = node.full_text;
      } else if (typeof node.text === 'string') {
        text = node.text;
      }

      if (node.extended_entities?.media) {
        processMediaList(node.extended_entities.media, tweetId, author, text);
      }
      if (node.legacy?.extended_entities?.media) {
        processMediaList(node.legacy.extended_entities.media, tweetId, author, text);
      }
      if (Array.isArray(node.mediaDetails)) {
        processMediaList(node.mediaDetails, tweetId, author, text);
      }
      if (Array.isArray(node.media)) {
        processMediaList(node.media, tweetId, author, text);
      }
      // Syndication API top-level `video.variants` format ({ type, src })
      if (node.video && Array.isArray(node.video.variants) && tweetId) {
        const mp4Variants = node.video.variants
          .filter(v => v && (v.type === 'video/mp4' || v.content_type === 'video/mp4') && (v.src || v.url))
          .map(parseVariantInfo)
          .sort((a, b) => b.sortScore - a.sortScore);
        if (mp4Variants.length > 0) {
          discovered.push({
            tweetId: String(tweetId),
            username: author.screen_name || author.username || '',
            name: author.name || '',
            text: (text || '').trim(),
            media: [{ type: 'video', poster: node.video.poster || '', variants: mp4Variants }],
            variants: mp4Variants,
            poster: node.video.poster || '',
            type: 'video',
            durationMs: node.video.durationMs || 0,
            timestamp: Date.now()
          });
        }
      }

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          walk(node[i], tweetId, author, text);
        }
      } else {
        for (const key of Object.keys(node)) {
          if (key === 'user_results' && node[key]?.result?.__typename === 'User') continue;
          walk(node[key], tweetId, author, text);
        }
      }
    }

    walk(root);
    return discovered;
  }

  function fetchTextCrossOrigin(url) {
    return new Promise((resolve) => {
      if (gmXhr) {
        try {
          gmXhr({
            method: 'GET',
            url: url,
            onload: (res) => {
              if (res.status >= 200 && res.status < 300 && res.responseText) {
                resolve(res.responseText);
              } else {
                resolve(null);
              }
            },
            onerror: () => resolve(null),
            ontimeout: () => resolve(null)
          });
          return;
        } catch (e) {}
      }

      fetch(url, { mode: 'cors' })
        .then(r => (r.ok ? r.text() : null))
        .then(resolve)
        .catch(() => resolve(null));
    });
  }

  // Extract live GraphQL queryIds from X.com's own loaded main.*.js bundle
  async function discoverGraphQLQueryIds() {
    if (cachedQueryIds) return cachedQueryIds;

    const scripts = Array.from(document.querySelectorAll('script[src*="client-web/main."], script[src*="client-web-legacy/main."]'));
    for (const s of scripts) {
      const text = await fetchTextCrossOrigin(s.src);
      if (!text) continue;

      const ids = {};
      const mResult = text.match(/queryId:"([A-Za-z0-9_-]+)",operationName:"TweetResultByRestId"/);
      const mDetail = text.match(/queryId:"([A-Za-z0-9_-]+)",operationName:"TweetDetail"/);
      if (mResult) ids.TweetResultByRestId = mResult[1];
      if (mDetail) ids.TweetDetail = mDetail[1];

      if (ids.TweetResultByRestId || ids.TweetDetail) {
        cachedQueryIds = ids;
        return cachedQueryIds;
      }
    }
    return {};
  }

  function getDefaultGraphQLFeatures() {
    return JSON.stringify({
      creator_subscriptions_tweet_preview_api_enabled: true,
      premium_content_api_read_enabled: false,
      communities_web_enable_tweet_community_results_fetch: true,
      c9s_tweet_anatomy_moderator_badge_enabled: true,
      responsive_web_grok_analyze_button_fetch_trends_enabled: false,
      responsive_web_grok_analyze_post_followups_enabled: false,
      responsive_web_jetfuel_frame: false,
      responsive_web_grok_share_attachment_enabled: true,
      articles_preview_enabled: true,
      responsive_web_edit_tweet_api_enabled: true,
      graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
      view_counts_everywhere_api_enabled: true,
      longform_notetweets_consumption_enabled: true,
      responsive_web_twitter_article_tweet_consumption_enabled: true,
      tweet_awards_web_tipping_enabled: false,
      responsive_web_grok_show_grok_translated_post: false,
      responsive_web_grok_analysis_button_from_backend: false,
      creator_subscriptions_quote_tweet_preview_enabled: false,
      freedom_of_speech_not_reach_fetch_enabled: true,
      standardized_nudges_misinfo: true,
      tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
      rweb_video_timestamps_enabled: true,
      longform_notetweets_rich_text_read_enabled: true,
      longform_notetweets_inline_media_enabled: true,
      responsive_web_grok_image_annotation_enabled: true,
      responsive_web_enhance_cards_enabled: false,
      responsive_web_graphql_exclude_directive_enabled: true,
      verified_phone_label_enabled: false,
      responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
      responsive_web_graphql_timeline_navigation_enabled: true,
      responsive_web_media_download_video_enabled: false
    });
  }

  async function callXGraphQL(url, tweetId) {
    const csrf = getCsrfToken();
    if (!csrf) return null;

    try {
      const res = await fetch(url, {
        headers: {
          'authorization': BEARER_TOKEN,
          'x-csrf-token': csrf,
          'x-twitter-active-user': 'yes',
          'x-twitter-auth-type': 'OAuth2Session'
        },
        credentials: 'include'
      });

      if (!res.ok) {
        console.warn('[X-Downloader] GraphQL HTTP', res.status, url.split('?')[0]);
        return null;
      }

      const data = await res.json();
      const videos = parseDataForVideos(data);
      for (const v of videos) {
        if (v && v.tweetId) tweetMediaMap.set(v.tweetId, v);
      }
      return tweetMediaMap.get(tweetId) || videos[0] || null;
    } catch (e) {
      console.warn('[X-Downloader] GraphQL error:', e);
      return null;
    }
  }

  // Strategy 1: Live observed TweetDetail URL template
  async function fetchViaObservedTweetDetail(tweetId) {
    if (!liveTweetDetailUrl) return null;
    try {
      const urlObj = new URL(liveTweetDetailUrl, window.location.origin);
      const variables = JSON.parse(urlObj.searchParams.get('variables') || '{}');
      variables.focalTweetId = tweetId;
      urlObj.searchParams.set('variables', JSON.stringify(variables));
      return await callXGraphQL(urlObj.toString(), tweetId);
    } catch (e) {
      return null;
    }
  }

  // Strategy 2: Same-origin GraphQL using live queryId from X.com's main.*.js bundle
  async function fetchViaBundleGraphQL(tweetId) {
    const ids = await discoverGraphQLQueryIds();
    const features = liveGraphQLFeatures || getDefaultGraphQLFeatures();

    if (ids.TweetResultByRestId) {
      const variables = JSON.stringify({
        tweetId: tweetId,
        withCommunity: false,
        includePromotedContent: false,
        withVoice: false
      });
      const url = `${window.location.origin}/i/api/graphql/${ids.TweetResultByRestId}/TweetResultByRestId?variables=${encodeURIComponent(variables)}&features=${encodeURIComponent(features)}`;
      const res = await callXGraphQL(url, tweetId);
      if (res && res.variants && res.variants.length > 0) return res;
    }

    if (ids.TweetDetail) {
      const variables = JSON.stringify({
        focalTweetId: tweetId,
        with_rux_injections: false,
        rankingMode: 'Relevance',
        includePromotedContent: true,
        withCommunity: true,
        withQuickPromoteEligibilityTweetFields: true,
        withBirdwatchNotes: true,
        withVoice: true
      });
      let url = `${window.location.origin}/i/api/graphql/${ids.TweetDetail}/TweetDetail?variables=${encodeURIComponent(variables)}&features=${encodeURIComponent(features)}`;
      if (liveGraphQLFieldToggles) {
        url += `&fieldToggles=${encodeURIComponent(liveGraphQLFieldToggles)}`;
      }
      const res = await callXGraphQL(url, tweetId);
      if (res && res.variants && res.variants.length > 0) return res;
    }

    return null;
  }

  // Strategy 2.5: X.com internal v2 conversation & v1.1 statuses/show (authenticated, no GraphQL queryId)
  async function fetchViaInternalRest(tweetId) {
    const urls = [
      `${window.location.origin}/i/api/2/timeline/conversation/${encodeURIComponent(tweetId)}.json?tweet_mode=extended&include_ext_media_color=true`,
      `${window.location.origin}/i/api/1.1/statuses/show.json?id=${encodeURIComponent(tweetId)}&include_entities=true&tweet_mode=extended`
    ];
    for (const url of urls) {
      const res = await callXGraphQL(url, tweetId);
      if (res && res.variants && res.variants.length > 0) return res;
    }
    return null;
  }

  // Strategy 3: Official Twitter Syndication API (public tweets)
  async function fetchViaSyndication(tweetId) {
    const token = computeSyndicationToken(tweetId);
    const url = `https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(tweetId)}&lang=en&token=${encodeURIComponent(token)}`;
    const text = await fetchTextCrossOrigin(url);
    if (!text) return null;

    try {
      const data = JSON.parse(text);
      const videos = parseDataForVideos(data);
      for (const v of videos) {
        if (v && v.tweetId) tweetMediaMap.set(v.tweetId, v);
      }
      return tweetMediaMap.get(tweetId) || videos[0] || null;
    } catch (e) {
      return null;
    }
  }

  // Strategy 4: Direct <video src="https://video.twimg.com/..."> (e.g. X animated GIFs)
  function extractDirectVideoFromDom(article, tweetId) {
    if (!article) return null;
    const videoEl = article.querySelector('video');
    const src = videoEl?.currentSrc || videoEl?.src || videoEl?.querySelector('source')?.src || '';
    if (src && src.startsWith('http') && !src.startsWith('blob:')) {
      const variant = parseVariantInfo({ url: src, content_type: 'video/mp4' });
      return {
        tweetId: String(tweetId),
        username: '',
        name: '',
        text: '',
        variants: [variant],
        poster: videoEl?.poster || '',
        type: 'animated_gif'
      };
    }
    return null;
  }

  async function fetchTweetMediaOnDemand(tweetId, article) {
    if (!tweetId) return null;
    if (tweetMediaMap.has(tweetId)) return tweetMediaMap.get(tweetId);

    // 1. Live observed TweetDetail
    let result = await fetchViaObservedTweetDetail(tweetId);
    if (result && result.variants && result.variants.length > 0) return result;

    // 2. Same-origin GraphQL via live queryId from X.com's bundle
    result = await fetchViaBundleGraphQL(tweetId);
    if (result && result.variants && result.variants.length > 0) return result;

    // 2.5. X.com internal REST endpoints (conversation / statuses/show)
    result = await fetchViaInternalRest(tweetId);
    if (result && result.variants && result.variants.length > 0) return result;

    // 3. Official Twitter Syndication API
    result = await fetchViaSyndication(tweetId);
    if (result && result.variants && result.variants.length > 0) return result;

    // 4. Direct <video src> (for GIFs / progressive MP4s)
    result = extractDirectVideoFromDom(article, tweetId);
    if (result && result.variants && result.variants.length > 0) return result;

    return null;
  }

  // =========================================================================
  // 2. STYLES
  // =========================================================================

  const STYLES = `
    .x-downloader-btn-wrap {
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
      user-select: none;
      -webkit-user-select: none;
    }

    .x-downloader-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 34.75px;
      height: 34.75px;
      border-radius: 9999px;
      border: none;
      background: transparent;
      cursor: pointer;
      color: rgb(113, 118, 123);
      transition: background-color 0.15s ease, color 0.15s ease, transform 0.1s ease;
      padding: 0;
      outline: none;
      box-sizing: border-box;
    }

    .x-downloader-btn:hover {
      background-color: rgba(29, 155, 240, 0.12);
      color: rgb(29, 155, 240);
    }

    .x-downloader-btn:active {
      transform: scale(0.92);
    }

    .x-downloader-btn svg {
      width: 18.75px;
      height: 18.75px;
      fill: currentColor;
      pointer-events: none;
    }

    .x-downloader-btn.downloaded {
      color: rgb(0, 186, 124) !important;
    }
    .x-downloader-btn.downloaded:hover {
      background-color: rgba(0, 186, 124, 0.12) !important;
    }

    .x-downloader-spinner {
      width: 16px;
      height: 16px;
      border: 2px solid rgba(29, 155, 240, 0.3);
      border-top-color: rgb(29, 155, 240);
      border-radius: 50%;
      animation: x-spin 0.7s linear infinite;
    }

    @keyframes x-spin {
      to { transform: rotate(360deg); }
    }

    .x-downloader-menu {
      position: fixed !important;
      background-color: #000000;
      border: 1px solid rgba(255, 255, 255, 0.2);
      border-radius: 14px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.7), 0 0 1px rgba(255, 255, 255, 0.3);
      min-width: 215px;
      max-width: 270px;
      padding: 6px;
      z-index: 2147483647 !important;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      animation: x-menu-pop 0.15s cubic-bezier(0.16, 1, 0.3, 1);
      box-sizing: border-box;
      user-select: none;
      -webkit-user-select: none;
    }

    @keyframes x-menu-pop {
      from { opacity: 0; transform: scale(0.95); }
      to { opacity: 1; transform: scale(1); }
    }

    .x-downloader-menu.light-theme {
      background-color: #ffffff;
      border-color: rgba(0, 0, 0, 0.14);
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.2);
    }

    .x-downloader-menu-header {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: rgb(113, 118, 123);
      padding: 6px 10px 4px 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .x-downloader-menu-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      padding: 8px 12px;
      border-radius: 8px;
      border: none;
      background: transparent;
      color: #e7e9ea;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      text-align: left;
      transition: background-color 0.12s ease;
      box-sizing: border-box;
    }

    .x-downloader-menu.light-theme .x-downloader-menu-item {
      color: #0f1419;
    }

    .x-downloader-menu-item:hover {
      background-color: rgba(29, 155, 240, 0.15);
      color: rgb(29, 155, 240);
    }

    .x-downloader-menu-item .res-tag {
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }

    .x-downloader-menu-item .bitrate-tag {
      font-size: 11px;
      color: rgb(113, 118, 123);
      margin-left: 8px;
      white-space: nowrap;
    }

    .x-downloader-menu-divider {
      height: 1px;
      background-color: rgba(255, 255, 255, 0.1);
      margin: 4px 6px;
    }

    .x-downloader-menu.light-theme .x-downloader-menu-divider {
      background-color: rgba(0, 0, 0, 0.08);
    }

    .x-downloader-video-pill {
      position: absolute;
      top: 12px;
      right: 12px;
      z-index: 50;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: 20px;
      background: rgba(0, 0, 0, 0.75);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      border: 1px solid rgba(255, 255, 255, 0.2);
      color: #ffffff;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.2s ease;
      opacity: 0;
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      user-select: none;
      -webkit-user-select: none;
    }

    [data-testid="videoPlayer"]:hover .x-downloader-video-pill,
    [data-testid="videoComponent"]:hover .x-downloader-video-pill,
    .x-downloader-video-container:hover .x-downloader-video-pill {
      opacity: 1;
      pointer-events: auto;
    }

    .x-downloader-video-pill:hover {
      background: #1d9bf0;
      border-color: #1d9bf0;
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(29, 155, 240, 0.4);
    }

    .x-downloader-video-pill svg,
    .x-downloader-810-btn svg {
      width: 14px;
      height: 14px;
      fill: currentColor;
    }

    .x-downloader-toast {
      position: fixed;
      bottom: 24px;
      left: 50%;
      transform: translateX(-50%) translateY(20px);
      background-color: #1d9bf0;
      color: #ffffff;
      padding: 10px 20px;
      border-radius: 9999px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 14px;
      font-weight: 600;
      z-index: 2147483647;
      display: flex;
      align-items: center;
      gap: 8px;
      opacity: 0;
      transition: opacity 0.2s ease, transform 0.2s ease;
      pointer-events: none;
    }

    .x-downloader-toast.show {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }

    .x-downloader-toast.success {
      background-color: #00ba7c;
    }

    .x-downloader-toast.info {
      background-color: #1d9bf0;
    }

    .x-downloader-toast.error {
      background-color: #f4212e;
    }
  `;

  function injectStyles() {
    if (document.getElementById('x-downloader-styles')) return;
    const style = document.createElement('style');
    style.id = 'x-downloader-styles';
    style.textContent = STYLES;
    (document.head || document.documentElement).appendChild(style);
  }

  // =========================================================================
  // 3. UI & DOWNLOAD ENGINE
  // =========================================================================

  function initUI() {
    injectStyles();

    let openMenuElement = null;
    let isScanning = false;

    const ICONS = {
      download: `<svg viewBox="0 0 24 24" aria-hidden="true"><g><path d="M12 2.5a.75.75 0 0 1 .75.75v11.69l3.22-3.22a.75.75 0 1 1 1.06 1.06l-4.5 4.5a.75.75 0 0 1-1.06 0l-4.5-4.5a.75.75 0 1 1 1.06-1.06l3.22 3.22V3.25a.75.75 0 0 1 .75-.75zM4 16.75a.75.75 0 0 1 .75.75v2a1 1 0 0 0 1 1h12.5a1 1 0 0 0 1-1v-2a.75.75 0 0 1 1.5 0v2a2.5 2.5 0 0 1-2.5 2.5H5.75A2.5 2.5 0 0 1 3.25 19.5v-2a.75.75 0 0 1 .75-.75z"></path></g></svg>`,
      check: `<svg viewBox="0 0 24 24" aria-hidden="true"><g><path d="M9.64 18.952l-5.55-4.861 1.317-1.504 3.951 3.459 8.459-10.948 1.569 1.215z"></path></g></svg>`,
      copy: `<svg viewBox="0 0 24 24" style="width:14px;height:14px;fill:currentColor;"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>`
    };

    let activeToast = null;
    let activeToastTimer = null;

    function showToast(message, type = 'info', duration = 3000) {
      if (activeToastTimer) {
        clearTimeout(activeToastTimer);
        activeToastTimer = null;
      }

      if (!activeToast || !activeToast.isConnected) {
        activeToast = document.createElement('div');
        document.body.appendChild(activeToast);
      }

      activeToast.className = `x-downloader-toast ${type} show`;
      activeToast.textContent = message;

      if (duration > 0) {
        const toastRef = activeToast;
        activeToastTimer = setTimeout(() => {
          toastRef.classList.remove('show');
          setTimeout(() => {
            if (toastRef.parentNode) toastRef.remove();
            if (activeToast === toastRef) activeToast = null;
          }, 250);
        }, duration);
      }
    }

    function sanitizeFilename(name) {
      return name.replace(/[/\\?%*:|"<>]/g, '_').replace(/\s+/g, '_').substring(0, 100);
    }

    function buildFilename(tweetData, variant) {
      let baseName = '';
      if (tweetData?.name && !isTwitter) {
        baseName = tweetData.name;
      } else {
        const username = tweetData?.username || 'user';
        const tweetId = tweetData?.tweetId || Date.now();
        baseName = `x_${username}_${tweetId}`;
      }
      let quality = 'video';
      if (variant?.resolution) {
        quality = variant.resolution.replace(/\s+/g, '');
      } else if (variant?.bitrate) {
        quality = `${Math.round(variant.bitrate / 1000)}k`;
      }
      return sanitizeFilename(`${baseName}_${quality}.mp4`);
    }

    function saveBlobToDisk(blob, filename) {
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      showToast(`다운로드 완료: ${filename}`, 'success', 3000);
    }

    function downloadBlobViaGmXhr(url, filename) {
      return new Promise((resolve, reject) => {
        if (!gmXhr) {
          reject(new Error('GM_xmlhttpRequest unavailable'));
          return;
        }
        let lastPct = -1;
        gmXhr({
          method: 'GET',
          url: url,
          responseType: 'blob',
          onprogress: (e) => {
            if (e.lengthComputable && e.total > 0) {
              const pct = Math.min(99, Math.round((e.loaded / e.total) * 100));
              if (pct !== lastPct && (pct % 5 === 0 || pct === 99)) {
                lastPct = pct;
                showToast(`다운로드 중... ${pct}%`, 'info', 0);
              }
            }
          },
          onload: (res) => {
            if (res.status >= 200 && res.status < 300 && res.response) {
              saveBlobToDisk(res.response, filename);
              resolve();
            } else {
              reject(new Error(`HTTP ${res.status}`));
            }
          },
          onerror: (err) => reject(err || new Error('Network error')),
          ontimeout: () => reject(new Error('Timeout'))
        });
      });
    }

    async function triggerDownload(url, filename) {
      showToast(`다운로드 준비 중: ${filename}`, 'info', 0);

      // 1. Prefer GM.xmlHttpRequest (bypasses CORS cleanly in Safari Userscripts)
      if (gmXhr) {
        try {
          await downloadBlobViaGmXhr(url, filename);
          return;
        } catch (err) {
          console.warn('[X-Downloader] GM_xmlhttpRequest download failed, trying fetch:', err);
        }
      }

      // 2. Fallback to standard fetch()
      try {
        const response = await fetch(url, { mode: 'cors' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const blob = await response.blob();
        saveBlobToDisk(blob, filename);
        return;
      } catch (err) {
        console.warn('[X-Downloader] Fetch download failed, opening direct URL:', err);
      }

      // 3. Last resort: open direct MP4 in new tab
      window.open(url, '_blank', 'noopener');
      showToast('새 탭에서 영상을 열었습니다 (Cmd+S 또는 공유로 저장)', 'info', 4000);
    }

    async function copyToClipboard(text) {
      try {
        await navigator.clipboard.writeText(text);
        showToast('동영상 주소가 클립보드에 복사되었습니다!', 'success', 2500);
      } catch (err) {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        try {
          document.execCommand('copy');
          showToast('동영상 주소가 클립보드에 복사되었습니다!', 'success', 2500);
        } catch (e) {
          showToast('주소 복사 실패', 'error', 2000);
        }
        textarea.remove();
      }
    }

    function closeOpenMenu() {
      if (openMenuElement) {
        window.removeEventListener('scroll', handleWindowScroll, { capture: true });
        window.removeEventListener('resize', closeOpenMenu);
        openMenuElement.remove();
        openMenuElement = null;
      }
    }

    function handleWindowScroll(e) {
      if (openMenuElement && openMenuElement.contains(e.target)) return;
      closeOpenMenu();
    }

    document.addEventListener('click', (e) => {
      if (openMenuElement && !openMenuElement.contains(e.target)) {
        closeOpenMenu();
      }
    });

    function showQualityMenu(anchorBtn, tweetData) {
      closeOpenMenu();

      const variants = tweetData?.variants || [];
      if (variants.length === 0) {
        showToast('사용 가능한 동영상 해상도를 찾을 수 없습니다.', 'error');
        return;
      }

      const menu = document.createElement('div');
      menu.className = 'x-downloader-menu';

      const bodyBg = window.getComputedStyle(document.body).backgroundColor;
      if (bodyBg === 'rgb(255, 255, 255)' || bodyBg === 'white') {
        menu.classList.add('light-theme');
      }

      const header = document.createElement('div');
      header.className = 'x-downloader-menu-header';
      header.innerHTML = `<span>화질 선택</span><span>${variants.length}개 옵션</span>`;
      menu.appendChild(header);

      variants.forEach((v, index) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'x-downloader-menu-item';

        const isBest = index === 0;
        const badge = isBest ? '💎 ' : '🎬 ';
        const bitrateText = v.bitrate ? `${Math.round(v.bitrate / 1000)} kbps` : '';

        item.innerHTML = `
          <span class="res-tag">${badge}${v.label || 'MP4'}</span>
          <span class="bitrate-tag">${bitrateText}</span>
        `;

        item.addEventListener('click', (e) => {
          e.stopPropagation();
          closeOpenMenu();
          const filename = buildFilename(tweetData, v);
          triggerDownload(v.url, filename);

          if (anchorBtn.classList.contains('x-downloader-btn')) {
            anchorBtn.innerHTML = ICONS.check;
            anchorBtn.classList.add('downloaded');
            setTimeout(() => {
              anchorBtn.innerHTML = ICONS.download;
              anchorBtn.classList.remove('downloaded');
            }, 3000);
          }
        });

        menu.appendChild(item);
      });

      const divider = document.createElement('div');
      divider.className = 'x-downloader-menu-divider';
      menu.appendChild(divider);

      const copyItem = document.createElement('button');
      copyItem.type = 'button';
      copyItem.className = 'x-downloader-menu-item';
      copyItem.innerHTML = `
        <span class="res-tag">${ICONS.copy} 동영상 URL 복사</span>
        <span class="bitrate-tag">링크</span>
      `;
      copyItem.addEventListener('click', (e) => {
        e.stopPropagation();
        closeOpenMenu();
        copyToClipboard(variants[0].url);
      });
      menu.appendChild(copyItem);

      menu.style.visibility = 'hidden';
      document.body.appendChild(menu);
      openMenuElement = menu;

      const btnRect = anchorBtn.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const menuWidth = menuRect.width || 220;
      const menuHeight = menuRect.height || 180;

      let left = btnRect.right - menuWidth;
      if (left < 12) left = 12;
      if (left + menuWidth > window.innerWidth - 12) {
        left = window.innerWidth - menuWidth - 12;
      }

      let top;
      if (btnRect.top >= menuHeight + 12) {
        top = btnRect.top - menuHeight - 8;
      } else {
        top = btnRect.bottom + 8;
      }

      if (top < 8) top = 8;
      if (top + menuHeight > window.innerHeight - 8) {
        top = window.innerHeight - menuHeight - 8;
      }

      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
      menu.style.visibility = 'visible';

      window.addEventListener('scroll', handleWindowScroll, { passive: true, capture: true });
      window.addEventListener('resize', closeOpenMenu, { passive: true });
    }

    // --- X / Twitter DOM Integration ---
    function extractTweetId(article) {
      const statusLinks = article.querySelectorAll('a[href*="/status/"]');
      for (const link of statusLinks) {
        const href = link.getAttribute('href') || '';
        const match = href.match(/\/status\/(\d+)/);
        if (match) return match[1];
      }
      const pathMatch = window.location.pathname.match(/\/status\/(\d+)/);
      return pathMatch ? pathMatch[1] : null;
    }

    function extractUsername(article) {
      const userLink = article.querySelector('div[data-testid="User-Name"] a[href^="/"]');
      if (userLink) {
        const href = userLink.getAttribute('href') || '';
        return href.replace(/^\//, '').split('/')[0];
      }
      const statusLink = article.querySelector('a[href*="/status/"]');
      if (statusLink) {
        const match = (statusLink.getAttribute('href') || '').match(/\/([^/]+)\/status\//);
        if (match) return match[1];
      }
      return '';
    }

    async function handleDownloadClick(btn, article) {
      const tweetId = extractTweetId(article);
      if (!tweetId) {
        showToast('트윗 ID를 식별할 수 없습니다.', 'error');
        return;
      }

      let mediaData = tweetMediaMap.get(tweetId);

      if (!mediaData || !mediaData.variants || mediaData.variants.length === 0) {
        const prevHtml = btn.innerHTML;
        btn.innerHTML = `<div class="x-downloader-spinner"></div>`;
        mediaData = await fetchTweetMediaOnDemand(tweetId, article);
        btn.innerHTML = prevHtml;
      }

      if (!mediaData || !mediaData.variants || mediaData.variants.length === 0) {
        showToast('동영상 정보를 가져오지 못했습니다. 페이지를 새로고침 후 다시 시도해 보세요.', 'error', 3500);
        return;
      }

      if (!mediaData.username) {
        mediaData.username = extractUsername(article);
      }

      showQualityMenu(btn, mediaData);
    }

    function injectActionButton(article) {
      if (article.dataset.xDownloaderInjected === 'true') return;

      const hasVideo = article.querySelector('video') ||
                       article.querySelector('[data-testid="videoPlayer"]') ||
                       article.querySelector('[data-testid="videoComponent"]') ||
                       article.querySelector('[data-testid="playButton"]');

      const tweetId = extractTweetId(article);
      const hasCachedMedia = tweetId && tweetMediaMap.has(tweetId);

      if (!hasVideo && !hasCachedMedia) return;

      const actionBar = article.querySelector('div[role="group"]');
      if (!actionBar || actionBar.querySelector('.x-downloader-btn-wrap')) return;

      const wrap = document.createElement('div');
      wrap.className = 'x-downloader-btn-wrap';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'x-downloader-btn';
      btn.title = '동영상 / GIF 다운로드';
      btn.setAttribute('aria-label', '동영상 다운로드');
      btn.innerHTML = ICONS.download;

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleDownloadClick(btn, article);
      });

      wrap.appendChild(btn);

      const lastItem = actionBar.lastElementChild;
      if (lastItem) {
        actionBar.insertBefore(wrap, lastItem);
      } else {
        actionBar.appendChild(wrap);
      }

      article.dataset.xDownloaderInjected = 'true';
    }

    function injectVideoOverlay(videoContainer) {
      if (videoContainer.dataset.xDownloaderPillInjected === 'true') return;
      if (videoContainer.querySelector('.x-downloader-video-pill')) return;

      const pill = document.createElement('div');
      pill.className = 'x-downloader-video-pill';
      pill.innerHTML = `${ICONS.download} <span>다운로드</span>`;

      pill.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();

        const article = videoContainer.closest('article');
        if (article) {
          const actionBtn = article.querySelector('.x-downloader-btn');
          if (actionBtn) {
            handleDownloadClick(actionBtn, article);
            return;
          }
          handleDownloadClick(pill, article);
          return;
        }

        const tweetId = window.location.pathname.match(/\/status\/(\d+)/)?.[1];
        if (tweetId) {
          handleDownloadClick(pill, document.body);
        } else {
          showToast('동영상 다운로드 메뉴를 여는 중...', 'info');
        }
      });

      const computedStyle = window.getComputedStyle(videoContainer);
      if (computedStyle.position === 'static') {
        videoContainer.style.position = 'relative';
      }

      videoContainer.appendChild(pill);
      videoContainer.dataset.xDownloaderPillInjected = 'true';
    }

    function scanPage() {
      if (isScanning) return;
      isScanning = true;

      requestAnimationFrame(() => {
        try {
          const articles = document.querySelectorAll('article[data-testid="tweet"], article[role="article"]');
          for (let i = 0; i < articles.length; i++) {
            injectActionButton(articles[i]);
          }

          const videoPlayers = document.querySelectorAll('[data-testid="videoPlayer"], [data-testid="videoComponent"]');
          for (let j = 0; j < videoPlayers.length; j++) {
            injectVideoOverlay(videoPlayers[j]);
          }
        } catch (err) {
          // Fail gracefully
        } finally {
          isScanning = false;
        }
      });
    }

    // --- 810video.com (PeerTube) Integration ---
    function init810Video() {
      let currentVideoId = null;
      let currentVideoData = null;

      async function checkPeerTubePage() {
        const match = window.location.pathname.match(/\/(?:videos\/watch|w)\/([a-zA-Z0-9-]+)/);
        if (!match) return;

        const videoId = match[1];
        if (videoId === currentVideoId && currentVideoData) {
          inject810Buttons();
          return;
        }

        currentVideoId = videoId;
        try {
          const res = await fetch(`https://810video.com/api/v1/videos/${videoId}`);
          if (!res.ok) return;
          const data = await res.json();

          const variants = [];
          if (Array.isArray(data.streamingPlaylists)) {
            for (const sp of data.streamingPlaylists) {
              for (const f of (sp.files || [])) {
                const resLabel = f.resolution?.label || (f.resolution?.id ? `${f.resolution.id}p` : 'MP4');
                const url = f.fileDownloadUrl || f.fileUrl;
                if (url) {
                  variants.push({
                    label: `${resLabel} (고화질 MP4)`,
                    resolution: resLabel,
                    url: url,
                    bitrate: f.fps || 0
                  });
                }
              }
            }
          }
          if (Array.isArray(data.files)) {
            for (const f of data.files) {
              const resLabel = f.resolution?.label || (f.resolution?.id ? `${f.resolution.id}p` : 'MP4');
              const url = f.fileDownloadUrl || f.fileUrl;
              if (url) {
                variants.push({
                  label: `${resLabel} (MP4)`,
                  resolution: resLabel,
                  url: url,
                  bitrate: f.size || 0
                });
              }
            }
          }

          variants.sort((a, b) => {
            const getNum = str => parseInt((str.resolution || '').replace(/\D/g, ''), 10) || 0;
            return getNum(b) - getNum(a);
          });

          const videoItem = {
            tweetId: String(data.id || videoId),
            username: data.channel?.displayName || data.account?.displayName || '810video',
            name: data.name || '810video',
            text: data.description || '',
            poster: data.thumbnailUrl || data.previewUrl || '',
            variants: variants,
            durationMs: (data.duration || 0) * 1000
          };

          currentVideoData = videoItem;
          tweetMediaMap.set(videoItem.tweetId, videoItem);
          inject810Buttons();
        } catch (err) {
          // Silently continue
        }
      }

      function inject810Buttons() {
        if (!currentVideoData || currentVideoData.variants.length === 0) return;

        const videoEl = document.querySelector('video');
        const playerContainer = videoEl?.closest('.video-js') || videoEl?.closest('my-video-player') || videoEl?.parentElement;
        if (playerContainer && !playerContainer.querySelector('.x-downloader-video-pill')) {
          const pill = document.createElement('div');
          pill.className = 'x-downloader-video-pill';
          pill.style.opacity = '1';
          pill.style.pointerEvents = 'auto';
          pill.innerHTML = `${ICONS.download} <span>다운로드</span>`;
          pill.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            showQualityMenu(pill, currentVideoData);
          });
          playerContainer.style.position = 'relative';
          playerContainer.appendChild(pill);
        }

        const actionsBar = document.querySelector('.actions-button') ||
                           document.querySelector('.actions-container') ||
                           document.querySelector('my-video-actions') ||
                           document.querySelector('.video-actions');

        if (actionsBar && !actionsBar.querySelector('.x-downloader-810-btn')) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'x-downloader-810-btn';
          btn.style.cssText = 'display:inline-flex;align-items:center;gap:6px;padding:6px 14px;border-radius:20px;background:#1d9bf0;color:#fff;border:none;font-weight:600;font-size:13px;cursor:pointer;margin-left:8px;';
          btn.innerHTML = `${ICONS.download} <span>동영상 다운로드</span>`;
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            showQualityMenu(btn, currentVideoData);
          });
          actionsBar.appendChild(btn);
        }
      }

      setInterval(checkPeerTubePage, 1200);
      window.addEventListener('popstate', checkPeerTubePage);
      checkPeerTubePage();
    }

    if (is810Video) {
      init810Video();
    } else if (isTwitter) {
      let mutationTimeout = null;
      const observer = new MutationObserver(() => {
        if (mutationTimeout) return;
        mutationTimeout = setTimeout(() => {
          mutationTimeout = null;
          scanPage();
        }, 200);
      });

      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });

      scanPage();
      window.addEventListener('popstate', () => setTimeout(scanPage, 500));
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initUI, { once: true });
  } else {
    initUI();
  }
})();
