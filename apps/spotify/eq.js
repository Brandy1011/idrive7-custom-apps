'use strict';
/*
 * His Vitrine 15-band EQ preset, applied to the mgu-equalizer-dsp service
 * (NamelsMissing/mgu-apps Equalizer) over its control socket when that
 * service is installed. That DSP filters CarPlay audio, so the Spotify
 * Connect fallback path gets this EQ. The in-car FLAC path plays through
 * BMW's MediaPlayer, which has no DSP insertion point: EQ does not apply
 * there (documented limitation, not silently claimed).
 */
const net = require('net');
const path = require('path');

const FREQUENCIES = [25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000];
// G38 gufeng preset set in Vitrine 2026-12-20 (phone-verified by the user)
const GAINS = [0, 2, 3, 2, 1, 0, -2, -1, 0, 1, 2, 1, 2, 2, 1];
const PREAMP_DB = -3;

function preset(enabled) {
    return { enabled: enabled !== false, preampDb: PREAMP_DB, autoHeadroom: true,
        bands: FREQUENCIES.map((frequencyHz, i) => ({ frequencyHz, gainDb: GAINS[i], q: 1.4, type: 'peak' })) };
}

function request(op, runtime) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(path.join(runtime || '/run/mgu-equalizer-dsp', 'control.sock'));
        let buf = '', done = false;
        const finish = (e, result) => { if (!done) { done = true; clearTimeout(timer); socket.destroy(); e ? reject(e) : resolve(result); } };
        const timer = setTimeout(() => finish(new Error('DSP service timeout')), 2000);
        socket.on('connect', () => socket.write(JSON.stringify(op) + '\n'));
        socket.on('error', (e) => finish(e));
        socket.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            const nl = buf.indexOf('\n'); if (nl < 0) return;
            try {
                const r = JSON.parse(buf.slice(0, nl));
                if (!r.ok) throw new Error(r.error || 'DSP error');
                finish(null, r.data);
            } catch (e) { finish(e); }
        });
    });
}

/** Apply (or disable) the preset if the DSP service answers; resolves status text. */
async function applyPreset(log, enabled) {
    try {
        const status = await request({ op: 'get' });
        const revision = status && status.revision;
        await request({ op: 'set', config: preset(enabled), expectedRevision: revision });
        if (log) log.info('[eq] Vitrine 15-band preset ' + (enabled === false ? 'disabled' : 'applied'));
        return enabled === false ? 'EQ 已关' : 'EQ 已应用（CarPlay 兜底）';
    } catch (e) {
        if (log) log.info('[eq] DSP service not available: ' + (e.message || e));
        return 'EQ 服务未装';
    }
}

module.exports = { preset, applyPreset, FREQUENCIES, GAINS, PREAMP_DB };
