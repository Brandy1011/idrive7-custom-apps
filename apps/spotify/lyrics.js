'use strict';
/*
 * Lyrics chain for the Spotify app (brandy/mods), same order as Vitrine:
 * Qishui -> QQ -> NetEase -> Kugou -> Bini/Apple, all word-timed where
 * the source has word timing, Traditional folded to Simplified.
 * Word-timed results win: a line-only answer is held while later
 * sources still get their chance. Bini/Apple is the last fallback
 * (Chinese Apple lyrics are usually line-timed only).
 */
const { UplinkHttp } = require('./uplink_http.js');
const { QishuiLyrics } = require('./qishui_lyrics.js');
const { QqLyrics } = require('./qq_lyrics.js');
const { NetEaseLyrics } = require('./netease_lyrics.js');
const { KugouLyrics } = require('./kugou_lyrics.js');
const { BiniLyrics } = require('./bini_lyrics.js');
const { toSimplified } = require('./simplify.js');

const NAMES = { qishui: '汽水', qq: 'QQ', 'qq-lrc': 'QQ', 'qq-qrc': 'QQ', netease: '网易云', 'netease-yrc': '网易云', 'netease-lrc': '网易云', kugou: '酷狗',
    'kugou-krc': '酷狗', 'kugou-lrc': '酷狗', bini: '苹果', 'bini-word': '苹果', 'bini-line': '苹果' };

class LyricsChain {
    constructor(ctx) {
        this.log = ctx.log || console;
        const http = new UplinkHttp(ctx.dataDir, this.log);
        this.sources = [
            new QishuiLyrics(ctx.dataDir, http, this.log),
            new QqLyrics(ctx.dataDir, http, this.log),
            new NetEaseLyrics(ctx.dataDir, http, this.log),
            new KugouLyrics(ctx.dataDir, http, this.log),
            new BiniLyrics(ctx.dataDir, http, this.log),
        ];
        this.trackKey = '';
        this.lines = [];
        this.source = '';
        this.state = 'idle';     // idle | loading | synced | none
        this._gen = 0;
        this._noneAt = 0;
    }

    clear() {
        this._gen++;
        this.trackKey = '';
        this.lines = [];
        this.source = '';
        this.state = 'idle';
        this._noneAt = 0;
    }

    /** Ask for a track's lyrics (no-op when already asked). */
    want(track) {
        if (!track || !track.title) return;
        const key = track.id || (track.title + '\n' + track.artist);
        // a miss (network down, source hiccup) is retried, not remembered for the whole drive
        if (key === this.trackKey && !(this.state === 'none' && Date.now() - this._noneAt > 60000)) return;
        this.trackKey = key;
        this.lines = [];
        this.source = '';
        this.state = 'loading';
        const gen = ++this._gen;
        const query = { id: track.id, title: track.title, artist: track.artist,
            durationMs: track.durationMs };
        (async () => {
            let held = null;
            for (const src of this.sources) {
                if (gen !== this._gen) return;
                let res = null;
                try { res = await src.get(query); }
                catch (e) { this.log.warn('[lyrics] ' + (e.message || e)); }
                if (gen !== this._gen) return;
                if (res && res.status === 'synced' && res.lines && res.lines.length) {
                    const wordTimed = res.lines.some((l) => l.words && l.words.length);
                    if (wordTimed) { held = res; break; }
                    if (!held) held = res;
                }
            }
            if (gen !== this._gen) return;
            if (held) {
                // sources are not all tidy: drop junk times, sort lines and words,
                // or at() stops at the first out-of-order line and lyrics freeze
                this.lines = held.lines
                    .filter((l) => l && isFinite(l.t) && l.t >= 0 && l.text)
                    .map((l) => ({ t: l.t, text: toSimplified(l.text),
                        words: (Array.isArray(l.words) ? l.words.slice(0, 200) : []).filter((w) => w && isFinite(w.t) && w.text)
                            .map((w) => ({ t: w.t, d: w.d || 0, text: toSimplified(w.text) }))
                            .sort((a, b) => a.t - b.t) }))
                    .sort((a, b) => a.t - b.t);
                this.source = NAMES[held.source] || held.source || '';
                this.state = this.lines.length ? 'synced' : 'none';
                if (!this.lines.length) this._noneAt = Date.now();
            } else {
                this.state = 'none';
                this._noneAt = Date.now();
            }
        })().catch(() => { if (gen === this._gen) { this.state = 'none'; this._noneAt = Date.now(); } });
    }

    /** Current and next line at positionMs, with word progress. */
    at(positionMs) {
        if (!this.lines.length) return null;
        let idx = -1;
        for (let i = 0; i < this.lines.length; i++) {
            if (this.lines[i].t <= positionMs) idx = i; else break;
        }
        if (idx < 0) return { index: -1, current: null, next: this.lines[0], wordIndex: -1 };
        const current = this.lines[idx];
        let wordIndex = -1;
        if (current.words) {
            for (let i = 0; i < current.words.length; i++) {
                if (current.words[i].t <= positionMs) wordIndex = i; else break;
            }
        }
        return { index: idx, current, next: this.lines[idx + 1] || null, wordIndex };
    }
}

module.exports = { LyricsChain };
