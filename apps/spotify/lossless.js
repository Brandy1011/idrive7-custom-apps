'use strict';
/*
 * Lossless-first engine for the Spotify app (brandy/mods).
 *
 * A tapped Spotify track is first resolved against Kugou/Kuwo/Migu for a
 * true FLAC (byte-verified in sources.js), downloaded to the cache and
 * played inside the head unit through BMW's MediaPlayer (player.js) -
 * no wireless CarPlay AAC re-encode in the path. When no true FLAC is
 * found, ordinary quality from the same domestic sources plays in the
 * car next; only when that fails too does the caller fall back to the
 * original Spotify Connect playback (which needs Premium).
 * Ported from online_lossless 0.1.104 (same sources/player/uplink).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Uplink, createCancelToken } = require('./uplink');
const { Sources, matchKey, fits, verifyFlacFile, verifyFlacTail, verifyLossyFile } = require('./sources');
const { Player } = require('./player');

const CACHE_CAP = 768 * 1024 * 1024;

class LosslessEngine {
    constructor(ctx) {
        this.ctx = ctx;
        this.log = ctx.log || console;
        this.cacheDir = path.join(ctx.dataDir, 'lossless-cache');
        try { // manual mkdir -p: fs.mkdirSync recursive needs Node 10.12+, car is Node 8
            let dir = '';
            for (const part of this.cacheDir.split(path.sep)) {
                dir = dir ? path.join(dir, part) : (part || path.sep);
                if (!fs.existsSync(dir)) fs.mkdirSync(dir);
            }
        } catch (_) {}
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
        this._fetching = {};   // key|kind -> flight, prefetch/manual share one download
        this._activeToken = null; // cancel token of the current user-tap fetch
        this._prefetchToken = null;
        this.userPaused = false;  // pause intent during download/start
        this.pending = null;      // { track, hit } downloaded while paused
        this._sweep();
        this.onEnded = null;     // set by api.js: advance the queue
        this.player.onEnded = (err) => { if (this.onEnded) this.onEnded(err); };
        this.onRouteLost = null; // set by api.js: another source took the speakers
        this.player.onRouteLost = () => { if (this.onRouteLost) this.onRouteLost(); };
    }

    _sweep() { // orphans from a kill/power cut: .part, tmp, unindexed audio
        try {
            const keep = {};
            for (const e of this.index) keep[e.file] = 1;
            for (const f of fs.readdirSync(this.cacheDir)) {
                if (f === 'index.json' || keep[f]) continue;
                try { fs.unlinkSync(path.join(this.cacheDir, f)); } catch (_) {}
            }
            this.index = this.index.filter((e) => fs.existsSync(path.join(this.cacheDir, e.file)));
        } catch (_) {}
    }
    key(track) { return matchKey(track.title) + '|' + matchKey(track.artist); }

    cacheFind(track, kind) {
        const want = Math.round((track.durationMs || 0) / 1000);
        const hit = this.index.find((e) => e.key === this.key(track) &&
            (e.kind || 'flac') === (kind || 'flac') &&
            // same title+artist can be a different version: duration must agree
            !(want > 0 && e.duration > 0 && Math.abs(e.duration - want) > 8));
        if (!hit) return null;
        const file = path.join(this.cacheDir, hit.file);
        if (!fs.existsSync(file)) { this._cacheDrop(hit); return null; }
        // A cached file is only a hit if it is still whole: truncated or
        // corrupted cache entries are dropped and re-downloaded instead
        // of failing playback forever.
        const dur = hit.duration || want;
        const info = (hit.kind || 'flac') === 'flac'
            ? verifyFlacFile(file, dur) : verifyLossyFile(file, dur);
        let whole = !!info;
        if (whole && (hit.kind || 'flac') === 'flac' && hit.bytes > 0) {
            try { whole = fs.statSync(file).size >= hit.bytes * 0.95; } catch (_) { whole = false; }
        }
        if (whole && (hit.kind || 'flac') === 'flac' && !(hit.bytes > 0))
            whole = verifyFlacTail(file);
        if (!whole) {
            this.log.info('[lossless] cache entry incomplete, dropping: ' + hit.file);
            this._cacheDrop(hit);
            return null;
        }
        hit.at = Date.now(); // LRU
        return hit;
    }

    _cacheDrop(entry) {
        this.index = this.index.filter((e) => e !== entry);
        try { fs.unlinkSync(path.join(this.cacheDir, entry.file)); } catch (_) {}
        try {
            fs.writeFileSync(this.indexFile + '.tmp-' + process.pid, JSON.stringify(this.index));
            fs.renameSync(this.indexFile + '.tmp-' + process.pid, this.indexFile);
        } catch (_) {}
    }

    cacheAdd(track, file, info, duration) {
        const kind = info.kind || 'flac';
        this.index = this.index.filter((e) => !(e.key === this.key(track) &&
            (e.kind || 'flac') === kind));
        this.index.push({ key: this.key(track), title: track.title, artist: track.artist,
            duration, file: path.basename(file), bytes: info.bytes, kind,
            source: info.source, bits: info.bits, rate: info.rate, seconds: info.seconds || 0, at: Date.now() });
        let total = this.index.reduce((n, e) => n + (e.bytes || 0), 0);
        this.index.sort((a, b) => a.at - b.at);
        const playingFile = this.player.current && this.player.current.file ?
            path.basename(this.player.current.file) : '';
        while (total > CACHE_CAP && this.index.length > 1) {
            const vi = this.index.findIndex((e, i) => i < this.index.length - 1 && e.file !== playingFile);
            if (vi < 0) break;
            const victim = this.index.splice(vi, 1)[0];
            total -= victim.bytes || 0;
            try { fs.unlinkSync(path.join(this.cacheDir, victim.file)); } catch (_) {}
        }
        try { // atomic: a crash mid-write must not corrupt the whole index
            fs.writeFileSync(this.indexFile + '.tmp-' + process.pid, JSON.stringify(this.index));
            fs.renameSync(this.indexFile + '.tmp-' + process.pid, this.indexFile);
        } catch (_) {}
    }

    /** All strict title+artist+duration candidates, best first. */
    async resolve(track, lossy) {
        const duration = Math.round((track.durationMs || 0) / 1000);
        const found = await this.sources.search(track.title + ' ' + track.artist, lossy);
        return found.filter((c) => fits(c, track.title, track.artist, duration));
    }

    /** Download (or reuse cache) and return the cache entry. Throws when not found. */
    async fetch(track, gen, lossy, quiet) {
        const kind = lossy ? 'lossy' : 'flac';
        const flightKey = this.key(track) + '|' + kind + '|' + Math.round((track.durationMs || 0) / 10000);
        const existing = this._fetching[flightKey];
        if (existing) {
            // Re-tapping the same track joins the flight: it must adopt the
            // newest generation, not die as "cancelled" for the new tap too.
            if (gen !== undefined) existing.gen = gen;
            if (!quiet) existing.quiet = false;
            return existing.promise;
        }
        const token = createCancelToken();
        const flight = { gen, quiet: !!quiet, token, promise: null };
        if (quiet) this._prefetchToken = token;
        else {
            // A user tap preempts at once: cancel prefetch and any older
            // user download instead of queueing behind them.
            if (this._prefetchToken) this._prefetchToken.cancel();
            if (this._activeToken) this._activeToken.cancel();
            this._activeToken = token;
        }
        flight.promise = this._fetch(track, flight, lossy, kind);
        this._fetching[flightKey] = flight;
        try { return await flight.promise; } finally {
            delete this._fetching[flightKey];
            if (this._activeToken === token) this._activeToken = null;
            if (this._prefetchToken === token) this._prefetchToken = null;
        }
    }

    async _fetch(track, flight, lossy, kind) {
        const hit = this.cacheFind(track, kind);
        if (hit) return hit;
        if (!flight.quiet) this.status = lossy ? '正在找有损…' : '正在找无损…';
        if (flight.gen !== undefined && flight.gen !== this._gen) throw new Error('已取消');
        const cands = await this.resolve(track, lossy);
        if (!cands.length) throw new Error(lossy ? '没有有损音源' : '没有无损');
        if (flight.gen !== undefined && flight.gen !== this._gen) throw new Error('已取消');
        const file = path.join(this.cacheDir,
            crypto.createHash('md5').update(this.key(track) + '|' + kind + '|' + Math.round((track.durationMs || 0) / 10000)).digest('hex') +
            (lossy ? '.mp3' : '.flac'));
        // Try every fitting candidate: the first source may be VIP-only while
        // the same song is free on another (dedup only merges near-identical
        // durations, so "also" alone does not cover this).
        let lastError = null;
        for (const cand of cands) {
            if (flight.gen !== undefined && flight.gen !== this._gen) throw new Error('已取消');
            flight.token.throwIfCancelled();
            try {
                const info = await this.sources.download(cand, file, (source, got, total) => {
                    if (!flight.quiet) this.status = (lossy ? '下载 ' : '下载无损 ') + source + ' ' +
                        (total ? Math.floor(got * 100 / total) + '%' : Math.round(got / 1048576) + 'MB');
                }, lossy, flight.token);
                this.cacheAdd(track, file, info, cand.duration);
                return this.cacheFind(track, kind);
            } catch (e) {
                if (e && e.code === 'CANCELLED') throw e;
                lastError = e;
            }
        }
        throw lastError || new Error(lossy ? '没有有损音源' : '没有无损');
    }

    /**
     * Try in-car playback of a Spotify track: true FLAC first, then
     * ordinary quality from the domestic sources (opts.lossy !== false).
     * Resolves 'flac' / 'lossy' when playing in the car, false when neither
     * works (caller falls back to Connect). A newer tap supersedes.
     */
    async play(track, opts) {
        const gen = ++this._gen;
        this.busy = true;
        this.userPaused = false;
        this.pending = null;
        this.player.setPauseIntent(false);
        const kinds = (opts && opts.lossy === false) ? [false] : [false, true];
        try {
            for (const lossy of kinds) {
                let hit;
                try {
                    hit = await this.fetch(track, gen, lossy);
                } catch (e) {
                    if (gen !== this._gen) return 'superseded';
                    this.log.info('[lossless] ' + track.title + ': ' + (e.message || e) +
                        (lossy ? '' : ', trying domestic lossy'));
                    continue;
                }
                if (gen !== this._gen) return 'superseded';
                const kind = hit.kind || (lossy ? 'lossy' : 'flac');
                if (this.userPaused) {
                    // Paused during download: keep the file ready, make no
                    // sound, and do not fall through to Connect.
                    this.pending = { track, hit };
                    this.status = '已暂停 · ' + (kind === 'flac' ? 'FLAC 无损' : '有损');
                    return 'paused';
                }
                this.status = (kind === 'flac' ? 'FLAC 无损 · ' : '有损 · ') + (hit.source || '');
                try {
                    await this.player.play(path.join(this.cacheDir, hit.file),
                        hit.seconds || hit.duration || Math.round((track.durationMs || 0) / 1000));
                } catch (e) {
                    if (gen !== this._gen) return 'superseded';
                    // Silent start (ack failed): not playback. FLAC falls
                    // to domestic lossy, lossy falls to Connect (caller).
                    this.log.info('[lossless] ' + track.title + ' ' + kind +
                        ' start failed: ' + (e.message || e));
                    if (this.userPaused) {
                        this.pending = { track, hit };
                        this.status = '已暂停';
                        return 'paused';
                    }
                    continue;
                }
                if (gen !== this._gen) return 'superseded';
                return this.userPaused ? 'paused' : kind;
            }
            if (gen !== this._gen) return 'superseded';
            this.status = '';
            return false;
        } finally {
            if (gen === this._gen) this.busy = false;
        }
    }

    /** Pre-download the next track's FLAC while this one plays (best effort). */
    async prefetch(track) {
        if (!track || this._prefetching || this.busy || this.cacheFind(track)) return;
        this._prefetching = true;
        try { await this.fetch(track, undefined, false, true); } catch (_) {} finally { this._prefetching = false; }
    }

    get playing() { return this.player.playing; }
    get paused() { return this.player.paused; }
    get active() { return !!(this.player.current); }
    positionMs() { return Math.round(this.player.positionSec() * 1000); }
    /** Play/pause key while downloading or starting is pause intent,
     *  never a Connect command. Returns true when handled here. */
    async togglePauseIntent() {
        if (this.pending) { // downloaded while paused: resume starts it
            const p = this.pending;
            this.pending = null;
            this.userPaused = false;
            this.player.setPauseIntent(false);
            const kind = p.hit.kind || 'flac';
            this.status = (kind === 'flac' ? 'FLAC 无损 · ' : '有损 · ') + (p.hit.source || '');
            await this.player.play(path.join(this.cacheDir, p.hit.file),
                p.hit.seconds || p.hit.duration ||
                Math.round((p.track.durationMs || 0) / 1000));
            return kind;
        }
        if (this.busy) {
            this.userPaused = !this.userPaused;
            this.player.setPauseIntent(this.userPaused);
            this.status = this.userPaused ? '已暂停' : '正在找无损…';
            return this.userPaused ? 'paused' : 'resumed';
        }
        if (this.player.playing) { this.userPaused = true; await this.player.pause(); return 'paused'; }
        if (this.player.paused) { this.userPaused = false; await this.player.resume(); return 'resumed'; }
        return false;
    }
    pause() {
        this.userPaused = true;
        this.player.setPauseIntent(true);
        return this.player.pause();
    }
    resume() {
        this.userPaused = false;
        return this.player.resume();
    }
    async stop() {
        this._gen++;
        this.status = '';
        this.pending = null;
        this.userPaused = false;
        if (this._activeToken) this._activeToken.cancel();
        if (this._prefetchToken) this._prefetchToken.cancel();
        await this.player.stop(true);
    }
}

module.exports = { LosslessEngine };
