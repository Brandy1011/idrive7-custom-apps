'use strict';
/**
 * Spotify - BMW iDrive 7 (MGU). All words are native RHMI text (system font):
 * home, playlists, tracks, liked, queue, connect/devices and now-playing/lyrics
 * are menu screens whose text the head unit renders itself, so no baked-glyph
 * canvas text (and no '?' for rare characters) anywhere. The now-playing page
 * puts a cover banner (artwork + background effects + progress, no text in the
 * image) above the native system-font title and single lyric line, so
 * cover and lyrics share one screen; the full-screen cover page is the same canvas without words.
 */
const mgu = require('./kit/mgu');
const { withAlpha } = require('./kit/canvas');
const G = require('./kit/gauges');
const { SpotifyClient, DEMO_PLAYLISTS } = require('./api');
const { CloudPairManager } = require('./cloud_pair');
const { AlbumArtManager, ART_IMG_ID, ART_GROUND_ID, ART_QUEUE_ID } = require('./art');
const S = require('./kit/scene');
const qrcodegen = require('./kit/qrcodegen');
const { createMfl } = require('./mfl');

const W = 1600, H = 520;
const LIST_ROWS = 10, DEV_ROWS = 6;

function fmtTime(ms) {
    if (!ms || ms < 0) return '0:00';
    const s = Math.floor(ms / 1000), m = Math.floor(s / 60), rem = s % 60;
    return m + ':' + (rem < 10 ? '0' : '') + rem;
}
function fmtTotalRuntime(tracks) {
    if (!Array.isArray(tracks) || !tracks.length) return '';
    let totalMs = 0;
    for (let i = 0; i < tracks.length; i++) totalMs += (tracks[i] && tracks[i].durationMs) || 0;
    if (totalMs <= 0) return '';
    const mins = Math.max(1, Math.round(totalMs / 60000));
    if (mins < 60) return mins + ' 分钟';
    const hrs = Math.floor(mins / 60), rem = mins % 60;
    return rem ? hrs + ' 小时 ' + rem + ' 分钟' : hrs + ' 小时';
}

