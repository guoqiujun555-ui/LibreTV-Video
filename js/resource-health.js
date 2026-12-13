// Search-scoped HLS checks. A readable first media sample is not a full-episode guarantee.
(function (root) {
    'use strict';

    const STORAGE_KEY = 'libretv.resourceHealth.v1';
    const MAX_CACHE_ENTRIES = 300;
    const REQUEST_TIMEOUT_MS = 15000;
    const TTL = { available: 30 * 60 * 1000, unavailable: 6 * 60 * 60 * 1000, unknown: 2 * 60 * 1000 };
    const PENDING = Object.freeze({ status: 'pending', reason: 'not_checked' });
    const cache = new Map();
    const pending = new Map();
    // Keep every checked card in the currently displayed search, even when the
    // bounded cross-search cache evicts an older entry from a large result set.
    let currentStates = new Map();
    let activeRun = null;

    function timestamp(value) {
        const parsed = typeof value === 'number' ? value : Date.parse(value);
        return Number.isFinite(parsed) ? parsed : 0;
    }

    function positive(value) {
        return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
    }

    function signature(value) {
        // Two independent 32-bit hashes keep large episode lists out of localStorage keys.
        let left = 2166136261;
        let right = 5381;
        for (let i = 0; i < value.length; i++) {
            left = Math.imul(left ^ value.charCodeAt(i), 16777619);
            right = Math.imul(right, 33) ^ value.charCodeAt(i);
        }
        return `${value.length}:${(left >>> 0).toString(36)}:${(right >>> 0).toString(36)}`;
    }

    function sourceInfo(item) {
        const source = String(item && item.source_code || '');
        let builtin;
        let custom;
        try {
            if (typeof API_SITES !== 'undefined') builtin = API_SITES[source];
            if (source.startsWith('custom_') && typeof getCustomApiInfo === 'function') {
                custom = getCustomApiInfo(source.slice(7));
            }
        } catch (_) { /* A missing or edited source must not break search rendering. */ }
        const api = String(builtin && builtin.api || item && item.api_url || custom && custom.url || '');
        // A custom index may have been edited after its search results were received.
        // Never attach the new source's detail mapper to an old result's explicit API URL.
        const detail = builtin ? builtin.detail : custom && custom.url === api ? custom.detail : '';
        return { source, api, detail: String(detail || '') };
    }

    function key(item) {
        const info = sourceInfo(item);
        const original = String(item && item.vod_play_url || '');
        return JSON.stringify([info.source, info.api, info.detail, String(item && item.vod_id != null ? item.vod_id : ''), signature(original)]);
    }

    function validState(state, now) {
        return state && Object.hasOwn(TTL, state.status) && Number.isFinite(state.expiresAt) &&
            state.expiresAt > now && state.expiresAt <= now + TTL[state.status] + 60000;
    }

    function prune() {
        const now = Date.now();
        for (const [entryKey, state] of cache) {
            if (!validState(state, now)) cache.delete(entryKey);
        }
        while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
    }

    function saveCache() {
        prune();
        try {
            root.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, entries: [...cache] }));
        } catch (_) { /* Private mode, quota errors and disabled storage are non-fatal. */ }
    }

    try {
        const raw = root.localStorage.getItem(STORAGE_KEY);
        const stored = raw && raw.length <= 2 * 1024 * 1024 ? JSON.parse(raw) : null;
        if (stored && stored.version === 1 && Array.isArray(stored.entries)) {
            const now = Date.now();
            stored.entries.filter(entry => Array.isArray(entry) && typeof entry[0] === 'string' && validState(entry[1], now))
                .sort((a, b) => timestamp(a[1].checkedAt) - timestamp(b[1].checkedAt))
                .slice(-MAX_CACHE_ENTRIES)
                .forEach(([entryKey, state]) => cache.set(entryKey, Object.freeze(state)));
        }
    } catch (_) { /* Corrupt cache is ignored; no other user data is touched. */ }

    function get(item) {
        const entryKey = key(item);
        const currentState = currentStates.get(entryKey);
        if (validState(currentState, Date.now())) return currentState;
        if (currentState) currentStates.delete(entryKey);
        const state = cache.get(entryKey);
        if (validState(state, Date.now())) return state;
        if (state) cache.delete(entryKey);
        return PENDING;
    }

    function summary(items) {
        const result = { checked: 0, total: 0, available: 0, unavailable: 0, unknown: 0, pending: 0 };
        const seen = new Set();
        for (const item of Array.isArray(items) ? items : []) {
            const entryKey = key(item);
            if (seen.has(entryKey)) continue;
            seen.add(entryKey);
            result.total++;
            const status = get(item).status;
            result[status]++;
            if (status !== 'pending') result.checked++;
        }
        return result;
    }

    function makeState(status, reason, data) {
        const now = Date.now();
        const checked = Math.min(timestamp(data && data.checkedAt) || now, now);
        const state = {
            status,
            reason: String(reason || status).slice(0, 240),
            checkedAt: new Date(checked).toISOString(),
            expiresAt: checked + TTL[status]
        };
        if (data && data.scope === 'first_media_sample') state.scope = data.scope;
        for (const name of ['startupMs', 'sampleBytes', 'downloadMs', 'throughputKbps', 'width', 'height', 'bandwidth']) {
            const value = data && data[name];
            if (typeof value === 'number' && Number.isFinite(value) && value >= 0) state[name] = value;
        }
        return Object.freeze(state);
    }

    function isHls(value) {
        try {
            const url = new URL(value);
            return /^https?:$/.test(url.protocol) && /\.m3u8$/i.test(url.pathname);
        } catch (_) { return false; }
    }

    function episodeUrl(value) {
        const text = typeof value === 'string' ? value.trim() : '';
        if (/^https?:\/\//i.test(text)) return text;
        const separator = text.indexOf('$');
        return (separator >= 0 ? text.slice(separator + 1) : text).trim();
    }

    function directHls(item) {
        const groups = String(item && item.vod_play_url || '').split('$$$');
        for (const group of groups) {
            for (const episode of group.split('#')) {
                const url = episodeUrl(episode);
                if (isHls(url)) return url;
            }
        }
        return '';
    }

    function abortError() {
        const error = new Error('Check cancelled');
        error.name = 'AbortError';
        return error;
    }

    async function fetchJson(url, run) {
        if (run.controller.signal.aborted) throw abortError();
        const controller = new AbortController();
        let timer;
        let onAbort;
        const stop = new Promise((_, reject) => {
            onAbort = () => {
                controller.abort();
                reject(abortError());
            };
            run.controller.signal.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => {
                const error = new Error('Check timed out');
                error.name = 'TimeoutError';
                reject(error);
                controller.abort();
            }, REQUEST_TIMEOUT_MS);
        });
        try {
            // Race the whole response/body read, so a stalled JSON body also has a deadline.
            return await Promise.race([stop, (async () => {
                const response = await root.fetch(url, { signal: controller.signal, cache: 'no-store' });
                if (!response.ok) throw new Error(`http_${response.status}`);
                return await response.json();
            })()]);
        } finally {
            clearTimeout(timer);
            run.controller.signal.removeEventListener('abort', onAbort);
        }
    }

    async function resolveUrl(item, run) {
        const direct = directHls(item);
        if (direct) return { url: direct };
        const info = sourceInfo(item);
        if (!info.source || item.vod_id == null || item.vod_id === '') {
            return { state: makeState('unknown', 'missing_source_or_id') };
        }
        const params = new URLSearchParams({ id: String(item.vod_id), source: info.source });
        if (info.source === 'custom' || info.source.startsWith('custom_')) {
            if (!info.api) return { state: makeState('unknown', 'missing_custom_api') };
            params.set('source', 'custom');
            params.set('customApi', info.api);
            if (info.detail) params.set('customDetail', info.detail);
        }
        const data = await fetchJson(`/api/detail?${params}`, run);
        // Error responses from the existing detail adapter also contain episodes: [].
        // Only an explicitly successful detail result proves that no links were supplied.
        if (!data || Number(data.code) !== 200 || !Array.isArray(data.episodes)) {
            return { state: makeState('unknown', 'detail_unconfirmed') };
        }
        const urls = data.episodes.map(episodeUrl);
        const url = urls.find(isHls);
        if (url) return { url };
        const unconfirmedMedia = urls.some(value => {
            try {
                const candidate = new URL(value);
                // An extensionless/unsupported endpoint may still be playable. Only known
                // share/HTML pages and absent links prove that no direct link was supplied.
                return /^https?:$/.test(candidate.protocol) && !/\.html?$|(?:^|\/)share(?:\/|$)/i.test(candidate.pathname);
            }
            catch (_) { return false; }
        });
        return { state: makeState(unconfirmedMedia ? 'unknown' : 'unavailable', unconfirmedMedia ? 'unsupported_media_format' : 'no_playable_link') };
    }

    async function check(item, run) {
        try {
            const resolved = await resolveUrl(item, run);
            if (resolved.state) return resolved.state;
            let promise = run.urls.get(resolved.url);
            if (!promise) {
                promise = fetchJson(`/health?${new URLSearchParams({ url: resolved.url })}`, run).then(data => {
                    if (!data || !Object.hasOwn(TTL, data.status)) return makeState('unknown', 'invalid_health_response');
                    return makeState(data.status, data.reason, data);
                });
                run.urls.set(resolved.url, promise);
            }
            return await promise;
        } catch (error) {
            if (run.controller.signal.aborted) throw abortError();
            return makeState('unknown', error && error.name === 'TimeoutError' ? 'request_timeout' : 'request_failed');
        }
    }

    function call(callback, ...args) {
        try { if (typeof callback === 'function') callback(...args); }
        catch (_) { /* A renderer failure must not prevent the remaining checks. */ }
    }

    function start(items, options = {}) {
        if (activeRun) activeRun.controller.abort();
        const controller = new AbortController();
        currentStates = new Map();
        const run = { controller, urls: new Map(), states: currentStates };
        activeRun = run;
        const list = (Array.isArray(items) ? items : []).filter(item => item && typeof item === 'object');
        const groups = new Map();
        list.forEach(item => {
            const entryKey = key(item);
            if (!groups.has(entryKey)) groups.set(entryKey, []);
            groups.get(entryKey).push(item);
        });
        const onAbort = () => controller.abort();
        if (options.signal) {
            if (options.signal.aborted) controller.abort();
            else options.signal.addEventListener('abort', onAbort, { once: true });
        }
        function current() { return activeRun === run && !controller.signal.aborted; }
        function publish(group, state) {
            for (const item of group) {
                if (!current()) return;
                call(options.onUpdate, item, state);
            }
            if (current()) call(options.onProgress, summary(list));
        }
        // Begin in a microtask so callers can retain the promise/controller before callbacks.
        const promise = Promise.resolve().then(async () => {
            const jobs = [];
            for (const [entryKey, group] of groups) {
                if (!current()) break;
                const state = get(group[0]);
                if (state.status !== 'pending') {
                    run.states.set(entryKey, state);
                    publish(group, state);
                }
                else {
                    jobs.push([entryKey, group]);
                    pending.set(entryKey, run);
                }
            }
            if (current()) call(options.onProgress, summary(list));
            let cursor = 0;
            async function worker() {
                while (current() && cursor < jobs.length) {
                    const [entryKey, group] = jobs[cursor++];
                    let state;
                    try { state = await check(group[0], run); }
                    catch (_) { return; }
                    if (!current()) return;
                    run.states.set(entryKey, state);
                    cache.delete(entryKey);
                    cache.set(entryKey, state);
                    pending.delete(entryKey);
                    saveCache();
                    publish(group, state);
                }
            }
            await Promise.all(Array.from({ length: Math.min(3, jobs.length) }, worker));
            return { ...summary(list), cancelled: !current() };
        }).finally(() => {
            if (options.signal) options.signal.removeEventListener('abort', onAbort);
            for (const [entryKey, owner] of pending) {
                if (owner === run) pending.delete(entryKey);
            }
            if (activeRun === run) activeRun = null;
        });
        promise.controller = controller;
        promise.cancel = promise.abort = () => controller.abort();
        return promise;
    }

    function clearQuarantine() {
        const removed = new Set();
        for (const states of [cache, currentStates]) {
            for (const [entryKey, state] of states) {
                if (state.status === 'unavailable') {
                    states.delete(entryKey);
                    removed.add(entryKey);
                }
            }
        }
        saveCache();
        return removed.size;
    }

    function clearAll() {
        if (activeRun) activeRun.controller.abort();
        const count = new Set([...cache.keys(), ...currentStates.keys()]).size;
        cache.clear();
        currentStates.clear();
        pending.clear();
        try { root.localStorage.removeItem(STORAGE_KEY); } catch (_) { /* Storage is optional. */ }
        return count;
    }

    function fitRank(state) {
        if (!positive(state.bandwidth) || !positive(state.throughputKbps)) return 1;
        return state.throughputKbps * 1000 / state.bandwidth >= 1.3 ? 0 : 2;
    }

    function compare(a, b) {
        const left = get(a);
        const right = get(b);
        const rank = state => state.status === 'available' ? 0 : state.status === 'unavailable' ? 2 : 1;
        const statusOrder = rank(left) - rank(right);
        if (statusOrder) return statusOrder;
        if (left.status !== 'available' || right.status !== 'available') return 0;
        const supportOrder = fitRank(left) - fitRank(right);
        if (supportOrder) return supportOrder;
        const heightOrder = positive(right.height) - positive(left.height);
        if (heightOrder) return heightOrder;
        const speedOrder = positive(right.throughputKbps) - positive(left.throughputKbps);
        if (speedOrder) return speedOrder;
        const latency = state => typeof state.startupMs === 'number' && state.startupMs >= 0 ? state.startupMs : Infinity;
        const startupOrder = latency(left) - latency(right);
        return Number.isNaN(startupOrder) ? 0 : startupOrder;
    }

    function label(itemOrState) {
        const state = itemOrState && ['available', 'unavailable', 'unknown', 'pending'].includes(itemOrState.status)
            ? itemOrState : get(itemOrState);
        if (state.status === 'unavailable') return '链接已失效';
        if (state.status === 'unknown') return '暂未确认';
        if (state.status === 'pending') return '待检测';
        const parts = ['首片可读', positive(state.height) ? `${state.height}p` : '清晰度未标明'];
        if (positive(state.throughputKbps)) parts.push(`传输 ${(state.throughputKbps / 1000).toFixed(1)} Mb/s`);
        return parts.join(' · ');
    }

    root.ResourceHealth = Object.freeze({ get, start, key, summary, compare, label, clearQuarantine, clearAll });
})(window);
