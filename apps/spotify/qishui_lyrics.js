'use strict';
/*
 * Qishui Music （汽水音乐） word-timed lyrics, ported from Vitrine's Qishui.m.
 * Search only answers in signed LunaPC form (external signer service);
 * seo_track then returns word-timed lines in KRC shape. Title AND artist
 * must match (Traditional folded to Simplified). Any failure answers
 * { status:'none' } so the chain moves on to QQ.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { parseKrc } = require('./kugou_lyrics.js');
const { toSimplified } = require('./simplify.js');

const SIGNER_HOST = '103.236.75.83';
const SIGNER_PORT = 8899;
const SIGNER_TOKEN = 'b356ad402bc31ee9e5a99cfdbf41eaa39961a562251c3359';
const BUDGET_MS = 6000;

const formEncoded = (v) => encodeURIComponent(String(v))
    .replace(/%20/g, '+').replace(/[!'()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const stripped = (s) => String(s || '').replace(/\(.*\)/g, '').replace(/- .*/, '').trim();
const matchKey = (s) => toSimplified(String(s || '')).toLowerCase().replace(/[\s!-/:-@\[-`{-~，。、；：？！·…—「」『』《》〈〉【】（）［］｛｝“”‘’～￥]+/g, '');
const holds = (a, b) => !!b && a.indexOf(b) >= 0;

function identity(file, digits) {
    try {
        const saved = fs.readFileSync(file, 'utf8').trim();
        if (saved.length === digits && saved[0] !== '0' && /^\d+$/.test(saved)) return saved;
    } catch (_) {}
    let made = String(1 + Math.floor(Math.random() * 8));
    while (made.length < digits) made += Math.floor(Math.random() * 10);
    try { fs.writeFileSync(file, made); } catch (_) {}
    return made;
}

class QishuiLyrics {
    constructor(dataDir, httpClient, log) {
        this.http = httpClient;    // UplinkHttp (host allowlist)
        this.log = log || console;
        this.deviceId = identity(path.join(dataDir, 'qishui-device.txt'), 16);
        this.installId = identity(path.join(dataDir, 'qishui-install.txt'), 15);
        this.blockedUntil = 0;
        this.memory = new Map();
    }

    _searchUrl(keyword) {
        const q = [['ac', 'wifi'], ['aid', '386088'], ['app_name', 'luna_pc'], ['build_mode', 'master'],
            ['cdid', ''], ['channel', 'official'], ['count', '20'], ['cursor', '0'],
            ['device_id', this.deviceId], ['device_platform', 'windows'], ['device_type', 'Windows'],
            ['fp', this.deviceId], ['geo_region', 'cn'], ['iid', this.installId], ['network_carrier', ''],
            ['os_region', 'cn'], ['os_version', 'Windows 11'], ['q', keyword], ['region', 'cn'],
            ['resolution', ''], ['sim_region', ''], ['tz_name', 'Asia/Shanghai'],
            ['version_code', '30030000'], ['version_name', '3.3.0']];
        return 'https://api.qishui.com/luna/pc/search/track?' +
            q.map((p) => formEncoded(p[0]) + '=' + formEncoded(p[1])).join('&');
    }

    _sign(url, headers) {
        const body = JSON.stringify({ url, method: 'GET', body: '', headers, ts_ms: Date.now() });
        return new Promise((resolve, reject) => {
            const req = http.request({ host: SIGNER_HOST, port: SIGNER_PORT, path: '/sign',
                method: 'POST', timeout: 3000,
                headers: { 'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    Authorization: 'Bearer ' + SIGNER_TOKEN } }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    try {
                        const root = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                        const merged = {};
                        Object.keys(root).forEach((k) => { merged[k.toLowerCase()] = root[k]; });
                        if (root.headers) Object.keys(root.headers)
                            .forEach((k) => { merged[k.toLowerCase()] = root.headers[k]; });
                        if (!merged['x-helios'] || !merged['x-medusa'])
                            return reject(new Error('signer missing headers'));
                        resolve({ headers: { 'X-Helios': merged['x-helios'], 'X-Medusa': merged['x-medusa'] },
                            msToken: root.ms_token, aBogus: root.a_bogus });
                    } catch (e) { reject(e); }
                });
            });
            req.on('timeout', () => req.destroy(new Error('signer timeout')));
            req.on('error', reject);
            req.write(body); req.end();
        });
    }

    async _search(keyword) {
        const headers = { 'User-Agent': 'LunaPC/3.3.0(359450208)',
            'x-luna-background-type': 'foreground', 'x-luna-is-background-req': '0',
            'x-luna-is-local-user': '1' };
        const url = this._searchUrl(keyword);
        const sig = await this._sign(url, headers);
        let pathQ = url.slice('https://api.qishui.com'.length);
        if (sig.msToken) pathQ += '&msToken=' + formEncoded(sig.msToken);
        if (sig.aBogus) pathQ += '&a_bogus=' + formEncoded(sig.aBogus);
        const res = await this.http.request({ method: 'GET', host: 'api.qishui.com',
            path: pathQ, headers: Object.assign({}, headers, sig.headers), timeoutMs: 8000 });
        if (!res.body) { this.blockedUntil = Date.now() + 600000; return []; }
        let root;
        try { root = JSON.parse(res.body); } catch (_) { return []; }
        if (!root || Number(root.status_code) !== 0) return [];
        const groups = root.result_groups || root.resultGroups || [];
        const tracks = [];
        for (const group of groups) {
            for (const item of (group && group.data) || []) {
                const track = (item.entity && item.entity.track) || item.track;
                if (!track || !track.name || track.id === undefined) continue;
                const artists = (track.artists || [])
                    .map((a) => (a && a.name) || a).filter(Boolean);
                tracks.push({ id: String(track.id), name: track.name,
                    artists: artists.join('、') || track.artist || '' });
            }
        }
        return tracks;
    }

    _bestMatch(tracks, title, artist) {
        const wantTitle = matchKey(stripped(title));
        const singers = String(artist || '').split(/[,、/&]/)
            .map((s) => matchKey(stripped(s))).filter(Boolean);
        const wantFull = matchKey(artist);
        for (const track of tracks) {
            const name = matchKey(track.name), credited = matchKey(track.artists);
            const titleFits = holds(name, wantTitle) || holds(wantTitle, name);
            const artistFits = holds(credited, wantFull) ||
                singers.some((s) => holds(credited, s) || holds(s, credited));
            if (titleFits && artistFits) return track;
        }
        return null;
    }

    async _fetch(track) {
        if (Date.now() < this.blockedUntil) return { status: 'none', lines: [], source: 'qishui' };
        const title = stripped(track.title), lead = stripped(String(track.artist || '').split(',')[0]);
        if (!title || !lead) return { status: 'none', lines: [], source: 'qishui' };
        const forms = [title + ' ' + lead, toSimplified(title) + ' ' + toSimplified(lead), title];
        const deadline = Date.now() + BUDGET_MS;
        for (const keyword of [...new Set(forms)]) {
            if (Date.now() > deadline) break;
            const tracks = await this._search(keyword);
            const hit = this._bestMatch(tracks, track.title, track.artist);
            if (!hit) continue;
            const res = await this.http.request({ method: 'GET', host: 'beta-luna.douyin.com',
                path: '/luna/h5/seo_track?track_id=' + encodeURIComponent(hit.id) + '&device_platform=web',
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
                    'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
                    Accept: 'application/json' }, timeoutMs: 8000 });
            let root;
            try { root = JSON.parse(res.body); } catch (_) { continue; }
            const content = root && root.lyric && root.lyric.content;
            if (!content || Number(root.status_code) !== 0) continue;
            const lines = parseKrc(content)
                .map((l) => ({ t: l.t, text: toSimplified(l.text),
                    words: (l.words || []).map((w) => ({ t: w.t, d: w.d, text: toSimplified(w.text) })) }));
            if (lines.length) return { status: 'synced', lines, source: 'qishui' };
        }
        return { status: 'none', lines: [], source: 'qishui' };
    }

    get(track) {
        const key = track.id || (track.title + '\n' + track.artist);
        if (this.memory.has(key)) return Promise.resolve(this.memory.get(key));
        return this._fetch(track).then((res) => {
            this.memory.set(key, res);
            if (this.memory.size > 40) this.memory.delete(this.memory.keys().next().value);
            return res;
        }, (e) => {
            this.log.warn('[lyrics] qishui: ' + (e.message || e));
            return { status: 'none', lines: [], source: 'qishui' };
        });
    }
}

module.exports = { QishuiLyrics };
