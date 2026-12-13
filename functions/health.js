// Bounded, read-only HLS sampling. This is a startup check, not a full-playback guarantee.
// Temporary failures must remain unknown so a single slow/blocked request cannot hide a source.
const REQUEST_TIMEOUT_MS = 3500;
const TOTAL_TIMEOUT_MS = 12000;
const MAX_REDIRECTS = 3;
const MAX_PLAYLIST_DEPTH = 4;
const MAX_REQUESTS = 20;
const MAX_PLAYLIST_BYTES = 256 * 1024;
const MAX_SAMPLE_BYTES = 64 * 1024;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

class ProbeError extends Error {
    constructor(status, reason, resource, httpStatus) {
        super(reason);
        Object.assign(this, { status, reason, resource, httpStatus });
    }
}

function fail(status, reason, resource, httpStatus) {
    throw new ProbeError(status, reason, resource, httpStatus);
}

function isPublicHost(host) {
    host = host.toLowerCase().replace(/\.$/, '');
    if (!host || host === 'localhost' || !host.includes('.') && !host.includes(':')) return false;
    if (/(^|\.)(localhost|local|internal|lan|home|test|invalid|example)$/.test(host)) return false;
    // URL normalizes integer, hexadecimal and octal IPv4 spellings before this check.
    if (/^\d+(\.\d+){3}$/.test(host)) {
        const [a, b, c] = host.split('.').map(Number);
        return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
            a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 ||
            a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0 || b === 88 && c === 99) ||
            a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) ||
            a === 203 && b === 0 && c === 113);
    }
    if (host.includes(':')) {
        const address = host.replace(/^\[|\]$/g, '');
        const first = parseInt(address.split(':')[0], 16);
        // Only global-unicast IPv6; excludes loopback, ULA, link-local, multicast and IPv4 mappings.
        return first >= 0x2000 && first <= 0x3fff && !/^2001:(?:db8|[0-9a-f]{1,2})(?::|$)/i.test(address);
    }
    return true;
}

function safeUrl(value, base) {
    if (/\{\$[^}]+\}/.test(String(value))) fail('unknown', 'unsupported_playlist_variables');
    let url;
    try { url = new URL(value, base); } catch { fail('unknown', 'invalid_url'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !isPublicHost(url.hostname)) {
        fail('unknown', 'unsafe_url');
    }
    url.hash = '';
    return url;
}

function cancelBody(body) {
    if (body) {
        try { Promise.resolve(body.cancel()).catch(() => {}); } catch { /* already locked/closed */ }
    }
}

async function readLimited(response, limit, onFirstByte, signal) {
    if (!response.body) return { bytes: new Uint8Array(), complete: true };
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    let complete = false;
    const cancel = () => {
        // This also releases an outstanding reader.read() when an upstream ignores fetch abort.
        try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* already closed */ }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
        while (length < limit) {
            const { done, value } = await reader.read();
            if (done) { complete = true; break; }
            if (!value || !value.length) continue;
            if (length === 0 && onFirstByte) onFirstByte();
            const chunk = value.subarray(0, limit - length);
            chunks.push(chunk);
            length += chunk.length;
        }
    } finally {
        // Do not await an uncooperative upstream cancel; the fetch signal is also aborted below.
        signal?.removeEventListener('abort', cancel);
        cancel();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return { bytes, complete };
}

