'use strict';
/*
 * Lossless-first engine for the Spotify app (brandy/mods).
 *
 * A tapped Spotify track is first resolved against Kugou/Kuwo/Migu for a
 * true FLAC (byte-verified in sources.js), downloaded to the cache and
 * played inside the head unit through BMW's MediaPlayer (player.js) -
 * no wireless CarPlay AAC re-encode in the path. When no true FLAC is
 * found the caller falls back to the original Spotify Connect playback.
 * Ported from online_lossless 0.1.104 (same sources/player/uplink).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Uplink } = require('./uplink');
const { Sources, matchKey, fits } = require('./sources');
const { Player } = require('./player');

const CACHE_CAP = 768 * 1024 * 1024;

class LosslessEngine {
    constructor(ctx) {
        this.ctx = ctx;
        this.log = ctx.log || console;
        this.cacheDir = path.join(ctx.dataDir, 'lossless-cache');
        try { fs.mkdirSync(this.cacheDir, { recursive: true }); } catch (_) {}
        this.uplink = new Uplink(ctx.dataDir, this.log);
        this.sources = new Sources(this.uplink, ctx.dataDir, this.log);
        this.player = new Player(ctx.signals, this.log);
        this.indexFile = path.join(this.cacheDir, 'index.json');
        this.index = [];
        try { this.index = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')) || []; } catch (_) {}
        if (!Array.isArray(this.index)) this.index = [];
        this.status = '';        // screen line: searching / downloading x% / FLAC source
        this.busy = false;
        this._gen = 0;           // a newer tap cancels an older resolve
        this._prefetching = false;
        this.onEnded = null;     // set by api.js: advance the queue
        this.player.onEnded = (err) => { if (this.onEnded) this.onEnded(err); };
    }

    key(track) { return matchKey(track.title) + '|' + matchKey(track.artist); }

    cacheFind(track) {
        const hit = this.index.find((e) => e.key === this.key(track));
        if (hit && fs.existsSync(path.join(this.cacheDir, hit.file))) return hit;
        return null;
    }

    cacheAdd(track, file, info, duration) {
        this.index = this.index.filter((e) => e.key !== this.key(track));
        this.index.push({ key: this.key(track), title: track.title, artist: track.artist,
            duration, file: path.basename(file), bytes: info.bytes,
            source: info.source, bits: info.bits, rate: info.rate, at: Date.now() });
        let total = this.index.reduce((n, e) => n + (e.bytes || 0), 0);
        this.index.sort((a, b) => a.at - b.at);
        while (total > CACHE_CAP && this.index.length > 1) {
            const victim = this.index[0];
            total -= victim.bytes || 0;
            try { fs.unlinkSync(path.join(this.cacheDir, victim.file)); } catch (_) {}
            this.index.shift();
        }
        try { fs.writeFileSync(this.indexFile, JSON.stringify(this.index)); } catch (_) {}
    }

    /** Spotify track -> true-FLAC candidate (strict title+artist+duration), or null. */
    async resolve(track) {
        const duration = Math.round((track.durationMs || 0) / 1000);
        const found = await this.sources.search(track.title + ' ' + track.artist);
        return found.find((c) => fits(c, track.title, track.artist, duration)) || null;
    }

    /** Download (or reuse cache) and return the cache entry. Throws when no true FLAC. */
    async fetch(track, gen) {
        const hit = this.cacheFind(track);
        if (hit) return hit;
        this.status = '正在找无损…';
        const cand = await this.resolve(track);
        if (!cand) throw new Error('没有无损');
        if (gen !== undefined && gen !== this._gen) throw new Error('已取消');
        const file = path.join(this.cacheDir,
            crypto.createHash('md5').update(this.key(track)).digest('hex') + '.flac');
        const info = await this.sources.download(cand, file, (source, got, total) => {
            this.status = '下载无损 ' + source + ' ' +
                (total ? Math.floor(got * 100 / total) + '%' : Math.round(got / 1048576) + 'MB');
        });
        this.cacheAdd(track, file, info, cand.duration);
        return this.cacheFind(track);
    }

    /**
     * Try lossless playback of a Spotify track.
     * Resolves true when the FLAC is playing in the car, false when there is
     * no true FLAC (caller falls back to Connect). A newer tap supersedes.
     */
    async play(track) {
        const gen = ++this._gen;
        this.busy = true;
        try {
            const hit = await this.fetch(track, gen);
            if (gen !== this._gen) return false;
            this.status = 'FLAC 无损 · ' + (hit.source || '');
            await this.player.play(path.join(this.cacheDir, hit.file),
                hit.duration || Math.round((track.durationMs || 0) / 1000));
            return gen === this._gen;
        } catch (e) {
            if (gen === this._gen) this.log.info('[lossless] ' + track.title + ': ' + (e.message || e));
            if (gen !== this._gen) return false;
            this.status = '';
            return false;
        } finally {
            if (gen === this._gen) this.busy = false;
        }
    }

    /** Pre-download the next track's FLAC while this one plays (best effort). */
    async prefetch(track) {
        if (!track || this._prefetching || this.cacheFind(track)) return;
        this._prefetching = true;
        try { await this.fetch(track); } catch (_) {} finally { this._prefetching = false; }
    }

    get playing() { return this.player.playing; }
    get paused() { return this.player.paused; }
    get active() { return !!(this.player.current); }
    positionMs() { return Math.round(this.player.positionSec() * 1000); }
    pause() { return this.player.pause(); }
    resume() { return this.player.resume(); }
    async stop() {
        this._gen++;
        this.status = '';
        await this.player.stop(true);
    }
}

module.exports = { LosslessEngine };
