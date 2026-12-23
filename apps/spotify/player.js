'use strict';
/*
 * Playback through BMW's own MediaPlayer, instance OapGenericMedia (the app
 * media channel), source OAPGenericMedia -> MediaSink_Front.
 *
 * Pattern follows Active Sound's overlay.js car findings: the media engine
 * runs as another user, so the file must live in a world-readable place
 * (/tmp), not the app data dir; playFile first, then connect our source to
 * the front speakers if the media app has not routed it already (connecting
 * first made the first playFile fail ITEM_UNPLAYABLE on the G21). Only the
 * connection AudioManager confirmed for us is disconnected, after STOP.
 * FLAC support of the media engine is reported by other MGU projects
 * (mgu-media-client format list) but not yet verified on this car: playback
 * is only claimed when the player clock actually advances.
 */
const fs = require('fs');
const path = require('path');

const COMMAND = 'org.genivi.am.commandinterface.CommandControl';
const PLAYER = 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer';
const INSTANCE = 'OapGenericMedia';
const SOURCE = 'OAPGenericMedia';
const SINK = 'MediaSink_Front';
const T = 2200;
const ok = r => r && (r.amError === 'E_OK' || r.amError === 0);
const playerOk = r => r && (r.EntError === 'OK' || r.EntError === 0 ||
    (r.EntError === undefined && !r.error));
const validId = n => Number.isInteger(n) && n > 0 && n <= 65535;
const linkId = c => (c.mainConnectionID === undefined ? c.connectionID : c.mainConnectionID);
const live = c => c.connectionState !== 'CS_DISCONNECTED' && c.connectionState !== 4;
const delay = ms => new Promise(r => setTimeout(r, ms));