async function getResource(input, resource, state, options = {}) {
    let target = safeUrl(input);
    const controller = new AbortController();
    const remaining = state.deadline - Date.now();
    if (remaining <= 0) fail('unknown', 'timeout', resource);
    const startedAt = Date.now();
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new ProbeError('unknown', 'timeout', resource));
        }, Math.min(REQUEST_TIMEOUT_MS, remaining));
    });
    const operation = (async () => {
        const visited = new Set();
        for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
            if (visited.has(target.href)) fail('unknown', 'redirect_loop', resource);
            visited.add(target.href);
            if (state.requests >= MAX_REQUESTS) fail('unknown', 'request_limit', resource);
            state.requests++;
            const headers = new Headers({
                'User-Agent': USER_AGENT,
                'Referer': `${target.origin}/`,
                'Accept': resource === 'playlist' ? 'application/vnd.apple.mpegurl, application/x-mpegURL, */*' : '*/*'
            });
            if (options.range) headers.set('Range', `bytes=${options.range.start}-${options.range.end}`);
            // Manual redirects are essential: validate every destination, including relative redirects.
            const response = await fetch(target.href, {
                method: 'GET', headers, redirect: 'manual', signal: controller.signal
            });
            if (controller.signal.aborted) { cancelBody(response.body); fail('unknown', 'timeout', resource); }
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                cancelBody(response.body);
                const location = response.headers.get('Location');
                if (!location) fail('unknown', 'redirect_without_location', resource, response.status);
                if (redirects === MAX_REDIRECTS) fail('unknown', 'redirect_limit', resource);
                target = safeUrl(location, target.href);
                continue;
            }
            if (!response.ok) {
                cancelBody(response.body);
                if (response.status === 404 || response.status === 410) fail('unavailable', 'http_not_found', resource, response.status);
                fail('unknown', 'http_error', resource, response.status);
            }
            if (options.range && options.range.start > 0 && response.status !== 206) {
                cancelBody(response.body);
                fail('unknown', 'range_not_honored', resource, response.status);
            }
            if (response.status === 206) {
                const contentRange = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(response.headers.get('Content-Range') || '');
                if (!options.range || !contentRange || Number(contentRange[1]) !== options.range.start) {
                    cancelBody(response.body);
                    fail('unknown', 'invalid_range_response', resource, response.status);
                }
            }
            let firstByteAt = null;
            const result = await readLimited(response, options.limit || MAX_PLAYLIST_BYTES, () => { firstByteAt = Date.now(); }, controller.signal);
            if (controller.signal.aborted) fail('unknown', 'timeout', resource);
            return { ...result, url: target.href, contentType: response.headers.get('Content-Type') || '',
                httpStatus: response.status, firstByteAt, elapsedMs: Math.max(1, Date.now() - startedAt) };
        }
    })();
    try {
        return await Promise.race([operation, timeout]);
    } catch (error) {
        if (error instanceof ProbeError) throw error;
        fail('unknown', controller.signal.aborted ? 'timeout' : 'network_error', resource);
    } finally {
        clearTimeout(timer);
        controller.abort();
    }
}

function attributes(line) {
    const result = {};
    const text = line.slice(line.indexOf(':') + 1);
    const pattern = /([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))(?:,|$)/g;
    let match;
    while ((match = pattern.exec(text))) result[match[1]] = match[2] === undefined ? match[3].trim() : match[2];
    return result;
}

function byteRange(value, resource) {
    if (!value) return { start: 0, end: MAX_SAMPLE_BYTES - 1 };
    const match = /^(\d+)@(\d+)$/.exec(value);
    // An omitted offset depends on a previous range; do not sample the wrong bytes or hide a valid source.
    if (!match) fail('unknown', 'unsupported_byte_range', resource);
    const length = Number(match[1]);
    const start = Number(match[2]);
    if (!Number.isSafeInteger(length) || !Number.isSafeInteger(start) || length < 1 || !Number.isSafeInteger(start + length)) {
        fail('unavailable', 'invalid_byte_range', resource);
    }
    return { start, end: start + Math.min(length, MAX_SAMPLE_BYTES) - 1 };
}

function htmlOrErrorText(bytes, contentType) {
    const prefix = new TextDecoder().decode(bytes.subarray(0, 1024)).replace(/^\uFEFF/, '').trimStart();
    return /^<(?:!doctype\s+html|html(?:\s|>)|head(?:\s|>)|body(?:\s|>))/i.test(prefix) ||
        /^<\?xml[^>]*>\s*<(?:Error|ErrorResponse)\b/i.test(prefix) ||
        /^(?:Access Denied|Forbidden|Not Found|404 Not Found)\s*$/i.test(prefix) ||
        /text\/html/i.test(contentType) && /^</.test(prefix);
}

function looksLikeMedia(bytes) {
    const ascii = (start, end) => String.fromCharCode(...bytes.subarray(start, end));
    if (bytes.length >= 188 && bytes[0] === 0x47 && (bytes.length < 189 || bytes[188] === 0x47)) return true; // MPEG-TS
    if (bytes.length >= 8 && ['ftyp', 'styp', 'moof', 'moov', 'sidx', 'mdat', 'free', 'skip', 'emsg', 'prft'].includes(ascii(4, 8))) return true;
    if (ascii(0, 3) === 'ID3' || ascii(0, 4) === 'OggS' || ascii(0, 4) === 'fLaC') return true;
    if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return true; // ADTS / MPEG audio
    if (bytes[0] === 0x0b && bytes[1] === 0x77) return true; // AC-3 / E-AC-3
    return false;
}

function selectedEncryption(keys) {
    if (!keys.size) return null;
    const key = keys.get('identity');
    if (!key || !['AES-128', 'SAMPLE-AES'].includes(key.METHOD)) fail('unknown', 'unsupported_encryption', 'key');
    if (!key.URI) fail('unavailable', 'missing_key_uri', 'key');
    return key;
}

