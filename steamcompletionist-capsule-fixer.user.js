// ==UserScript==
// @name         SteamCompletionist Capsule Image Fixer
// @namespace    https://github.com/primapresto/steamcompletionist-capsule-fixer
// @version      1.1.0
// @description  Tries hashless capsule URL first, falls back to Steam appdetails API on 404/error with caching
// @author       primapresto
// @homepageURL  https://github.com/primapresto/steamcompletionist-capsule-fixer
// @supportURL   https://github.com/primapresto/steamcompletionist-capsule-fixer/issues
// @updateURL    https://raw.githubusercontent.com/primapresto/steamcompletionist-capsule-fixer/main/steamcompletionist-capsule-fixer.user.js
// @downloadURL  https://raw.githubusercontent.com/primapresto/steamcompletionist-capsule-fixer/main/steamcompletionist-capsule-fixer.user.js
// @match        https://www.steamcompletionist.net/*
// @match        https://steamcompletionist.net/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      store.steampowered.com
// @connect      shared.fastly.steamstatic.com
// @connect      cdn.cloudflare.steamstatic.com
// ==/UserScript==

(function () {
    'use strict';

    const CACHE_KEY = 'sc_steam_capsule_cache_v1';
    const cache = GM_getValue(CACHE_KEY, {}); // { [appId]: resolvedUrl | null }
    const queue = [];
    const queuedSet = new Set();
    let isProcessingQueue = false;

    // ~1.6s between API calls helps stay under Steam store API rate limits
    const API_DELAY_MS = 1600;

    function saveCache() {
        GM_setValue(CACHE_KEY, cache);
    }

    function setImgSrc(img, url) {
        if (!url || img.src === url) return;
        img.dataset.scFixed = '1';
        img.src = url;
    }

    function applyCachedToAll(appId, url) {
        if (!url) return;
        document.querySelectorAll(`img.game_image[data-gameid="${appId}"]`).forEach((img) => {
            setImgSrc(img, url);
        });
    }

    function enqueueApiLookup(appId) {
        if (Object.prototype.hasOwnProperty.call(cache, appId)) {
            if (cache[appId]) applyCachedToAll(appId, cache[appId]);
            return;
        }
        if (queuedSet.has(appId)) return;
        queuedSet.add(appId);
        queue.push(appId);
        drainQueue();
    }

    function fetchSingleAppDetails(appId) {
        return new Promise((resolve) => {
            const url = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(appId)}&filters=basic`;
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                responseType: 'json',
                timeout: 10000,
                onload: (res) => {
                    if (res.status === 429) {
                        // Rate limited: put back at front and back off longer
                        resolve({ rateLimited: true });
                        return;
                    }
                    const data = res.response || (() => {
                        try { return JSON.parse(res.responseText); } catch { return null; }
                    })();

                    const entry = data && data[String(appId)];
                    const resolvedUrl = entry && entry.success && entry.data
                        ? (entry.data.capsule_imagev5 || entry.data.capsule_image || entry.data.header_image || null)
                        : null;

                    cache[String(appId)] = resolvedUrl;
                    saveCache();
                    if (resolvedUrl) {
                        applyCachedToAll(appId, resolvedUrl);
                    }
                    resolve({ rateLimited: false });
                },
                onerror: () => resolve({ rateLimited: false }),
                ontimeout: () => resolve({ rateLimited: false })
            });
        });
    }

    async function drainQueue() {
        if (isProcessingQueue) return;
        isProcessingQueue = true;

        while (queue.length > 0) {
            const appId = queue.shift();
            queuedSet.delete(appId);

            if (Object.prototype.hasOwnProperty.call(cache, appId)) {
                if (cache[appId]) applyCachedToAll(appId, cache[appId]);
                continue;
            }

            const result = await fetchSingleAppDetails(appId);
            if (result.rateLimited) {
                queue.unshift(appId);
                queuedSet.add(appId);
                await new Promise((r) => setTimeout(r, 15000));
            } else if (queue.length > 0) {
                await new Promise((r) => setTimeout(r, API_DELAY_MS));
            }
        }

        isProcessingQueue = false;
    }

    function checkOldUrlStatus(appId, img) {
        const hashlessFastly = `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/capsule_184x69.jpg`;

        GM_xmlhttpRequest({
            method: 'HEAD',
            url: hashlessFastly,
            timeout: 6000,
            onload: (res) => {
                if (res.status >= 200 && res.status < 300) {
                    cache[appId] = hashlessFastly;
                    saveCache();
                    setImgSrc(img, hashlessFastly);
                } else {
                    // 404 or other failure: fall back to Steam appdetails API
                    enqueueApiLookup(appId);
                }
            },
            onerror: () => enqueueApiLookup(appId),
            ontimeout: () => enqueueApiLookup(appId)
        });
    }

    function handleImage(img) {
        if (img.dataset.scHandled === '1') return;
        const appId = img.getAttribute('data-gameid');
        if (!appId) return;
        img.dataset.scHandled = '1';

        // 1. Instant hit from local cache
        if (Object.prototype.hasOwnProperty.call(cache, appId)) {
            if (cache[appId]) setImgSrc(img, cache[appId]);
            return;
        }

        // 2. If already loaded with non-zero dimensions, keep it
        if (img.complete && img.naturalWidth > 0) return;

        // 3. Otherwise wait for load/error or probe hashless URL
        const onFail = () => {
            if (img.dataset.scFixed === '1') return;
            checkOldUrlStatus(appId, img);
        };

        img.addEventListener('error', onFail, { once: true });

        // If still broken after initial load check, verify hashless URL first
        if (img.complete && img.naturalWidth === 0) {
            onFail();
        }
    }

    function scanPage() {
        document.querySelectorAll('img.game_image[data-gameid]').forEach(handleImage);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', scanPage);
    } else {
        scanPage();
    }

    const observer = new MutationObserver(() => scanPage());
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
})();
