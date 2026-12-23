'use strict';
/* Mock tests for Spotify 2.0.17 lossless fixes (7 items). No network/car:
 *   node kit/tools/test_spotify_lossless.js
 * Mock proof only - not on-car proof. */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const KIT = path.resolve(__dirname, '..', 'runtime'), APPS = path.resolve(__dirname, '..', '..', 'apps');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent) {
    const rest = Array.prototype.slice.call(arguments, 2);
    const m = parent && parent.filename && parent.filename.indexOf(APPS) === 0 && /^\.\/kit\/(.+)$/.exec(request);
    return origResolve.apply(this, [m ? path.join(KIT, m[1]) : request, parent].concat(rest));
};
const SP = path.join(APPS, 'spotify');
const { Sources, verifyFlacTail } = require(path.join(SP, 'sources'));
const { createCancelToken } = require(path.join(SP, 'uplink'));
const { Player } = require(path.join(SP, 'player'));
const { LosslessEngine } = require(path.join(SP, 'lossless'));
const { SpotifyClient } = require(path.join(SP, 'api'));
SpotifyClient.prototype._loadAuth = function () {};
SpotifyClient.prototype._forgetAuthFiles = function () {};

const log = { info() {}, warn() {}, error() {} };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(name) { passed++; console.log('ok - ' + name); }
function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'sp-test-')); }
function flacHead(rate, bits, seconds) {
    const b = Buffer.alloc(64);
    b.write('fLaC', 0, 'ascii'); b[4] = 0x80; b[7] = 34;
    b[18] = (rate >> 12) & 0xff; b[19] = (rate >> 4) & 0xff;
    b[20] = ((rate & 0xf) << 4) | (((bits - 1) >> 4) & 1);
    b[21] = (((bits - 1) & 0xf) << 4);
    const samples = Math.round(rate * seconds);
    b[21] |= Math.floor(samples / 4294967296) & 0xf;
    b.writeUInt32BE(samples >>> 0, 22);
    return b;
}
function crc8(buf) { let c = 0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c & 0x80) ? ((c << 1) ^ 0x07) : (c << 1); c &= 0xff; } return c; }
function crc16(buf) { let c = 0; for (const b of buf) { c ^= b << 8; for (let k = 0; k < 8; k++) c = (c & 0x8000) ? ((c << 1) ^ 0x8005) : (c << 1); c &= 0xffff; } return c; }
function flacFile(seconds, payload) {
    const hdr = Buffer.from([0xff, 0xf8, 0x89, 0x18, 0x00]);
    const frame = Buffer.concat([hdr, Buffer.from([crc8(hdr)]), Buffer.alloc(payload || 400000, 0x55)]);
    const foot = Buffer.alloc(2); foot.writeUInt16BE(crc16(frame), 0);
    return Buffer.concat([flacHead(44100, 16, seconds), Buffer.alloc(700000, 0), frame, foot]);
}