async function checkKey(key, base, state) {
    if (!key) return;
    const url = safeUrl(key.URI, base).href;
    if (state.keys.has(url)) return;
    const result = await getResource(url, 'key', state, { range: { start: 0, end: 16 }, limit: 17 });
    if (htmlOrErrorText(result.bytes, result.contentType)) fail('unavailable', 'invalid_key', 'key');
    if (result.bytes.length !== 16) fail('unavailable', 'invalid_key_length', 'key');
    state.keys.add(url);
}

function parsePlaylist(text) {
    const lines = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines[0] !== '#EXTM3U') fail('unavailable', 'not_hls', 'playlist');
    // Mirror proxy.processMasterPlaylist exactly: highest BANDWIDTH, last on ties,
    // no fallback to another quality after a failed request. The player uses this flattened path.
    if (text.includes('#EXT-X-STREAM-INF') || text.includes('#EXT-X-MEDIA:')) {
        const rawLines = text.split('\n');
        let highestBandwidth = -1;
        let variant = null;
        for (let i = 0; i < rawLines.length; i++) {
            if (!rawLines[i].startsWith('#EXT-X-STREAM-INF')) continue;
            const bandwidthMatch = rawLines[i].match(/BANDWIDTH=(\d+)/);
            const currentBandwidth = bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : 0;
            const info = attributes(rawLines[i]);
            let uri = '';
            for (let j = i + 1; j < rawLines.length; j++) {
                const line = rawLines[j].trim();
                if (line && !line.startsWith('#')) { uri = line; i = j; break; }
            }
            if (uri && currentBandwidth >= highestBandwidth) {
                highestBandwidth = currentBandwidth;
                const resolution = /^(\d+)x(\d+)$/.exec(info.RESOLUTION || '');
                variant = { uri,
                    width: resolution ? Number(resolution[1]) : null, height: resolution ? Number(resolution[2]) : null,
                    bandwidth: bandwidthMatch ? currentBandwidth : null };
            }
        }
        if (!variant) {
            for (const rawLine of rawLines) {
                const line = rawLine.trim();
                if (line && !line.startsWith('#') && (line.endsWith('.m3u8') || line.includes('.m3u8?'))) {
                    variant = { uri: line, width: null, height: null, bandwidth: null };
                    break;
                }
            }
        }
        const externalAudio = lines.some(line => {
            if (!line.startsWith('#EXT-X-MEDIA:')) return false;
            const audio = attributes(line);
            return audio.TYPE === 'AUDIO' && Boolean(audio.URI);
        });
        if (variant) return { variant, externalAudio };
        if (externalAudio) fail('unknown', 'unsupported_external_audio', 'playlist');
    }
    let pendingDuration = false;
    let pendingRange = null;
    let gap = false;
    let map = null;
    const keys = new Map();
    let firstSegment = null;
    let sawUri = false;
    for (const line of lines.slice(1)) {
        if (line.startsWith('#EXTINF:')) {
            const duration = /^#EXTINF:(\d+(?:\.\d+)?)(?:,|$)/.exec(line);
            if (!duration || !Number.isFinite(Number(duration[1])) || Number(duration[1]) <= 0) fail('unavailable', 'invalid_segment_duration', 'playlist');
            pendingDuration = true;
        }
        else if (line.startsWith('#EXT-X-BYTERANGE:')) pendingRange = line.slice(line.indexOf(':') + 1);
        else if (line === '#EXT-X-GAP') gap = true;
        else if (line.startsWith('#EXT-X-KEY:')) {
            const key = attributes(line);
            if (key.METHOD === 'NONE') keys.clear();
            else keys.set(key.KEYFORMAT || 'identity', key);
        } else if (line.startsWith('#EXT-X-MAP:')) map = { ...attributes(line), keys: new Map(keys) };
        else if (!line.startsWith('#')) {
            sawUri = true;
            if (pendingDuration && !gap && !firstSegment) {
                firstSegment = { uri: line, range: pendingRange, keys: new Map(keys), map };
            }
            pendingDuration = false;
            pendingRange = null;
            gap = false;
        }
    }
    if (firstSegment) return { segment: firstSegment };
    if (sawUri || lines.some(line => line.startsWith('#EXT-X-STREAM-INF'))) fail('unavailable', 'invalid_playlist', 'playlist');
    if (lines.some(line => line.startsWith('#EXT-X-PART:') || line.startsWith('#EXT-X-TARGETDURATION:')) && !lines.includes('#EXT-X-ENDLIST')) {
        fail('unknown', 'live_playlist_not_ready', 'playlist');
    }
    fail('unavailable', 'empty_playlist', 'playlist');
}