class Player {
    constructor(signals, log, opts) {
        this.signals = signals; this.log = log || console;
        this.tmp = (opts && opts.tmp) || '/tmp';
        this.am = null; this.player = null;
        this.owner = null;        // connection we created: { id, source, sink }
        this.foreign = null;      // connection the media app created itself
        this.ids = null;
        this.current = null;      // { file, tmpFile, startedAt, pausedAt, pausedTotal }
        this.playerError = null;
        this.onEnded = null;      // callback when the track finishes by itself
        this.onRouteLost = null;  // callback when AudioManager drops our link (another source took over)
        this._amWatched = false;
        this._routeCheckAt = 0;
        this.watchTimer = null;
        this.uncertain = false;
        this._playGen = 0;
        this.pauseIntent = false; // user paused during start: never kick PLAY
        this.observeMs = (opts && opts.observeMs) || 6000;
        this.kickAtMs = (opts && opts.kickAtMs) || 2000;
        this.sampleMs = (opts && opts.sampleMs) || 250;
    }
    call(p, m, a) { return this.signals.call(p, m, a || {}, T); }
    ourLinkId() { return this.owner ? this.owner.id : this.foreign; }
    /* AudioManager preemption: if our connection is removed/suspended by
       another entertainment source (CarPlay, radio, USB...), report it at
       once instead of waiting for the Connect poll to notice. */
    watchRoute() {
        if (this._amWatched || !this.am) return;
        this._amWatched = true;
        const lost = (ev) => {
            const id = ev && (ev.mainConnection !== undefined ? ev.mainConnection
                : ev.mainConnectionID !== undefined ? ev.mainConnectionID : ev.connectionID);
            if (id === undefined || id !== this.ourLinkId() || !this.current) return;
            this.log.info('[lossless] AudioManager route lost (connection ' + id + ')');
            this.owner = null; this.foreign = null;
            if (this.onRouteLost) this.onRouteLost();
        };
        this.signals.on(this.am, 'removedMainConnection', lost).catch(() => {});
        this.signals.on(this.am, 'mainConnectionStateChanged', (ev) => {
            const st = String((ev && ev.connectionState) || '');
            if (st === 'CS_DISCONNECTED' || st === 'CS_SUSPENDED' || st === 'CS_DISCONNECTING' || st === 4) lost(ev);
        }).catch(() => {});
    }
    async proxies() {
        if (!this.am) { this.am = await this.signals.proxy(COMMAND, '1'); this.watchRoute(); }
        if (!this.player) {
            const p = await this.signals.proxy(PLAYER, INSTANCE);
            try { await this.signals.on(p, 'playbackErrorEvent', e => { this.playerError = e || true; }); } catch (_) {}
            this.player = p;
        }
    }
    async list(method, key) {
        const r = await this.call(this.am, method);
        const k = ok(r) && [key, 'listConnections', 'listMainConnections'].find(x => Array.isArray(r[x]));
        if (!k) throw new Error('AudioManager：' + method + ' 不可用');
        return r[k];
    }
    async ensureIds() {
        if (this.ids) return this.ids;
        const src = await this.list('getListMainSources', 'listMainSources');
        const snk = await this.list('getListMainSinks', 'listMainSinks');
        const s = src.filter(x => x.name === SOURCE), k = snk.filter(x => x.name === SINK);
        if (s.length !== 1 || !validId(s[0].sourceID)) throw new Error(SOURCE + ' 未找到');
        if (k.length !== 1 || !validId(k[0].sinkID)) throw new Error(SINK + ' 未找到');
        this.ids = { source: s[0].sourceID, sink: k[0].sinkID };
        return this.ids;
    }
    async link() {
        const ids = await this.ensureIds();
        const before = await this.list('getListMainConnections', 'listMainConnections');
        const own = before.find(c => c.sourceID === ids.source && c.sinkID === ids.sink && live(c));
        if (own) { if (!this.owner) this.foreign = linkId(own); return; }
        let reply;
        try { reply = await this.call(this.am, 'connect', { sourceID: ids.source, sinkID: ids.sink }); }
        catch (_) { this.uncertain = true; throw new Error('音频通道连接未确认'); }
        if (!ok(reply) || !validId(reply.mainConnectionID) ||
            before.some(c => linkId(c) === reply.mainConnectionID))
            throw new Error('AudioManager 拒绝了音频通道连接' +
                (reply && reply.amError ? ' (' + reply.amError + ')' : ''));
        this.owner = { id: reply.mainConnectionID, source: ids.source, sink: ids.sink };
        this.foreign = null;
    }
    /** Copy the cached file where the media engine (another user) can read it. */
    stage(file) {
        const dir = fs.mkdtempSync(path.join(this.tmp, 'online-lossless-'));
        fs.chmodSync(dir, 0o755);
        const target = path.join(dir, 'track' + (path.extname(file) || '.flac'));
        fs.copyFileSync(file, target);
        fs.chmodSync(target, 0o644);
        return { dir, target };
    }
    unstage() {
        if (!this.current) return;
        try { fs.unlinkSync(this.current.tmpFile); } catch (_) {}
        try { fs.rmdirSync(this.current.tmpDir); } catch (_) {}
    }
    async button(name) {
        for (const action of ['PRESS', 'RELEASE']) {
            try { await this.call(this.player, 'sendButtonEvent', { button: name, action }); }
            catch (_) { /* best effort */ }
        }
    }
    async playerTime() {
        try {
            const tm = await this.player.getValue('currentItemTime', 1500);
            return tm && Number.isFinite(tm.elapsed) ? tm.elapsed : null;
        } catch (_) { return null; }
    }
    async playerState() {
        try {
            const st = await this.player.getValue('playerState', 1500);
            return st === undefined || st === null ? null :
                JSON.stringify(st).slice(0, 120);
        } catch (_) { return null; }
    }
    // The MediaPlayer enum is PLAYER_STATE_PLAY / _PAUSE / _STOP (numeric
    // 1 / 3 / 2), never "PLAYING"/"PAUSED" (online_lossless car finding).
    statePlaying(state) {
        return !!state && (/PLAYER_STATE_PLAY\b/.test(state) ||
            /PLAYING/.test(state) || state === '1');
    }
    statePaused(state) {
        return !!state && (/PLAYER_STATE_PAUSE/.test(state) ||
            /PAUSED/.test(state) || state === '3');
    }
    /** Pause intent during start/download: pause now if sounding, and the
     *  observe loop must not kick PLAY against the user's pause. */
    setPauseIntent(on) {
        this.pauseIntent = !!on;
        if (on && this.current && !this.current.pausedAt) {
            this.current.pausedAt = Date.now();
            this.button('PAUSE').catch(() => {});
        }
    }
    /**
     * Watch the player clock for proof of playback (ack). The PLAY kick is
     * only sent when the player does not report itself playing and the
     * user has not paused: a blind PLAY could toggle a live start off.
     * Returns { proof, elapsed, state, samples }.
     */
    async observe(current, gen) {
        const cur = current || this.current;
        const durationSec = cur && cur.durationSec > 0 ? cur.durationSec : 0;
        const endMs = durationSec > 0 ? durationSec * 1000 : Infinity;
        let last = null, elapsed = null, state = null, kicked = 0, advancing = false;
        const samples = [];
        for (let t = 0; t < this.observeMs && !this.playerError; t += this.sampleMs) {
            if (gen !== undefined && gen !== this._playGen)
                return { proof: false, superseded: true, elapsed, state, samples };
            await delay(this.sampleMs);
            if (gen !== undefined && gen !== this._playGen)
                return { proof: false, superseded: true, elapsed, state, samples };
            const now = await this.playerTime();
            samples.push(now);
            if (now !== null && last !== null && now > last && now < endMs) {
                advancing = true;
                if (!this.pauseIntent)
                    return { proof: true, elapsed: now, state, samples };
            }
            elapsed = now;
            last = now;
            if (this.pauseIntent) {
                // Paused on purpose: a paused player that had started (or
                // reports PAUSE) is proof enough; silence in STOP is not.
                state = await this.playerState();
                if (advancing || this.statePaused(state))
                    return { proof: true, elapsed, state, samples };
                continue;
            }
            if (t + this.sampleMs >= this.kickAtMs && kicked === 0) {
                kicked = 1;
                state = await this.playerState();
                if (!this.statePlaying(state) || this.statePaused(state))
                    await this.button('PLAY');
                else kicked = 2; // already playing: never toggle it off
            } else if (kicked === 1 && t + this.sampleMs >= this.kickAtMs * 2.5) {
                kicked = 2;
                state = await this.playerState();
                if (!this.statePlaying(state) || this.statePaused(state))
                    await this.button('PLAY');
            }
        }
        if (!state) state = await this.playerState();
        if (advancing && elapsed !== null && elapsed < endMs)
            return { proof: true, elapsed, state, samples };
        return { proof: false, elapsed, state, samples };
    }
    /**
     * Play a cached audio file (FLAC or MP3). Resolves once the player clock is seen moving
     * (or after a grace period without error); rejects with a Chinese reason.
     */
    async play(file, durationSec) {
        if (this.uncertain) throw new Error('音频通道此前未确认，请重启应用');
        const gen = ++this._playGen;
        const stale = () => gen !== this._playGen;
        // Switching tracks must not STOP first: after a STOP the player
        // needs the file again and a playFile sent into the STOP
        // transition is swallowed (EntError OK, state stays STOP, clock
        // never moves - online_lossless cached-song finding). playFile
        // itself supersedes the current item; the previous staged file
        // is kept until the new start is proven.
        clearInterval(this.watchTimer); this.watchTimer = null;
        const prev = this.current;
        this.current = null;
        const dropPrev = () => {
            if (!prev) return;
            try { fs.unlinkSync(prev.tmpFile); } catch (_) {}
            try { fs.rmdirSync(prev.tmpDir); } catch (_) {}
        };
        await this.proxies();
        await this.ensureIds();
        if (stale()) { dropPrev(); throw new Error('已切歌'); }
        this.current = { file, tmpFile: null, tmpDir: null,
            startedAt: Date.now(), pausedAt: 0, pausedTotal: 0,
            durationSec: durationSec || 0 };
        // Connection order differs per channel in the reports: try
        // playFile-then-connect first, then connect-first. Either way
        // playback is only claimed when the clock actually advances
        // (ack) - a silent start rejects so the caller can fall back
        // FLAC -> domestic lossy -> Connect instead of faking 播放中.
        let lastWhy = '';
        for (const late of [true, false]) {
            if (stale()) { dropPrev(); throw new Error('已切歌'); }
            this.playerError = null;
            this.unstage();
            let staged;
            try { staged = this.stage(file); }
            catch (e) { lastWhy = '暂存失败：' + (e.message || e); continue; }
            this.current.tmpFile = staged.target;
            this.current.tmpDir = staged.dir;
            this.current.pausedAt = 0;
            this.current.pausedTotal = 0;
            if (!late) {
                try { await this.link(); } catch (e) { this.log.warn('[lossless] link: ' + e.message); }
            }
            if (stale()) { dropPrev(); throw new Error('已切歌'); }
            let played;
            try { played = await this.call(this.player, 'playFile', { path: staged.target, languageCode: 0 }); }
            catch (e) { played = { error: e.message }; }
            if (!playerOk(played)) {
                lastWhy = '宝马播放器拒绝了文件（' +
                    ((played && (played.EntError || played.error)) || '未知') + '）';
                if (late) { this.log.warn('[lossless] ' + lastWhy + ', retrying connect-first'); continue; }
                break;
            }
            if (late) {
                try { await this.link(); } catch (e) { this.log.warn('[lossless] link: ' + e.message); }
            }
            if (stale()) { dropPrev(); throw new Error('已切歌'); }
            this.current.startedAt = Date.now();
            if (this.pauseIntent) this.setPauseIntent(true);
            const seen = await this.observe(this.current, gen);
            if (stale() || seen.superseded) { dropPrev(); throw new Error('已切歌'); }
            if (seen.proof) {
                if (!this.pauseIntent)
                    this.current.startedAt = Date.now() - (seen.elapsed || 0);
                dropPrev();
                this.watch();
                return true;
            }
            lastWhy = this.playerError ?
                '宝马播放器报错：' + (typeof this.playerError === 'object' ?
                    JSON.stringify(this.playerError).slice(0, 120) : String(this.playerError)) :
                '宝马播放器没出声（时钟不动）';
            this.log.warn('[lossless] attempt late=' + late + ' failed: ' + lastWhy +
                ' state=' + seen.state + ' samples=' + seen.samples.join(','));
        }
        dropPrev();
        if (!stale()) await this.stop(false, true);
        throw new Error(lastWhy || '宝马播放器没出声（时钟不动）');
    }
    watch() {
        clearInterval(this.watchTimer);
        const cur = this.current;
        this.watchTimer = setInterval(async () => {
            if (!cur || this.current !== cur || cur.pausedAt) return;
            if (this.playerError) {
                const cb = this.onEnded; await this.stop(false);
                if (cb && this.current !== cur) cb(new Error('播放出错'));
                return;
            }
            // fallback preemption check if the AM events never arrive
            if (this.am && this.ourLinkId() && Date.now() - this._routeCheckAt > 3000) {
                this._routeCheckAt = Date.now();
                try {
                    const links = await this.list('getListMainConnections', 'listMainConnections');
                    if (this.current && !links.some(c => linkId(c) === this.ourLinkId() && live(c))) {
                        this.log.info('[lossless] AudioManager route gone (poll)');
                        this.owner = null; this.foreign = null;
                        if (this.onRouteLost) this.onRouteLost();
                        return;
                    }
                } catch (_) {}
            }
            if (!this.current) return;
            const elapsed = this.positionSec();
            if (this.current.durationSec > 0 && elapsed >= this.current.durationSec + 2) {
                const cb = this.onEnded; await this.stop(false);
                if (cb) cb(null);
            }
        }, 1000);
    }
    positionSec() {
        if (!this.current) return 0;
        const end = this.current.pausedAt || Date.now();
        return Math.max(0, (end - this.current.startedAt - this.current.pausedTotal) / 1000);
    }
    get playing() { return !!this.current && !this.current.pausedAt; }
    get paused() { return !!this.current && !!this.current.pausedAt; }
    async pause() {
        this.pauseIntent = true;
        if (!this.current || this.current.pausedAt) return;
        await this.button('PAUSE');
        this.current.pausedAt = Date.now();
    }
    async resume() {
        this.pauseIntent = false;
        if (!this.current || !this.current.pausedAt) return;
        await this.button('PLAY');
        this.current.pausedTotal += Date.now() - this.current.pausedAt;
        this.current.pausedAt = 0;
    }
    /** Stop playback; disconnect only our own connection. keepLink for track changes. */
    async stop(disconnect, keepGen) {
        if (!keepGen) this._playGen++;
        clearInterval(this.watchTimer); this.watchTimer = null;
        const had = !!this.current;
        this.unstage();
        this.current = null;
        if (had && this.player) await this.button('STOP');
        if (disconnect !== false && this.owner && this.am) {
            try {
                const links = await this.list('getListMainConnections', 'listMainConnections');
                if (links.some(c => linkId(c) === this.owner.id && live(c))) {
                    const r = await this.call(this.am, 'disconnect', { mainConnectionID: this.owner.id });
                    if (!ok(r)) this.log.warn('[lossless] disconnect refused');
                }
            } catch (e) { this.log.warn('[lossless] disconnect: ' + e.message); }
            this.owner = null;
        }
    }
}

module.exports = { Player, PLAYER, INSTANCE, SOURCE, SINK };