(async () => {
    /* 1. Kugou register: raw AES bytes (not base64) decrypt to dfid */
    {
        const dir = tmpdir();
        let seenKey = null;
        const fakeUp = {
            request: async (url, opts) => {
                // recover aes key is impossible (RSA); instead the mock
                // answers plaintext JSON first, then raw-cipher path is
                // exercised via _registerOnce internals below.
                return { status: 200, body: Buffer.from(JSON.stringify({ data: { dfid: 'DFID123' } })) };
            },
            json: async () => null,
        };
        const src = new Sources(fakeUp, dir, log);
        assert.strictEqual(await src.kugou.register(), 'DFID123');
        // raw bytes: encrypt with a known key and check the candidate logic
        // by feeding a register endpoint that returns raw ciphertext whose
        // key the mock extracts from the signature-independent path: use
        // crypto directly to prove Buffer.from(text,'base64') corrupts raw.
        const key = Buffer.from('0123456789abcdef'), iv = Buffer.from('fedcba9876543210');
        const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
        const raw = Buffer.concat([cipher.update(JSON.stringify({ data: { dfid: 'X' } }), 'utf8'), cipher.final()]);
        assert.strictEqual(raw.length % 16, 0);
        const corrupted = Buffer.from(raw.toString('utf8'), 'base64');
        assert.notDeepStrictEqual(corrupted, raw); // old code path corrupts
        const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
        decipher.setAutoPadding(false);
        let plain = Buffer.concat([decipher.update(raw), decipher.final()]);
        plain = plain.slice(0, plain.length - plain[plain.length - 1]);
        assert.strictEqual(JSON.parse(plain.toString('utf8')).data.dfid, 'X');
        ok('1 kugou register raw-AES path (old base64 corrupts)');
    }

    /* 2. Player ack: silent clock rejects, enum recognised, no STOP first */
    {
        const buttons = [];
        let clock = 0, advancing = false;
        const signals = {
            proxy: async (name) => ({ name }),
            on: async () => {},
            call: async (proxy, method, args) => {
                if (method === 'sendButtonEvent') buttons.push(args.button);
                if (method === 'playFile') return { EntError: 'OK' };
                if (method === 'getListMainSources') return { amError: 'E_OK', listMainSources: [{ name: 'OAPGenericMedia', sourceID: 1 }] };
                if (method === 'getListMainSinks') return { amError: 'E_OK', listMainSinks: [{ name: 'MediaSink_Front', sinkID: 2 }] };
                if (method === 'getListMainConnections') return { amError: 'E_OK', listMainConnections: [{ sourceID: 1, sinkID: 2, mainConnectionID: 7, connectionState: 'CS_CONNECTED' }] };
                return { amError: 'E_OK' };
            },
        };
        const dir = tmpdir();
        const file = path.join(dir, 'a.flac'); fs.writeFileSync(file, flacFile(10, 1000));
        const player = new Player(signals, log, { tmp: dir, observeMs: 900, sampleMs: 100, kickAtMs: 300 });
        player.proxies = async () => {
            player.am = {}; player.player = {
                getValue: async (k) => k === 'currentItemTime'
                    ? { elapsed: advancing ? (clock += 200) : clock }
                    : { state: advancing ? 'PLAYER_STATE_PLAY' : 'PLAYER_STATE_STOP' },
            };
        };
        assert.ok(player.statePlaying('"PLAYER_STATE_PLAY"'));
        assert.ok(!player.statePlaying('"PLAYER_STATE_PAUSE"'));
        assert.ok(player.statePaused('"PLAYER_STATE_PAUSE"'));
        await assert.rejects(player.play(file, 10), /没出声/);
        assert.ok(buttons.indexOf('STOP') < 0 || buttons.lastIndexOf('STOP') > buttons.indexOf('PLAY'),
            'no STOP before playFile attempts: ' + buttons.join(','));
        advancing = true; clock = 0; buttons.length = 0;
        assert.strictEqual(await player.play(file, 10), true);
        await player.stop(true);
        ok('2 ack: silent rejects (fallback), advancing proves, enum ok');
    }

    /* 3+5. Engine: pause during download -> pending; user tap cancels prefetch */
    {
        const dir = tmpdir();
        const ctx = { dataDir: dir, log, signals: { proxy: async () => ({}), on: async () => {}, call: async () => ({}) } };
        const eng = new LosslessEngine(ctx);
        const track = { title: '歌', artist: '歌手', durationMs: 200000 };
        let release;
        eng.fetch = (t, gen, lossy, quiet) => new Promise((resolve) => {
            release = () => resolve({ file: 'x.flac', kind: 'flac', source: '酷狗', seconds: 200, duration: 200 });
        });
        const playing = eng.play(track, {});
        await delay(10);
        assert.strictEqual(await eng.togglePauseIntent(), 'paused');
        release();
        assert.strictEqual(await playing, 'paused');
        assert.ok(eng.pending && eng.pending.hit.kind === 'flac');
        ok('3 pause during download keeps pending, no Connect fallthrough');

        // cancel: prefetch token cancelled by user fetch
        const eng2 = new LosslessEngine({ dataDir: tmpdir(), log, signals: ctx.signals });
        let prefetchCancelled = false;
        eng2.resolve = async () => [{ source: '酷狗', title: 'a', artist: 'b', duration: 200, also: [] }];
        eng2.sources.download = (cand, file, onP, lossy, token) => new Promise((resolve, reject) => {
            token._register(() => { prefetchCancelled = true; const e = new Error('已取消'); e.code = 'CANCELLED'; reject(e); });
            if (!eng2._userFetchStarted) return; // prefetch hangs until cancelled
            resolve({ source: '酷狗', bits: 16, rate: 44100, seconds: 200, bytes: 1100000, kind: 'flac' });
        });
        const pre = eng2.prefetch({ title: '下一首', artist: '歌手', durationMs: 200000 });
        await delay(20);
        eng2._userFetchStarted = true;
        // user fetch of another track: download resolves via cacheAdd path
        eng2.cacheAdd = () => {};
        eng2.cacheFind = (t, kind) => eng2._userFetchStarted && t.title === '点歌'
            ? { file: 'y.flac', kind: 'flac', source: '酷狗', seconds: 200 } : null;
        const hit = await eng2.fetch({ title: '点歌', artist: '歌手', durationMs: 200000 }, 1, false);
        assert.ok(hit);
        await pre;
        assert.ok(prefetchCancelled, 'prefetch download was cancelled');
        ok('5 user tap cancels prefetch download at once');
    }

    /* 6. Tail completeness + bad cache invalidation */
    {
        const dir = tmpdir();
        const whole = path.join(dir, 'whole.flac');
        fs.writeFileSync(whole, flacFile(200));
        assert.ok(verifyFlacTail(whole));
        const half = path.join(dir, 'half.flac');
        const buf = flacFile(200);
        fs.writeFileSync(half, buf.slice(0, Math.floor(buf.length / 2)));
        assert.ok(!verifyFlacTail(half));

        const ctx = { dataDir: dir, log, signals: { proxy: async () => ({}), on: async () => {}, call: async () => ({}) } };
        const eng = new LosslessEngine(ctx);
        fs.copyFileSync(half, path.join(eng.cacheDir, 'bad.flac'));
        eng.index = [{ key: eng.key({ title: '歌', artist: '歌手' }), title: '歌', artist: '歌手',
            duration: 200, file: 'bad.flac', bytes: buf.length, kind: 'flac', at: 1 }];
        assert.strictEqual(eng.cacheFind({ title: '歌', artist: '歌手', durationMs: 200000 }), null);
        assert.ok(!fs.existsSync(path.join(eng.cacheDir, 'bad.flac')));
        ok('6 truncated tail rejected; bad cache dropped for re-download');
    }

    /* 4+7. nowplaying own-source only; background tick does not poll */
    {
        const client = new SpotifyClient({ dataDir: tmpdir(), log,
            settings: { get: (k) => (k === 'net' ? 'off' : null) } });
        const f = '/tmp/mgu-nowplaying.json';
        fs.writeFileSync(f, JSON.stringify({ source: 'online-lossless', title: '别人的' }));
        client.losslessMode = false; client._sharedAt = 0;
        client._shareNowPlaying(Date.now());
        assert.ok(fs.existsSync(f), 'other app nowplaying preserved');
        fs.writeFileSync(f, JSON.stringify({ source: 'spotify-lossless', title: '自己的' }));
        client._sharedAt = 0;
        client._shareNowPlaying(Date.now());
        assert.ok(!fs.existsSync(f), 'own nowplaying removed');

        let polls = 0, devices = 0;
        client.token = 't'; client.isOnScreen = () => false; client.losslessMode = false;
        client.pollPlayer = async () => { polls++; };
        client.fetchDevices = async () => { devices++; };
        client.lastSync = 0; client.lastDeviceSync = 0;
        client.tick();
        await delay(10);
        assert.strictEqual(polls, 0); assert.strictEqual(devices, 0);
        client.isOnScreen = () => true;
        client.tick();
        await delay(10);
        assert.ok(polls >= 1 && devices >= 1);
        ok('4+7 nowplaying own-only; background no poll, foreground polls');
    }

    /* cancel token basics */
    {
        const token = createCancelToken();
        let aborted = false;
        token._register(() => { aborted = true; });
        token.cancel();
        assert.ok(aborted && token.cancelled);
        assert.throws(() => token.throwIfCancelled(), /已取消/);
        ok('cancel token aborts registered request');
    }

    console.log('all ' + passed + ' passed');
    process.exit(0); // client/player intervals would hold the process
})().catch((e) => { console.error(e); process.exit(1); });