async function checkPlaylist(input, state, depth = 0, ancestors = new Set()) {
    const url = safeUrl(input).href;
    if (depth >= MAX_PLAYLIST_DEPTH) fail('unknown', 'playlist_depth_limit', 'playlist');
    if (ancestors.has(url)) fail('unknown', 'playlist_cycle', 'playlist');
    const chain = new Set(ancestors);
    chain.add(url);
    const result = await getResource(url, 'playlist', state, { limit: MAX_PLAYLIST_BYTES + 1 });
    if (result.bytes.length > MAX_PLAYLIST_BYTES) fail('unknown', 'playlist_too_large', 'playlist');
    if (chain.has(result.url) && result.url !== url) fail('unknown', 'playlist_cycle', 'playlist');
    chain.add(result.url);
    const playlist = parsePlaylist(new TextDecoder().decode(result.bytes));
    if (playlist.variant) {
        const variant = playlist.variant;
        const sample = await checkPlaylist(safeUrl(variant.uri, result.url).href, state, depth + 1, chain);
        // Proxy flattening drops EXT-X-MEDIA associations. A separate audio route cannot establish
        // playback through that proxy, even when video and audio URLs individually respond.
        if (playlist.externalAudio) fail('unknown', 'unsupported_external_audio', 'playlist');
        return { ...sample, width: sample.width ?? variant.width, height: sample.height ?? variant.height,
            bandwidth: sample.bandwidth ?? variant.bandwidth };
    }
    const segment = playlist.segment;
    const key = selectedEncryption(segment.keys);
    await checkKey(key, result.url, state);
    if (segment.map) {
        if (!segment.map.URI) fail('unavailable', 'missing_map_uri', 'map');
        const mapKey = selectedEncryption(segment.map.keys);
        if (mapKey?.METHOD === 'AES-128' && !mapKey.IV) fail('unavailable', 'missing_map_iv', 'map');
        await checkKey(mapKey, result.url, state);
        const init = await getResource(safeUrl(segment.map.URI, result.url).href, 'map', state, {
            range: byteRange(segment.map.BYTERANGE, 'map'), limit: MAX_SAMPLE_BYTES
        });
        if (!init.bytes.length || htmlOrErrorText(init.bytes, init.contentType)) fail('unavailable', 'invalid_map', 'map');
        if (mapKey?.METHOD !== 'AES-128' && !looksLikeMedia(init.bytes)) fail('unknown', 'unrecognized_map_bytes', 'map');
    }
    const sample = await getResource(safeUrl(segment.uri, result.url).href, 'segment', state, {
        range: byteRange(segment.range, 'segment'), limit: MAX_SAMPLE_BYTES
    });
    if (!sample.bytes.length) fail('unavailable', 'empty_segment', 'segment');
    if (htmlOrErrorText(sample.bytes, sample.contentType)) fail('unavailable', 'segment_is_error_page', 'segment');
    if (key?.METHOD === 'AES-128') {
        if (sample.bytes.length < 16) fail('unknown', 'encrypted_sample_too_short', 'segment');
    } else if (!looksLikeMedia(sample.bytes)) {
        // Unknown binary containers and unusual byteranges must not be mistaken for permanent failures.
        fail('unknown', 'unrecognized_media_bytes', 'segment');
    }
    return { startupMs: Math.max(1, sample.firstByteAt - state.startedAt), sampleBytes: sample.bytes.length,
        downloadMs: sample.elapsedMs, throughputKbps: Math.round(sample.bytes.length * 8 / sample.elapsedMs * 100) / 100,
        width: null, height: null, bandwidth: null };
}

function json(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: {
        'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'X-Content-Type-Options': 'nosniff'
    } });
}

export async function onRequest({ request }) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
        'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS'
    } });
    const base = { status: 'unknown', reason: 'invalid_url', checkedAt: new Date().toISOString(),
        scope: 'first_media_sample', startupMs: null, sampleBytes: 0, downloadMs: null, throughputKbps: null,
        width: null, height: null, bandwidth: null, checkedResources: 0 };
    if (request.method !== 'GET') return json({ ...base, reason: 'method_not_allowed' }, 405);
    const value = new URL(request.url).searchParams.get('url');
    let target;
    try { if (!value) return json(base, 400); target = safeUrl(value); }
    catch (error) { return json({ ...base, reason: error.reason || 'invalid_url' }, 400); }
    const startedAt = Date.now();
    const state = { startedAt, deadline: startedAt + TOTAL_TIMEOUT_MS, requests: 0, keys: new Set() };
    try {
        const sample = await checkPlaylist(target.href, state);
        return json({ ...base, ...sample, status: 'available', reason: 'sample_verified', checkedResources: state.requests });
    } catch (error) {
        return json({ ...base, status: error instanceof ProbeError ? error.status : 'unknown',
            reason: error instanceof ProbeError ? error.reason : 'network_error', checkedResources: state.requests,
            ...(error.resource ? { resource: error.resource } : {}), ...(error.httpStatus ? { httpStatus: error.httpStatus } : {}) });
    }
}
