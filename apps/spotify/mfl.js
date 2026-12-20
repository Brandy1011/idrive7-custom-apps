'use strict';
/*
 * Steering-wheel (MFL) knurl decoder for the car player.
 * Signal: de.bmw.infotainment.controlelements.SteeringWheelPushButton
 *   statusRotarySteps.operationStepsKnurlSteeringWheel
 *     127 idle, above = scroll one way, below = the other, 255 invalid
 *   statusRotaryPress.operationPushButtonKnurlSteeringWheel
 *     contains GEDRUECKT while pressed
 *   statusSearchSwitch1.operationPushButtonAudioAutomaticTuningSteeringWheel
 *     skip strings (VORWAERTS/RUECKWAERTS style)
 * Emits 'next' | 'prev' | 'toggle'. Debounced: one action per gesture,
 * held press fires once. Only used while the car player sounds, so the
 * wheel keeps controlling CarPlay natively the rest of the time.
 */
function createMfl(onAction) {
    let lastScrollAt = 0, lastPressAt = 0, held = false, lastSkip = '';
    const fire = (a) => { try { onAction(a); } catch (_) {} };
    return {
        steps(v, now) {
            const n = v && Number(v.operationStepsKnurlSteeringWheel);
            if (!isFinite(n) || n === 127 || n === 255) return;
            const t = now || Date.now();
            if (t - lastScrollAt < 300) return;
            lastScrollAt = t;
            fire(n > 127 ? 'prev' : 'next');
        },
        press(v, now) {
            const s = String((v && v.operationPushButtonKnurlSteeringWheel) || '').toUpperCase();
            const down = s.indexOf('GEDRUECKT') >= 0;
            if (!down) { held = false; return; }
            if (held) return;
            held = true;
            const t = now || Date.now();
            if (t - lastPressAt < 350) return;
            lastPressAt = t;
            fire('toggle');
        },
        skip(v, now) {
            const s = String((v && v.operationPushButtonAudioAutomaticTuningSteeringWheel) || '').toUpperCase();
            if (!s || s === lastSkip) return;
            lastSkip = s;
            if (/KEINE|UNGUELTIG|INIT/.test(s)) return;
            const t = now || Date.now();
            if (t - lastScrollAt < 300) return;
            if (/VOR|NEXT|AUF|RECHTS/.test(s)) { lastScrollAt = t; fire('next'); }
            else if (/RUECK|PREV|AB|LINKS/.test(s)) { lastScrollAt = t; fire('prev'); }
        },
    };
}
module.exports = { createMfl };