/* ---- icon drawing for the cover canvas (no text) ---- */
function drawTriangle(cv, p0, p1, p2, col) {
    if (cv.triangle) cv.triangle([p0, p1, p2], col);
    else cv.quad([p0, p1, p2, p2], col);
}
function drawPlayIcon(cv, cx, cy, size, col) {
    const hw = size * 0.46, hh = size * 0.52;
    drawTriangle(cv, [cx - hw * 0.7, cy - hh], [cx + hw * 1.15, cy], [cx - hw * 0.7, cy + hh], col);
}
function drawPauseIcon(cv, cx, cy, size, col) {
    const barW = Math.max(3, Math.round(size * 0.26)), barH = Math.round(size * 0.95);
    const gap = Math.max(3, Math.round(size * 0.28));
    cv.roundRect(cx - gap / 2 - barW, cy - barH / 2, barW, barH, Math.min(barW / 2, 2), col);
    cv.roundRect(cx + gap / 2, cy - barH / 2, barW, barH, Math.min(barW / 2, 2), col);
}
function drawNextIcon(cv, cx, cy, size, col) {
    const tw = size * 0.52, th = size * 0.46, barW = Math.max(3, Math.round(size * 0.18));
    const gap = Math.max(3, Math.round(size * 0.14)), totalW = tw + gap + barW, left = cx - totalW / 2;
    drawTriangle(cv, [left, cy - th], [left + tw, cy], [left, cy + th], col);
    cv.roundRect(left + tw + gap, cy - th, barW, th * 2, Math.min(barW / 2, 2), col);
}
function drawPrevIcon(cv, cx, cy, size, col) {
    const tw = size * 0.52, th = size * 0.46, barW = Math.max(3, Math.round(size * 0.18));
    const gap = Math.max(3, Math.round(size * 0.14)), totalW = tw + gap + barW, left = cx - totalW / 2;
    cv.roundRect(left, cy - th, barW, th * 2, Math.min(barW / 2, 2), col);
    drawTriangle(cv, [left + barW + gap + tw, cy - th], [left + barW + gap, cy], [left + barW + gap + tw, cy + th], col);
}
function sCurve(x0, y0, x1, y1, n) {
    const pts = [];
    for (let i = 0; i <= n; i++) {
        const u = i / n, e = u * u * (3 - 2 * u);
        pts.push([x0 + (x1 - x0) * u, y0 + (y1 - y0) * e]);
    }
    return pts;
}
function drawArrowHead(cv, x, y, dir, len, width, col) {
    [2.45, -2.45].forEach((a) => {
        cv.line(x, y, x + Math.cos(dir + a) * len, y + Math.sin(dir + a) * len, width, col);
    });
    cv.circle(x, y, width / 2, col);
}
function drawShuffleIcon(cv, cx, cy, size, col) {
    const w = size, h = size * 0.56, lw = Math.max(2, size * 0.1);
    const x0 = cx - w / 2, x1 = cx + w / 2 - lw, y0 = cy - h / 2, y1 = cy + h / 2, run = w * 0.18;
    cv.polyline([[x0, y0]].concat(sCurve(x0 + run, y0, x1 - run, y1, 14), [[x1, y1]]), lw, col);
    cv.polyline([[x0, y1]].concat(sCurve(x0 + run, y1, x1 - run, y0, 14), [[x1, y0]]), lw, col);
    const ah = size * 0.26;
    drawArrowHead(cv, x1 + lw * 0.4, y0, 0, ah, lw, col);
    drawArrowHead(cv, x1 + lw * 0.4, y1, 0, ah, lw, col);
}
function drawRepeatIcon(cv, cx, cy, size, col, mode) {
    const w = size, h = size * 0.62, lw = Math.max(2, size * 0.1);
    const r = h * 0.42, hl = lw / 2, x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2;
    cv.line(x0 + r, y0, x1 - r - size * 0.22, y0, lw, col);
    cv.arc(x1 - r, y0 + r, r - hl, r + hl, 0, 90, col);
    cv.line(x1, y0 + r, x1, y1 - r, lw, col);
    cv.arc(x1 - r, y1 - r, r - hl, r + hl, 90, 180, col);
    cv.line(x1 - r, y1, x0 + r + size * 0.22, y1, lw, col);
    cv.arc(x0 + r, y1 - r, r - hl, r + hl, 180, 270, col);
    cv.line(x0, y1 - r, x0, y0 + r, lw, col);
    cv.arc(x0 + r, y0 + r, r - hl, r + hl, 270, 360, col);
    const ah = size * 0.24;
    drawArrowHead(cv, x1 - r - size * 0.22 + ah * 0.5, y0, 0, ah, lw, col);
    drawArrowHead(cv, x0 + r + size * 0.22 - ah * 0.5, y1, Math.PI, ah, lw, col);
    if (mode === 'track') cv.circle(x1, y0, size * 0.16, col);   // repeat-one dot (no baked '1')
}
function drawHeartIcon(cv, cx, cy, size, col, filled) {
    const r = size * 0.27, d = r * 0.9;
    const ly = cy - size * 0.5 + r + size * 0.06, tipY = ly + d + 1.414 * r;
    const dip = ly - Math.sqrt(r * r - d * d);
    const lT = [cx - d - 0.707 * r, ly + 0.707 * r], rT = [cx + d + 0.707 * r, ly + 0.707 * r];
    if (filled) {
        cv.circle(cx - d, ly, r, col);
        cv.circle(cx + d, ly, r, col);
        cv.quad([lT, [cx, dip], rT, [cx, tipY]], col);
        return;
    }
    const lw = Math.max(2, size * 0.1), hl = lw / 2;
    const tA = Math.atan2(d, ly - dip) * 180 / Math.PI;
    cv.arc(cx - d, ly, r - hl, r + hl, 225, 360, col);
    cv.arc(cx - d, ly, r - hl, r + hl, 0, tA, col);
    cv.arc(cx + d, ly, r - hl, r + hl, 360 - tA, 360, col);
    cv.arc(cx + d, ly, r - hl, r + hl, 0, 135, col);
    cv.line(lT[0], lT[1], cx, tipY, lw, col);
    cv.line(rT[0], rT[1], cx, tipY, lw, col);
    cv.circle(cx, tipY, hl, col);
}
function drawSpinner(cv, cx, cy, r, col, lw) {
    lw = lw || Math.max(2, r * 0.3);
    const r0 = r - lw / 2, r1 = r + lw / 2;
    cv.arc(cx, cy, r0, r1, 0, 360, withAlpha(col, 0.2));
    const a0 = (Date.now() / 2.4) % 360, a1 = a0 + 110;
    if (a1 <= 360) cv.arc(cx, cy, r0, r1, a0, a1, col, { round: true });
    else {
        cv.arc(cx, cy, r0, r1, a0, 360, col, { round: true });
        cv.arc(cx, cy, r0, r1, 0, a1 - 360, col, { round: true });
    }
}
function drawMiniEqualizer(cv, cx, cy, col, isPlaying, seed) {
    const bars = 4, barW = 3.5, gap = 2.5, totalW = bars * barW + (bars - 1) * gap, startX = cx - totalW / 2;
    for (let i = 0; i < bars; i++) {
        const h = isPlaying ? Math.round(Math.abs(Math.sin(seed * 3.2 + i * 1.8)) * 14 + 6) : [8, 14, 18, 10][i];
        cv.roundRect(startX + i * (barW + gap), cy - h / 2, barW, h, 1.5, col);
    }
}

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const spotify = new SpotifyClient(ctx);
        const artManager = new AlbumArtManager(log, () => { syncAll(); });
        const cloudPair = new CloudPairManager(ctx, spotify);

        const isOnlineMode = () => settings.get('demo') !== 'on';
        const authed = () => !isOnlineMode() || spotify.isAuthenticated();
        // any of our screens counts as on screen (polling/pausing behaviour as before)
        const onScreen = () => !ui.isVisible || ['MAIN', 'LIST', 'NOWPLAYING', 'CONNECT', 'COVER'].some((n) => ui.isVisible(n));
        spotify.isOnScreen = onScreen;
        if (ui.onVisible) ui.onVisible(() => {
            if (onScreen()) cloudPair.startPolling(); else cloudPair.stopPolling();
            syncAll();
        });
        if (onScreen()) cloudPair.startPolling();

        let listMode = 'playlists';       // playlists | tracks | liked | queue
        let listOffset = 0;
        let selectedPlaylistIdx = 0;
        let showPhoneQr = false;
        let cachedQr = null, cachedQrUrl = null, qrShownUrl = null;

        cloudPair.onPaired = () => {
            log.info('Spotify paired via cloud');
            spotify.initialFetch();
            syncAll();
        };
        cloudPair.onUnpaired = () => {
            spotify.logout();
            cachedQr = null; cachedQrUrl = null; qrShownUrl = null;
            cloudPair.reset();
            cloudPair.startPolling();
            artManager.load(null);
            showPhoneQr = false;
            syncAll();
        };
        settings.onChange((k, v) => {
            if (k === 'eq') spotify.setEq(v !== 'off');
            if (k === 'demo') spotify.setDemoMode(v === 'on');
            syncAll();
        });

        /* busy buttons: one key per group that must not overlap */
        const BUSY_MAX_MS = 12000, busy = {};
        const isBusy = (key) => !!busy[key] && Date.now() - busy[key].at < BUSY_MAX_MS;
        function runBusy(key, fn, id) {
            if (isBusy(key)) return;
            const mark = { at: Date.now(), id };
            busy[key] = mark;
            let p;
            try { p = Promise.resolve(fn()); } catch (e) { p = Promise.resolve(); log.warn(key + ': ' + e.message); }
            const done = () => { if (busy[key] === mark) delete busy[key]; syncAll(); };
            p.then(done, done);
            syncAll();
        }

        /* Steering wheel: only while the car player sounds (otherwise the
           wheel controls CarPlay natively and we must not double-act). */
        const mfl = createMfl((act) => {
            if (settings.get('mfl') === 'off' || !(spotify.losslessMode || spotify._losslessBusy)) return;
            log.info('Spotify MFL: ' + act);
            if (act === 'next') runBusy('transport', () => spotify.nextTrack(), 'next');
            else if (act === 'prev') runBusy('transport', () => spotify.prevTrack(), 'prev');
            else runBusy('transport', () => spotify.togglePlay(), 'play');
        });
        if (ctx.signals && ctx.signals.watch) {
            ctx.signals.watch('de.bmw.infotainment.controlelements.SteeringWheelPushButton', '1', {
                statusRotarySteps: (v) => mfl.steps(v),
                statusRotaryPress: (v) => mfl.press(v),
                statusSearchSwitch1: (v) => mfl.skip(v),
            }, log).catch((e) => log.warn('MFL watch failed: ' + ((e && e.message) || e)));
        }

        const playingFrom = (pl) => !!(pl && pl.uri && spotify.contextUri && spotify.contextUri === pl.uri);
        const isPlayingTrack = (trk) => !!(trk && spotify.currentTrack && spotify.currentTrack.id === trk.id);
        const qualityText = () => spotify.losslessMode
            ? (spotify.carQuality === 'lossy' ? '国内有损' : 'FLAC 无损')
            : (spotify.lossless && spotify.lossless.status ? spotify.lossless.status : 'Spotify Connect');
        const noticeText = () => {
            const n = spotify.notice;
            return n && Date.now() - n.at <= 8000 ? n.text : '';
        };
        const gateText = () => {
            if (isOnlineMode() && !spotify.hasInternet) return '没有网络连接：连手机热点后点重试，或用演示模式';
            if (isOnlineMode() && !spotify.isAuthenticated()) return '未连接账号：到连接与设备扫码登录';
            return '';
        };

        /* native text, written only when changed (dynamic StringId slots are finite) */
        const textCache = {};
        function setText(name, value) {
            value = value == null ? '' : String(value);
            if (textCache[name] === value) return;
            textCache[name] = value;
            ui.text(name, value);
        }
        const visCache = {}, enCache = {};
        function setVisible(name, on) {
            if (!ui.visible || visCache[name] === on) return;
            visCache[name] = on; ui.visible(name, on);
        }
        function setEnabled(name, on) {
            if (!ui.enabled || enCache[name] === on) return;
            enCache[name] = on; ui.enabled(name, on);
        }
        function setRow(name, a, b) {
            const v = (a || '') + '\n' + (b || '');
            if (textCache[name] === v) return;
            textCache[name] = v;
            ui.cells(name, 0, { Text1stRow: a || '', Text2ndRow: b || '' });
        }

        function likedList() {
            return (spotify.likedSongs && spotify.likedSongs.length)
                ? spotify.likedSongs
                : (spotify.isDemoMode && DEMO_PLAYLISTS[3] ? DEMO_PLAYLISTS[3].tracks : []);
        }
        function upNext() {
            const queued = spotify.upNextTracks ? spotify.upNextTracks() : spotify.remoteQueue;
            if (queued && queued.length) return queued;
            const cur = spotify.currentTrack;
            const from = spotify.currentPlaylist && spotify.currentPlaylist.tracks ? spotify.currentPlaylist.tracks
                : likedList().length ? likedList() : [];
            const i = from.findIndex((x) => cur && x.id === cur.id);
            return i >= 0 ? from.slice(i + 1) : [];
        }
        function playUpcoming(trk) {
            const pl = spotify.currentPlaylist;
            const pIdx = !spotify.contextUri && pl && pl.tracks ? pl.tracks.findIndex((x) => x.id === trk.id) : -1;
            if (spotify.losslessMode) runBusy('start', () => spotify.playUpcomingTrack(trk), 'q:' + trk.id);
            else if (pIdx >= 0) runBusy('start', () => spotify.playTrack(pl, pIdx), 'q:' + trk.id);
            else runBusy('start', () => spotify.playQueued(trk), 'q:' + trk.id);
        }
        const trackRow = (trk, idx) => ({
            a: (isPlayingTrack(trk) ? (spotify.isPlaying ? '▶ ' : '⏸ ') : '') + (idx + 1) + '. ' + (trk.title || ''),
            b: (trk.artist || '') + (trk.album ? '  ·  ' + trk.album : '') + '  ·  ' + fmtTime(trk.durationMs),
        });

        /* the list screen model for the current mode */
        function listModel() {
            const gate = gateText();
            if (listMode === 'playlists') {
                const pls = spotify.getPlaylists() || [];
                if (selectedPlaylistIdx >= pls.length) selectedPlaylistIdx = 0;
                return {
                    head: '你的歌单',
                    sub: gate || (pls.length ? pls.length + ' 个歌单' : (spotify.isLoadingPlaylists || spotify.syncing ? '正在加载歌单…' : '还没有歌单')),
                    total: pls.length,
                    play: null, shuffle: null,
                    refresh: () => runBusy('playlists', () => spotify.fetchPlaylists()),
                    row: (i) => {
                        const pl = pls[i];
                        return {
                            a: (playingFrom(pl) ? (spotify.isPlaying ? '▶ ' : '⏸ ') : '') + (pl.name || ''),
                            b: (pl.trackCount || 0) + ' 首' + (pl.description ? '  ·  ' + pl.description : ''),
                        };
                    },
                    open: (i) => {
                        selectedPlaylistIdx = i;
                        listMode = 'tracks'; listOffset = 0;
                        spotify.selectPlaylist(pls[i]);
                        spotify.ensureTracks(pls[i]);
                    },
                };
            }
            if (listMode === 'tracks') {
                const pls = spotify.getPlaylists() || [];
                const pl = pls[selectedPlaylistIdx] || spotify.currentPlaylist;
                if (pl) spotify.ensureTracks(pl);
                const tracks = (pl && pl.tracks) || [];
                const total = pl ? (pl.trackCount || tracks.length) : 0;
                const runtime = fmtTotalRuntime(tracks);
                return {
                    head: pl ? (pl.name || '歌单') : '歌单',
                    sub: gate || (tracks.length
                        ? total + ' 首' + (runtime ? '  ·  ' + runtime : '') + (pl && pl.description ? '  ·  ' + pl.description : '')
                        : (pl && pl.tracksLoaded ? '这个歌单没有能在这里播的歌' : '正在加载歌曲…')),
                    total: tracks.length,
                    play: pl && tracks.length ? {
                        label: playingFrom(pl) && spotify.isPlaying ? '暂停' : '播放',
                        run: () => {
                            if (playingFrom(pl)) runBusy('transport', () => spotify.togglePlay(), 'play');
                            else runBusy('start', () => spotify.playPlaylist(pl, false), 'pl_play:' + pl.id);
                        },
                    } : null,
                    shuffle: pl && tracks.length ? {
                        label: '随机播放' + (spotify.shuffle && playingFrom(pl) ? '（开）' : ''),
                        run: () => runBusy('start', () => spotify.playPlaylist(pl, true), 'pl_shuf:' + pl.id),
                    } : null,
                    refresh: pl ? () => { pl.tracksLoaded = false; spotify.ensureTracks(pl); } : null,
                    row: (i) => trackRow(tracks[i], i),
                    open: (i) => runBusy('start', () => spotify.playTrack(pl, i), 'trk:' + i),
                    more: () => { if (pl && spotify.hasMoreTracks(pl)) spotify.loadMoreTracks(pl); },
                };
            }
            if (listMode === 'liked') {
                const liked = likedList();
                const total = spotify.likedTotal || liked.length;
                const playingLiked = /:collection$/.test(spotify.contextUri || '')
                    || (!spotify.isOnline && spotify.currentPlaylist && spotify.currentPlaylist.id === 'pl_liked');
                return {
                    head: '喜欢的歌曲',
                    sub: gate || (total ? total + ' 首' : (spotify.isLoadingLiked || spotify.syncing ? '正在加载…' : '还没有喜欢的歌曲')),
                    total: liked.length,
                    play: liked.length ? {
                        label: playingLiked && spotify.isPlaying ? '暂停' : '播放',
                        run: () => {
                            if (playingLiked) runBusy('transport', () => spotify.togglePlay(), 'play');
                            else runBusy('start', () => spotify.playLiked(false), 'liked_play');
                        },
                    } : null,
                    shuffle: liked.length ? {
                        label: '随机播放' + (spotify.shuffle && playingLiked ? '（开）' : ''),
                        run: () => runBusy('start', () => spotify.playLiked(true), 'liked_shuf'),
                    } : null,
                    refresh: () => runBusy('liked', () => spotify.fetchLikedSongs()),
                    row: (i) => trackRow(liked[i], i),
                    open: (i) => runBusy('start', () => spotify.playLikedSong(i), 'liked:' + i),
                    more: () => { if (spotify.hasMoreLiked && spotify.hasMoreLiked()) spotify.loadMoreLiked(); },
                };
            }
            const queue = upNext();
            return {
                head: '接下来',
                sub: gate || (queue.length ? queue.length + ' 首' : '队列是空的'),
                total: queue.length,
                play: null, shuffle: null,
                refresh: () => runBusy('queue', () => spotify.fetchQueue()),
                row: (i) => trackRow(queue[i], i),
                open: (i) => playUpcoming(queue[i]),
            };
        }

        function syncList() {
            const model = listModel();
            if (listOffset >= model.total && model.total > 0) listOffset = Math.max(0, model.total - LIST_ROWS);
            if (listOffset < 0) listOffset = 0;
            setText('LIST_HEAD', model.head);
            const from = model.total ? listOffset + 1 : 0;
            const to = Math.min(model.total, listOffset + LIST_ROWS);
            setText('LIST_SUB', model.sub + (model.total > LIST_ROWS ? '  ·  ' + from + '–' + to + ' / ' + model.total : ''));
            setText('LIST_STATUS', noticeText());
            setText('LIST_PLAY', model.play ? model.play.label : '播放');
            setText('LIST_SHUFFLE', model.shuffle ? model.shuffle.label : '随机播放');
            setEnabled('LIST_PLAY', !!model.play);
            setEnabled('LIST_SHUFFLE', !!model.shuffle);
            setEnabled('LIST_PREV_PAGE', listOffset > 0);
            setEnabled('LIST_NEXT_PAGE', listOffset + LIST_ROWS < model.total || !!model.more);
            for (let r = 0; r < LIST_ROWS; r++) {
                const i = listOffset + r;
                if (i < model.total) {
                    const row = model.row(i);
                    setRow('LIST_' + r, row.a, row.b);
                    setVisible('LIST_' + r, true);
                } else {
                    setRow('LIST_' + r, '', '');
                    setVisible('LIST_' + r, false);
                }
            }
            return model;
        }

        function syncConnect() {
            const isAuthed = spotify.isAuthenticated();
            if (!isAuthed) showPhoneQr = false;
            const prof = spotify.profile;
            const plan = prof && prof.product ? prof.product.charAt(0).toUpperCase() + prof.product.slice(1) : '';
            setText('CON_HEAD', '连接与设备');
            setText('CON_ACCOUNT', isAuthed
                ? '账号：' + (prof ? prof.name : '已登录') + (plan ? '  ·  ' + plan : '')
                : '未连接账号');
            setText('CON_PLAN', isAuthed
                ? '音乐库：' + (spotify.playlists || []).length + ' 个歌单 · ' + (spotify.likedTotal || (spotify.likedSongs || []).length) + ' 首喜欢'
                : '手机扫码登录 Spotify');
            setText('CON_STATUS', noticeText() || gateText()
                || (spotify.activeDevice ? (spotify.isPlaying ? '正在播放：' : '已暂停：') + spotify.activeDevice : '没设备：在手机打开 Spotify'));
            const showQr = !isAuthed || showPhoneQr;
            setText('CON_CODE', showQr ? '配对码：' + cloudPair.getShortCode() : '在手机上断开或切换账号');
            setText('CON_URL', showQr ? 'hexlay.github.io/.../pair.html' : '');
            setText('CON_QRBTN', isAuthed ? (showPhoneQr ? '返回账号' : '显示手机二维码') : '刷新二维码');
            setText('CON_DEMO', isOnlineMode() ? '用演示模式' : '用在线模式');
            setVisible('CON_QR', showQr);
            if (showQr) drawQr();
            const devices = (spotify.getDevices() || []).slice()
                .sort((x, y) => (y.isActive ? 1 : 0) - (x.isActive ? 1 : 0)).slice(0, DEV_ROWS);
            for (let r = 0; r < DEV_ROWS; r++) {
                const dev = devices[r];
                if (dev) {
                    const vol = typeof dev.volume === 'number' ? '  ·  音量 ' + dev.volume + '%' : '';
                    setRow('CON_DEV' + r, dev.name || '',
                        (dev.isActive ? (spotify.isPlaying ? '使用中 · 车机播放' : '使用中 · 车机已暂停') : (dev.type || '') + '  ·  点这里播') + vol);
                    setVisible('CON_DEV' + r, true);
                } else {
                    setRow('CON_DEV' + r, r === 0 ? (isBusy('devices') ? '正在找设备…' : '没找到 Spotify 设备') : '',
                        r === 0 ? '在手机、电脑或音箱打开 Spotify' : '');
                    setVisible('CON_DEV' + r, r === 0);
                }
            }
            return devices;
        }

        function drawQr() {
            const url = cloudPair.getPairingUrl();
            if (qrShownUrl === url && cachedQr) return;
            if (!cachedQr || cachedQrUrl !== url) {
                try { cachedQr = qrcodegen.QrCode.encodeText(url, qrcodegen.QrCode.Ecc.MEDIUM); cachedQrUrl = url; }
                catch (e) { cachedQr = null; }
            }
            if (!cachedQr) return;
            const size = 360, modPx = Math.floor(size / cachedQr.size), actual = modPx * cachedQr.size;
            const cv = ctx.canvas(actual + 24, actual + 24).clear('#ffffff');
            G.qrCode(cv, cachedQr, url, 12, 12, modPx);
            qrShownUrl = url;
            ui.image('CON_QR', cv);
        }

        function syncAll() {
            spotify.tick();
            const trk = spotify.currentTrack;
            if (trk && trk.albumArt) artManager.load(trk.albumArt);
            else if (artManager.hasArt) artManager.load(null);

            setText('HOME_TITLE', trk ? trk.title : '没有在播放');
            setText('HOME_ARTIST', trk ? (trk.artist || '') + (trk.album ? '  ·  ' + trk.album : '') : '从歌单或喜欢的歌曲点一首');
            setText('HOME_STATUS', noticeText() || gateText()
                || (trk ? qualityText() + '  ·  ' + fmtTime(spotify.progressMs) + ' / ' + fmtTime(trk.durationMs)
                    + (spotify.activeDevice ? '  ·  ' + spotify.activeDevice : '') : ''));
            setText('HOME_PLAY', spotify.isPlaying ? '暂停' : '播放');
            setText('HOME_SHUFFLE', '随机播放：' + (spotify.shuffle ? '开' : '关'));
            setText('HOME_REPEAT', '循环：' + (spotify.repeat === 'track' ? '单曲' : spotify.repeat === 'context' ? '列表' : '关'));
            setText('HOME_LIKE', spotify.isCurrentLiked ? '已喜欢' : '喜欢');

            syncList();
            syncConnect();

            let lyric = '';
            if (spotify.lyrics) {
                const at = spotify.lyrics.at(spotify.progressMs);
                if (at && at.current) lyric = at.current.text || '';
                else if (spotify.lyrics.state === 'loading') lyric = '歌词加载中…';
            }
            setText('NP_LYRIC', lyric);
            setText('NP_TITLE', trk ? trk.title : '没有在播放');
            setText('NP_ARTIST', trk ? (trk.artist || '') + (trk.album ? '  ·  ' + trk.album : '') : '');
            setText('NP_QUALITY', noticeText() || gateText() || (trk ? qualityText() + '  ·  ' + fmtTime(spotify.progressMs) + ' / ' + fmtTime(trk.durationMs)
                + (spotify.activeDevice ? '  ·  ' + spotify.activeDevice : '') : ''));
            setText('NP_PLAY', spotify.isPlaying ? '暂停' : '播放');
            setText('NP_SHUFFLE', '随机播放：' + (spotify.shuffle ? '开' : '关'));
            setText('NP_REPEAT', '循环：' + (spotify.repeat === 'track' ? '单曲' : spotify.repeat === 'context' ? '列表' : '关'));
            setText('NP_LIKE', spotify.isCurrentLiked ? '已喜欢' : '喜欢');
        }

        /* ---- cover canvas: artwork + background effects + icon controls, no text ---- */
        let spectrumSeed = 0, lastTrackId = null, trackSlideAt = 0;
        const TRACK_SLIDE_MS = 340;
        function drawCover(cv, t) {
            spectrumSeed += 0.08;
            const curTrk = spotify.currentTrack, isPlaying = spotify.isPlaying;
            const ex = cv.extra || 0, gpu = !!cv.place, bottom = 512 + ex;
            const selC = S.sel(t), acc = S.acc(t), crit = S.critC(t);
            const tid = curTrk ? curTrk.id : null;
            if (tid && lastTrackId && tid !== lastTrackId) trackSlideAt = Date.now();
            lastTrackId = tid;
            const slideRaw = trackSlideAt ? Math.max(0, 1 - (Date.now() - trackSlideAt) / TRACK_SLIDE_MS) : 0;
            const slide = slideRaw * slideRaw * (3 - 2 * slideRaw);

            const bgMode = settings.get('bg') || 'fluid', bgT = Date.now() / 1000;
            if (bgMode === 'black') {
                cv.fillRect(0, 0, W, bottom, '#000000');
            } else if (bgMode === 'visualizer') {
                cv.fillRect(0, 0, W, bottom, '#05070a');
                if (gpu) {
                    S.softEllipse(cv, W * (0.5 + 0.18 * Math.sin(bgT * 0.11)), bottom * 0.72, 620, 240, acc, 0.16);
                    S.softEllipse(cv, W * (0.5 - 0.22 * Math.cos(bgT * 0.07)), bottom * 0.3, 520, 200, selC, 0.12);
                }
                const bars = 72, bw = W / bars, amp = isPlaying ? 1 : 0.05;
                for (let i = 0; i < bars; i++) {
                    const v = Math.abs(Math.sin(bgT * 2.1 + i * 0.55) * 0.55
                        + Math.sin(bgT * 3.7 + i * 1.31) * 0.3 + Math.sin(bgT * 1.3 + i * 0.21) * 0.35);
                    const bh = Math.max(4, v * bottom * 0.52 * amp);
                    cv.roundRect(i * bw + 2, bottom - bh, bw - 4, bh, 3, withAlpha(acc, 0.16 + v * 0.3));
                }
                S.shadeY(cv, 0, 0, W, bottom * 0.55, '#05070a', 0.55, 0);
            } else if (gpu && curTrk && artManager.hasArt) {
                cv.clip(0, 0, W, bottom);
                if (bgMode === 'animated') {
                    const zoom = 1920 * (1.06 + 0.05 * Math.sin(bgT * 0.09));
                    cv.image(ART_GROUND_ID, (W - zoom) / 2 + 46 * Math.sin(bgT * 0.05),
                        -620 - (zoom - 1920) / 2 + 30 * Math.cos(bgT * 0.04), zoom, zoom, 0);
                } else if (bgMode === 'fluid') {
                    cv.image(ART_GROUND_ID, -220 + 60 * Math.sin(bgT * 0.06),
                        -660 + 44 * Math.cos(bgT * 0.045), 2040, 2040, 0);
                } else {
                    cv.image(ART_GROUND_ID, -160, -620, 1920, 1920, 0);
                }
                cv.noclip();
                if (bgMode === 'fluid') {
                    S.softEllipse(cv, W * (0.28 + 0.16 * Math.sin(bgT * 0.13)), bottom * (0.34 + 0.2 * Math.cos(bgT * 0.09)), 560, 260, acc, 0.2);
                    S.softEllipse(cv, W * (0.74 + 0.14 * Math.cos(bgT * 0.1)), bottom * (0.62 + 0.18 * Math.sin(bgT * 0.08)), 620, 280, selC, 0.16);
                    S.softEllipse(cv, W * (0.52 + 0.2 * Math.sin(bgT * 0.07 + 2)), bottom * (0.16 + 0.12 * Math.cos(bgT * 0.12)), 440, 200, '#ffffff', 0.07);
                }
                S.shadeY(cv, 0, bottom - 220, W, 220, t.bg, 0, 0.9);
            } else if (bgMode === 'fluid' || bgMode === 'animated') {
                S.shadeX(cv, 0, 0, W, bottom, acc, 0.1 + 0.05 * Math.sin(bgT * 0.13), 0.02);
                S.shadeY(cv, 0, 0, W, bottom, selC, 0.02, 0.1 + 0.05 * Math.cos(bgT * 0.09));
            }
            if (!curTrk) return;

            const artX = 56, artY = 72;
            const artSz = Math.max(216, Math.min(340, bottom - artY - 54)), artR = 6;
            const coverOff = Math.round(slide * 18);
            if (gpu) {
                S.softEllipse(cv, artX + coverOff + artSz / 2, artY + artSz + 10, artSz * 0.52, 22, '#000000', 0.78);
                S.softRect(cv, artX + coverOff + 16, artY + 32, artSz - 32, artSz - 24, 34, '#000000', 0.65);
            }
            if (artManager.hasArt) cv.image(ART_IMG_ID, artX + coverOff, artY, artSz, artSz, artR);
            else {
                cv.roundRect(artX + coverOff, artY, artSz, artSz, artR, t.track);
                drawMiniEqualizer(cv, artX + coverOff + artSz / 2, artY + artSz / 2, isPlaying ? acc : t.dim, isPlaying, spectrumSeed);
            }
            cv.strokeRoundRect(artX + coverOff + 0.5, artY + 0.5, artSz - 1, artSz - 1, artR, 1, withAlpha('#ffffff', 0.14));

            // progress + icon controls (words for these are on the native pages)
            const mx = artX + artSz + 38, mw = 994 - mx;
            const playR = 34, hit = 58, iconSz = 24, gap = 18;
            const cy = Math.round(bottom - playR - 36);
            const progY = cy - playR - 44, progW = mw;
            const dur = curTrk.durationMs || 1, pFrac = Math.min(1, Math.max(0, spotify.progressMs / dur));
            S.progress(cv, mx, progY, progW, pFrac, t);
            cv.target(mx - 10, progY - 16, progW + 20, 34, (at) => {
                const to = at && at.w ? (Math.max(0, Math.min(progW, at.x - 10)) / progW) * dur : spotify.progressMs + 15000;
                runBusy('seek', () => spotify.seek(to));
            }, 'cover_seek', 6);
            let x = mx - 4;
            const plain = (key, id, icon, run, on, busyKey) => {
                const bx = x;
                const busyHere = busyKey ? busyOnId(busyKey, id) : isBusy(key);
                if (busyHere) drawSpinner(cv, bx + hit / 2, cy, 10, on ? selC : '#ffffff');
                else icon(bx + hit / 2, cy, on === undefined ? (isBusy('transport') ? '#6b7280' : '#ffffff') : on ? selC : '#aeb4bd');
                if (on) cv.circle(bx + hit / 2, cy + iconSz * 0.85, 2.5, selC);
                cv.target(bx, cy - hit / 2, hit, hit, run, key, hit / 2);
                x += hit + gap;
            };
            const busyOnId = (key, id) => isBusy(key) && busy[key].id === id;
            plain('cover_shuffle', null, (px, py, c) => drawShuffleIcon(cv, px, py, iconSz, c),
                () => runBusy('cover_shuffle', () => spotify.toggleShuffle()), !!spotify.shuffle);
            plain('cover_prev', 'prev', (px, py, c) => drawPrevIcon(cv, px, py, iconSz, c),
                () => runBusy('transport', () => spotify.prevTrack(), 'prev'), undefined, 'transport');
            const px = x + playR;
            if (gpu) S.softEllipse(cv, px, cy, playR + 20, playR + 20, selC, 0.36);
            cv.arc(px, cy, playR + 3, playR + 5.2, 0, 360, selC);
            cv.circle(px, cy, playR, isBusy('transport') ? withAlpha('#ffffff', 0.6) : '#ffffff');
            if (busyOnId('transport', 'play')) drawSpinner(cv, px, cy, 11, '#0b0c0f', 4);
            else if (isPlaying) drawPauseIcon(cv, px, cy, Math.round(playR * 0.72), '#0b0c0f');
            else drawPlayIcon(cv, px + 2, cy, Math.round(playR * 0.72), '#0b0c0f');
            cv.target(px - playR - 4, cy - playR - 4, (playR + 4) * 2, (playR + 4) * 2,
                () => runBusy('transport', () => spotify.togglePlay(), 'play'), 'cover_play', playR + 4);
            x = px + playR + gap;
            plain('cover_next', 'next', (qx, qy, c) => drawNextIcon(cv, qx, qy, iconSz, c),
                () => runBusy('transport', () => spotify.nextTrack(), 'next'), undefined, 'transport');
            plain('cover_repeat', null, (qx, qy, c) => drawRepeatIcon(cv, qx, qy, iconSz, c, spotify.repeat),
                () => runBusy('cover_repeat', () => spotify.toggleRepeat()), !!(spotify.repeat && spotify.repeat !== 'off'));
            const lx = mx + progW - hit + 4;
            if (isBusy('like')) drawSpinner(cv, lx + hit / 2, cy, 10, crit);
            else drawHeartIcon(cv, lx + hit / 2, cy + 1, iconSz, spotify.isCurrentLiked ? crit : '#aeb4bd', !!spotify.isCurrentLiked);
            cv.target(lx, cy - hit / 2, hit, hit, () => runBusy('like', () => spotify.toggleLikeCurrent()), 'cover_like', hit / 2);

            // up-next covers in depth (tap to play); their names are on the native queue page
            const upcoming = upNext();
            artManager.loadQueue(upcoming.slice(0, 4).map((u) => u.albumArt));
            const qx = 1036, qMax = Math.floor((1564 - qx) / 2.26);
            const q = Math.min(qMax, Math.round(artSz * 0.64));
            const SLOTS = [
                [qx, 112, q],
                [qx + Math.round(q * 0.87), 112 + Math.round(q * 0.055), Math.round(q * 0.71)],
                [qx + Math.round(q * 1.48), 112 + Math.round(q * 0.1), Math.round(q * 0.5)],
                [qx + Math.round(q * 1.9), 112 + Math.round(q * 0.136), Math.round(q * 0.355)],
            ];
            if (upcoming.length) {
                const floorY = SLOTS[0][1] + SLOTS[0][2] + 6;
                S.shadeX(cv, qx - 16, floorY, 1564 - (qx - 16), 1, '#ffffff', 0.12, 0.02);
            }
            const n = Math.min(upcoming.length, gpu ? 4 : 1);
            for (let k = n - 1; k >= 0; k--) {
                const dst = SLOTS[k], src = SLOTS[Math.min(SLOTS.length - 1, k + 1)];
                const sx = Math.round(dst[0] + (src[0] - dst[0]) * slide);
                const sy = Math.round(dst[1] + (src[1] - dst[1]) * slide);
                const s = Math.round(dst[2] + (src[2] - dst[2]) * slide);
                const trk = upcoming[k], cr = Math.max(3, Math.round(s * 0.024));
                if (gpu) S.softEllipse(cv, sx + s / 2, sy + s + 4, s * 0.56, Math.max(8, s * 0.075), '#000000', 0.8);
                if (artManager.hasQueueArt(k)) cv.image(ART_QUEUE_ID + k, sx, sy, s, s, cr);
                else cv.roundRect(sx, sy, s, s, cr, withAlpha('#ffffff', 0.05 - k * 0.01));
                if (k === 0) cv.strokeRoundRect(sx + 0.5, sy + 0.5, s - 1, s - 1, cr, 1, withAlpha('#ffffff', 0.14));
                const x0 = k ? Math.max(dst[0], SLOTS[k - 1][0] + SLOTS[k - 1][2]) : dst[0];
                cv.target(x0, dst[1], dst[0] + dst[2] - x0, dst[2], () => playUpcoming(trk), 'cover_q_' + k, 4);
            }
        }
        async function renderCover() {
            spotify.tick();
            const trk = spotify.currentTrack;
            if (trk && trk.albumArt) artManager.load(trk.albumArt);
            else if (artManager.hasArt) artManager.load(null);
            const t = ctx.theme();
            const cv = ctx.canvas(W, H).clear(t.bg);
            drawCover(cv, t);
            await ui.image('COVER_GFX', cv);
        }


        /* ---- now-playing banner: cover + background + progress, no text ----
         * A graphic row at the top of the native now-playing menu, so the cover
         * and the system-font lyrics are on the same screen. Touch targets do
         * not work in a menu graphic, so no icon controls here (the native
         * buttons below do that); up-next covers are shown for looks. */
        const BW = 1560, BH = 260;
        function drawBanner(cv, t) {
            const curTrk = spotify.currentTrack, isPlaying = spotify.isPlaying;
            const gpu = !!cv.place;
            const selC = S.sel(t), acc = S.acc(t);
            const bgMode = settings.get('bg') || 'fluid', bgT = Date.now() / 1000;
            if (bgMode === 'black') {
                cv.fillRect(0, 0, BW, BH, '#000000');
            } else if (bgMode === 'visualizer') {
                cv.fillRect(0, 0, BW, BH, '#05070a');
                const bars = 72, bw = BW / bars, amp = isPlaying ? 1 : 0.05;
                for (let i = 0; i < bars; i++) {
                    const v = Math.abs(Math.sin(bgT * 2.1 + i * 0.55) * 0.55
                        + Math.sin(bgT * 3.7 + i * 1.31) * 0.3 + Math.sin(bgT * 1.3 + i * 0.21) * 0.35);
                    const bh = Math.max(4, v * BH * 0.62 * amp);
                    cv.roundRect(i * bw + 2, BH - bh, bw - 4, bh, 3, withAlpha(acc, 0.16 + v * 0.3));
                }
            } else if (curTrk && artManager.hasArt) {
                cv.clip(0, 0, BW, BH);
                if (bgMode === 'animated') {
                    const zoom = 1560 * (1.06 + 0.05 * Math.sin(bgT * 0.09));
                    cv.image(ART_GROUND_ID, (BW - zoom) / 2 + 36 * Math.sin(bgT * 0.05),
                        -560 - (zoom - 1560) / 2 + 22 * Math.cos(bgT * 0.04), zoom, zoom, 0);
                } else if (bgMode === 'fluid') {
                    cv.image(ART_GROUND_ID, -180 + 48 * Math.sin(bgT * 0.06),
                        -600 + 34 * Math.cos(bgT * 0.045), 1920, 1920, 0);
                } else {
                    cv.image(ART_GROUND_ID, -180, -560, 1920, 1920, 0);
                }
                cv.noclip();
                if (bgMode === 'fluid') {
                    S.softEllipse(cv, BW * (0.3 + 0.14 * Math.sin(bgT * 0.13)), BH * (0.4 + 0.2 * Math.cos(bgT * 0.09)), 460, 150, acc, 0.2);
                    S.softEllipse(cv, BW * (0.76 + 0.12 * Math.cos(bgT * 0.1)), BH * (0.6 + 0.18 * Math.sin(bgT * 0.08)), 520, 160, selC, 0.16);
                }
                S.shadeY(cv, 0, BH - 110, BW, 110, t.bg, 0, 0.85);
            } else if (bgMode === 'fluid' || bgMode === 'animated') {
                S.shadeX(cv, 0, 0, BW, BH, acc, 0.1 + 0.05 * Math.sin(bgT * 0.13), 0.02);
                S.shadeY(cv, 0, 0, BW, BH, selC, 0.02, 0.1 + 0.05 * Math.cos(bgT * 0.09));
            }
            if (!curTrk) return;
            const artSz = BH - 36, artX = 28, artY = 18, artR = 6;
            if (gpu) S.softRect(cv, artX + 12, artY + 24, artSz - 24, artSz - 18, 30, '#000000', 0.65);
            if (artManager.hasArt) cv.image(ART_IMG_ID, artX, artY, artSz, artSz, artR);
            else {
                cv.roundRect(artX, artY, artSz, artSz, artR, t.track);
                drawMiniEqualizer(cv, artX + artSz / 2, artY + artSz / 2, isPlaying ? acc : t.dim, isPlaying, spectrumSeed);
            }
            cv.strokeRoundRect(artX + 0.5, artY + 0.5, artSz - 1, artSz - 1, artR, 1, withAlpha('#ffffff', 0.14));
            // up-next covers, right side (the lyric line itself is the native
            // system-font row under this banner: menu rows are full width, so
            // a system-font line cannot sit beside the cover inside the image)
            const upcoming = upNext();
            artManager.loadQueue(upcoming.slice(0, 4).map((u) => u.albumArt));
            const q = 150, qx = BW - 28 - q - Math.round(q * 0.62) - Math.round(q * 0.36);
            const SLOTS = [
                [qx, 40, q],
                [qx + Math.round(q * 0.82), 40 + Math.round(q * 0.1), Math.round(q * 0.8)],
                [qx + Math.round(q * 1.42), 40 + Math.round(q * 0.18), Math.round(q * 0.62)],
            ];
            const n = Math.min(upcoming.length, 3);
            for (let k = n - 1; k >= 0; k--) {
                const dst = SLOTS[k], cr = Math.max(3, Math.round(dst[2] * 0.03));
                if (artManager.hasQueueArt(k)) cv.image(ART_QUEUE_ID + k, dst[0], dst[1], dst[2], dst[2], cr);
                else cv.roundRect(dst[0], dst[1], dst[2], dst[2], cr, withAlpha('#ffffff', 0.05 - k * 0.01));
                if (k === 0) cv.strokeRoundRect(dst[0] + 0.5, dst[1] + 0.5, dst[2] - 1, dst[2] - 1, cr, 1, withAlpha('#ffffff', 0.14));
            }
            const mx = artX + artSz + 36, mw = qx - mx - 28;
            const dur = curTrk.durationMs || 1, pFrac = Math.min(1, Math.max(0, spotify.progressMs / dur));
            S.progress(cv, mx, BH - 42, mw, pFrac, t);
            // play state dot by the cover
            cv.circle(artX + artSz - 16, artY + artSz - 16, 13, 'rgba(0,0,0,0.55)');
            if (isPlaying) drawPauseIcon(cv, artX + artSz - 16, artY + artSz - 16, 11, '#ffffff');
            else drawPlayIcon(cv, artX + artSz - 15, artY + artSz - 16, 11, '#ffffff');
        }
        async function renderBanner() {
            spotify.tick();
            const trk = spotify.currentTrack;
            if (trk && trk.albumArt) artManager.load(trk.albumArt);
            else if (artManager.hasArt) artManager.load(null);
            const t = ctx.theme();
            const cv = ctx.canvas(BW, BH).clear(t.bg);
            drawBanner(cv, t);
            await ui.image('NP_ART', cv);
        }

        /* ---- navigation ---- */
        const openList = (mode) => {
            listMode = mode; listOffset = 0;
            syncAll();
            return ui.open('LIST');
        };
        ui.onClick('HOME_PLAYLISTS', () => openList('playlists'));
        ui.onClick('HOME_LIKED', () => openList('liked'));
        ui.onClick('HOME_QUEUE', () => openList('queue'));
        ui.onClick('HOME_NOW', () => { syncAll(); return ui.open('NOWPLAYING'); });
        ui.onClick('HOME_COVER', () => ui.open('COVER'));
        ui.onClick('HOME_CONNECT', () => { syncAll(); return ui.open('CONNECT'); });
        ui.onClick('HOME_PREV', () => runBusy('transport', () => spotify.prevTrack(), 'prev'));
        ui.onClick('HOME_PLAY', () => runBusy('transport', () => spotify.togglePlay(), 'play'));
        ui.onClick('HOME_NEXT', () => runBusy('transport', () => spotify.nextTrack(), 'next'));
        ui.onClick('HOME_SHUFFLE', () => runBusy('shuffle', () => spotify.toggleShuffle()));
        ui.onClick('HOME_REPEAT', () => runBusy('repeat', () => spotify.toggleRepeat()));
        ui.onClick('HOME_LIKE', () => runBusy('like', () => spotify.toggleLikeCurrent()));

        for (let r = 0; r < LIST_ROWS; r++) {
            ((row) => ui.onClick('LIST_' + row, () => {
                const model = listModel();
                const i = listOffset + row;
                if (i < model.total) { model.open(i); syncAll(); }
            }))(r);
        }
        ui.onClick('LIST_PLAY', () => { const m = listModel(); if (m.play) m.play.run(); });
        ui.onClick('LIST_SHUFFLE', () => { const m = listModel(); if (m.shuffle) m.shuffle.run(); });
        ui.onClick('LIST_REFRESH', () => { const m = listModel(); if (m.refresh) m.refresh(); syncAll(); });
        ui.onClick('LIST_PREV_PAGE', () => { listOffset = Math.max(0, listOffset - LIST_ROWS); syncAll(); });
        ui.onClick('LIST_NEXT_PAGE', () => {
            const m = listModel();
            if (listOffset + LIST_ROWS < m.total) listOffset += LIST_ROWS;
            else if (m.more) m.more();
            syncAll();
        });
        ui.onClick('LIST_NOW', () => { syncAll(); return ui.open('NOWPLAYING'); });
        ui.onClick('LIST_BACK', () => {
            if (listMode === 'tracks') { listMode = 'playlists'; listOffset = 0; syncAll(); return null; }
            return ui.close('LIST');
        });

        ui.onClick('NP_BACK', () => ui.close('NOWPLAYING'));
        ui.onClick('NP_COVER', () => ui.open('COVER'));
        ui.onClick('NP_QUEUE', () => openList('queue'));
        ui.onClick('NP_PREV', () => runBusy('transport', () => spotify.prevTrack(), 'prev'));
        ui.onClick('NP_PLAY', () => runBusy('transport', () => spotify.togglePlay(), 'play'));
        ui.onClick('NP_NEXTBTN', () => runBusy('transport', () => spotify.nextTrack(), 'next'));
        ui.onClick('NP_SHUFFLE', () => runBusy('shuffle', () => spotify.toggleShuffle()));
        ui.onClick('NP_REPEAT', () => runBusy('repeat', () => spotify.toggleRepeat()));
        ui.onClick('NP_LIKE', () => runBusy('like', () => spotify.toggleLikeCurrent()));

        for (let r = 0; r < DEV_ROWS; r++) {
            ((row) => ui.onClick('CON_DEV' + row, () => {
                const devices = syncConnect();
                const dev = devices[row];
                if (dev && !dev.isActive) runBusy('transfer', () => spotify.transferToDevice(dev.id), dev.id);
            }))(r);
        }
        ui.onClick('CON_QRBTN', () => {
            if (spotify.isAuthenticated()) showPhoneQr = !showPhoneQr;
            qrShownUrl = null;
            syncAll();
        });
        ui.onClick('CON_REFRESH', () => runBusy('devices', () => spotify.fetchDevices()));
        ui.onClick('CON_NET', () => runBusy('net', () => spotify.checkInternetConnection()));
        ui.onClick('CON_DEMO', () => settings.set('demo', isOnlineMode() ? 'on' : 'off'));
        ui.onClick('CON_BACK', () => ui.close('CONNECT'));

        ui.onClick('BTN_COVER_BACK', () => ui.close('COVER'));
        ui.onClick('BTN_COVER_NOW', () => { syncAll(); return ui.open('NOWPLAYING'); });
        ui.onClick('BTN_COVER_LIST', () => openList('playlists'));

        setInterval(syncAll, 500);
        ctx.loop('COVER', 15, renderCover, { maxFps: () => (spotify.isPlaying ? 30 : 10) });
        ctx.loop('NOWPLAYING', 6, renderBanner, { maxFps: 6 });
        if (ctx.onLayout) ctx.onLayout(() => { syncAll(); });
        syncAll();
        log.info('Spotify app ready (native system-font text)');
    }
});
