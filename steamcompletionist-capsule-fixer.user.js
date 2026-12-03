// ==UserScript==
// @name         SteamCompletionist Capsule Image Fixer
// @namespace    https://github.com/primapresto/steamcompletionist-capsule-fixer
// @version      1.2.0
// @description  Tries hashless capsule URL first, falls back to Steam appdetails API on 404/error with caching, and adds a game title filter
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
    let activeFilterTerm = '';
    let scanTimer = null;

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

        if (Object.prototype.hasOwnProperty.call(cache, appId)) {
            if (cache[appId]) setImgSrc(img, cache[appId]);
            return;
        }

        if (img.complete && img.naturalWidth > 0) return;

        const onFail = () => {
            if (img.dataset.scFixed === '1') return;
            checkOldUrlStatus(appId, img);
        };

        img.addEventListener('error', onFail, { once: true });

        if (img.complete && img.naturalWidth === 0) {
            onFail();
        }
    }

    function applyGameFilter(term = activeFilterTerm) {
        activeFilterTerm = term.trim().toLowerCase();
        document.querySelectorAll('.list_box, .game_box').forEach((box) => {
            const img = box.querySelector('img.game_image[alt]');
            if (!img) return;
            const alt = (img.getAttribute('alt') || '').toLowerCase();
            box.style.display = !activeFilterTerm || alt.includes(activeFilterTerm) ? '' : 'none';
        });
    }

    function addGameFilterInput() {
        if (document.getElementById('sc-game-filter')) return;
        const container = document.querySelector('.header .logged') || document.querySelector('.header .body');
        if (!container) return;

        const input = document.createElement('input');
        input.id = 'sc-game-filter';
        input.type = 'text';
        input.placeholder = 'Filter game titles...';
        input.style.marginLeft = '8px';

        input.addEventListener('input', () => {
            applyGameFilter(input.value);
        });

        container.appendChild(input);
    }

    function scanPage() {
        addGameFilterInput();
        document.querySelectorAll('img.game_image[data-gameid]').forEach(handleImage);
        if (activeFilterTerm) {
            applyGameFilter(activeFilterTerm);
        }
    }

    function scheduleScan() {
        if (scanTimer) clearTimeout(scanTimer);
        scanTimer = setTimeout(scanPage, 120);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', scanPage);
    } else {
        scanPage();
    }

    const observer = new MutationObserver(() => scheduleScan());
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
})();
