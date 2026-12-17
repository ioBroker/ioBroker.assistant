'use strict';
// Integration test: ESPHome voice satellites — wire framing, end-of-speech detection, the media
// server, and the whole wake→STT→answer→TTS pipeline against a fake device over loopback TCP.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { pb, encode, decode, registrySize } = require('../../build/lib/voice/esphomeProto.js');
const { SpeechDetector, rms } = require('../../build/lib/voice/vad.js');
const { MediaServer } = require('../../build/lib/voice/mediaServer.js');
const {
    EsphomeSatellites,
    speechLevelOf,
    DEFAULT_SPEECH_LEVEL,
    yesNoWord,
    confirmAnswerOf,
    displayLanguageOption,
} = require('../../build/lib/voice/esphome.js');
const { prepareWakeWord } = require('../../build/lib/voice/wakeWords.js');
const { microModel } = require('./tfliteModel.js');

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

// ── wire framing ────────────────────────────────────────────────────────────

test('registry covers the VoiceAssistant message ids the satellite uses', () => {
    // The whole point of not using the library's own id table: it stops before these.
    for (const name of [
        'SubscribeVoiceAssistantRequest',
        'VoiceAssistantRequest',
        'VoiceAssistantResponse',
        'VoiceAssistantEventResponse',
        'VoiceAssistantAudio',
        'VoiceAssistantAnnounceRequest',
        'VoiceAssistantAnnounceFinished',
        'VoiceAssistantConfigurationRequest',
        'VoiceAssistantConfigurationResponse',
    ]) {
        const message = new pb[name]();
        assert.doesNotThrow(() => encode(message), `${name} has no wire id`);
    }
    assert.ok(registrySize > 120, `registry looks short: ${registrySize}`);
});

test('encode/decode round-trips a message', () => {
    const hello = new pb.HelloRequest();
    hello.setClientInfo('ioBroker.assistant');
    hello.setApiVersionMajor(1);
    hello.setApiVersionMinor(10);

    const { frames, rest } = decode(encode(hello));
    assert.equal(rest.length, 0);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].name, 'HelloRequest');
    assert.equal(frames[0].message.getClientInfo(), 'ioBroker.assistant');
});

test('decode keeps a partial frame in the tail and resumes on the next chunk', () => {
    const audio = new pb.VoiceAssistantAudio();
    audio.setData(Buffer.alloc(64, 7));
    const full = encode(audio);

    const first = decode(full.subarray(0, 10));
    assert.equal(first.frames.length, 0);
    assert.equal(first.rest.length, 10);

    const second = decode(Buffer.concat([first.rest, full.subarray(10)]));
    assert.equal(second.frames.length, 1);
    assert.equal(second.rest.length, 0);
    assert.equal(Buffer.from(second.frames[0].message.getData_asU8()).length, 64);
});

test('an unknown message id is skipped by its length instead of stalling the stream', () => {
    // A frame with id 250 (nothing we know), followed by a real one. 250 needs a two-byte varint.
    const unknown = Buffer.from([0, 3, 0xfa, 0x01, 1, 2, 3]);
    const ping = encode(new pb.PingRequest());

    const { frames, rest } = decode(Buffer.concat([unknown, ping]));
    assert.equal(rest.length, 0, 'the stream must not stall on an unknown id');
    assert.equal(frames.length, 2);
    assert.equal(frames[0].name, null);
    assert.equal(frames[1].name, 'PingRequest');
});

test('an encrypted device is reported as such rather than as garbage', () => {
    assert.throws(() => decode(Buffer.from([1, 0, 0])), /encrypted/);
});

// ── end-of-speech detection ─────────────────────────────────────────────────

/** One 30 ms frame at 16 kHz: loud noise when talking, near-silence otherwise. */
function micFrame(talking) {
    const buf = Buffer.alloc(480 * 2);
    for (let i = 0; i < 480; i++) {
        buf.writeInt16LE(Math.round((Math.random() * 2 - 1) * (talking ? 6000 : 50)), i * 2);
    }
    return buf;
}

test('rms separates speech from room noise', () => {
    assert.ok(rms(micFrame(true)) > 700);
    assert.ok(rms(micFrame(false)) < 400);
});

test('SpeechDetector ends the utterance after the configured silence', () => {
    const detector = new SpeechDetector({ silenceMs: 300, maxMs: 10000 });
    let verdict = null;
    for (let i = 0; i < 20 && !verdict; i++) {
        verdict = detector.push(micFrame(true));
    }
    assert.equal(verdict, null, 'must not end while speech continues');
    assert.ok(detector.sawSpeech);

    for (let i = 0; i < 20 && !verdict; i++) {
        verdict = detector.push(micFrame(false));
    }
    assert.equal(verdict, 'speech-end');
});

test('SpeechDetector gives up at maxMs when the room never falls quiet', () => {
    const detector = new SpeechDetector({ silenceMs: 100000, maxMs: 300 });
    let verdict = null;
    for (let i = 0; i < 20 && !verdict; i++) {
        verdict = detector.push(micFrame(true));
    }
    assert.equal(verdict, 'timeout');
});

test('pure silence never counts as speech', () => {
    const detector = new SpeechDetector({ silenceMs: 100 });
    for (let i = 0; i < 20; i++) {
        detector.push(micFrame(false));
    }
    assert.equal(detector.sawSpeech, false);
});

// ── adaptive gate (levels taken from a real ThirdReality capture) ───────────

/** One 30 ms frame at 16 kHz with a given RMS, so thresholds can be exercised exactly. */
function frameAt(targetRms) {
    const buf = Buffer.alloc(480 * 2);
    // Uniform noise in ±a has RMS a/√3.
    const a = targetRms * Math.sqrt(3);
    for (let i = 0; i < 480; i++) {
        buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round((Math.random() * 2 - 1) * a))), i * 2);
    }
    return buf;
}

const CHIRP_RMS = 16000; // the device's wake acknowledgement, heard on its own mic
const SPEECH_RMS = 420; // measured speech level on the same device
const ROOM_RMS = 15; // between words

test('a pause for thought does not end a long request, but a short command still closes fast', () => {
    const opts = { adaptive: true, silenceMs: 300, longSilenceMs: 600, longAfterMs: 1500 };
    const run = (speechFrames, pauseFrames) => {
        const detector = new SpeechDetector(opts);
        let verdict = null;
        for (let i = 0; i < 10; i++) {
            verdict ||= detector.push(frameAt(ROOM_RMS)); // 300 ms before anybody speaks
        }
        for (let i = 0; i < speechFrames; i++) {
            verdict ||= detector.push(frameAt(SPEECH_RMS));
        }
        for (let i = 0; i < pauseFrames; i++) {
            verdict ||= detector.push(frameAt(ROOM_RMS));
        }
        return { detector, verdict };
    };

    const command = run(20, 10); // 0.6 s "Licht an", 0.3 s quiet
    assert.equal(command.verdict, 'speech-end', 'a short command ends after the normal silence');
    assert.equal(command.detector.speechStartMs, 300, 'speech start is where the first loud frame began');

    const thinking = run(60, 10); // 1.8 s of a longer request, then the same 0.3 s pause
    assert.equal(thinking.verdict, null, 'the same pause does not end a long request');
    assert.equal(thinking.detector.requiredSilenceMs, 600);
    const report = thinking.detector.report();
    assert.equal(report.speechStartMs, 300);
    assert.equal(report.silenceMs, 600, 'the report says which silence applied');

    const done = run(60, 20); // ... and a real end of 0.6 s still closes it
    assert.equal(done.verdict, 'speech-end');
});

test('skipMs keeps the wake chirp from counting as speech', () => {
    const detector = new SpeechDetector({ skipMs: 300, adaptive: true, silenceMs: 100000 });
    for (let i = 0; i < 10; i++) {
        detector.push(frameAt(CHIRP_RMS)); // 10 × 30 ms = exactly the skipped lead-in
    }
    assert.equal(detector.sawSpeech, false, 'the chirp alone must not look like speech');
    for (let i = 0; i < 20; i++) {
        detector.push(frameAt(ROOM_RMS));
    }
    assert.equal(detector.sawSpeech, false, 'a wake word with no speech after it stays empty');
});

test('adaptive gate hears speech that the fixed thresholds would miss', () => {
    // The old gate, fed the voice alone: this is what it can actually hear.
    const fixed = new SpeechDetector({ silenceMs: 100000 });
    // The old gate, fed the whole stream: the chirp is the only thing that ever reached 700.
    const fixedWithChirp = new SpeechDetector({ silenceMs: 100000 });
    const adaptive = new SpeechDetector({ skipMs: 300, adaptive: true, silenceMs: 100000 });
    for (const d of [fixedWithChirp, adaptive]) {
        for (let i = 0; i < 10; i++) {
            d.push(frameAt(CHIRP_RMS));
        }
    }
    for (const d of [fixed, fixedWithChirp, adaptive]) {
        for (let i = 0; i < 10; i++) {
            d.push(frameAt(ROOM_RMS));
        }
    }
    // The threshold that decides is the one in force when the speech arrives, so check it here.
    assert.ok(
        adaptive.startLevel < SPEECH_RMS,
        `gate must sit below the measured speech level, was ${adaptive.startLevel}`,
    );
    for (const d of [fixed, fixedWithChirp, adaptive]) {
        for (let i = 0; i < 20; i++) {
            d.push(frameAt(SPEECH_RMS));
        }
    }
    // This is the regression, in two halves: RMS 420 never crosses the fixed 700 …
    assert.equal(fixed.sawSpeech, false, 'fixed thresholds cannot hear speech at this level');
    // … so under the old gate the flag was set by the device's chirp and by nothing else, which made
    // "did anyone actually speak?" unanswerable.
    assert.ok(fixedWithChirp.sawSpeech, 'the old gate was satisfied by the chirp alone');
    assert.ok(adaptive.sawSpeech, 'adaptive gate must detect RMS 420 speech over a quiet room');
    assert.ok(adaptive.endLevel <= adaptive.startLevel, 'hysteresis must be preserved');
    assert.ok(
        adaptive.noiseFloor < ROOM_RMS * 4,
        `noise floor must stay at room level, not follow the voice, got ${adaptive.noiseFloor}`,
    );
});

test('a long utterance does not raise the gate into its own speech', () => {
    // Sustained speech must not pull the floor (and with it endLevel) up to its own level.
    const detector = new SpeechDetector({ skipMs: 300, adaptive: true, silenceMs: 300, maxMs: 600000 });
    for (let i = 0; i < 10; i++) {
        detector.push(frameAt(CHIRP_RMS));
    }
    for (let i = 0; i < 10; i++) {
        detector.push(frameAt(ROOM_RMS));
    }
    let verdict = null;
    for (let i = 0; i < 600 && !verdict; i++) {
        verdict = detector.push(frameAt(SPEECH_RMS)); // 18 s of uninterrupted speech
    }
    assert.equal(verdict, null, 'must not cut off a speaker who simply keeps talking');
    assert.ok(detector.endLevel < SPEECH_RMS, `endLevel drifted up to ${detector.endLevel}`);
});

test('adaptive gate still ends the utterance on silence', () => {
    const detector = new SpeechDetector({ skipMs: 300, adaptive: true, silenceMs: 300, maxMs: 60000 });
    for (let i = 0; i < 10; i++) {
        detector.push(frameAt(CHIRP_RMS));
    }
    let verdict = null;
    for (let i = 0; i < 10 && !verdict; i++) {
        verdict = detector.push(frameAt(ROOM_RMS));
    }
    for (let i = 0; i < 20 && !verdict; i++) {
        verdict = detector.push(frameAt(SPEECH_RMS));
    }
    assert.equal(verdict, null, 'must not end while speech continues');
    for (let i = 0; i < 20 && !verdict; i++) {
        verdict = detector.push(frameAt(ROOM_RMS));
    }
    assert.equal(verdict, 'speech-end');
});

test('a speaker who starts immediately cannot become the noise floor', () => {
    // No pause between chirp and speech: an average over a calibration window would treat the voice
    // itself as room noise and never open the gate again.
    const detector = new SpeechDetector({ skipMs: 300, adaptive: true, silenceMs: 100000 });
    for (let i = 0; i < 10; i++) {
        detector.push(frameAt(CHIRP_RMS));
    }
    for (let i = 0; i < 30; i++) {
        detector.push(frameAt(SPEECH_RMS));
    }
    assert.ok(detector.sawSpeech, 'speech straight after the chirp must still register');
});

const PHONE_SPEECH_RMS = 160; // a phone running a satellite app, normal voice at arm's length (field report)

test('a quiet microphone stays below the default gate, and a lower speech threshold hears it', () => {
    // Phones suppress noise down to digital silence, so the floor sits at 0 and only the minimum decides.
    const run = minStartLevel => {
        const detector = new SpeechDetector({
            skipMs: 300,
            adaptive: true,
            silenceMs: 100000,
            ...(minStartLevel ? { minStartLevel, minEndLevel: Math.round(minStartLevel * 0.6) } : {}),
        });
        for (let i = 0; i < 10; i++) {
            detector.push(Buffer.alloc(960)); // no chirp on a phone, just silence
        }
        // The phone's noise suppression zeroes the gaps between words, which is why the field log showed a
        // noise floor of 0 after 12 s of talking.
        for (let i = 0; i < 40; i++) {
            detector.push(i % 4 === 3 ? Buffer.alloc(960) : frameAt(PHONE_SPEECH_RMS));
        }
        return detector;
    };
    const standard = run(0);
    assert.equal(standard.sawSpeech, false, 'the default gate (250) must not hear the phone');
    assert.equal(standard.startLevel, 250);
    assert.ok(
        standard.analysedPeak >= standard.startLevel * 0.4,
        'the dropped utterance is loud enough to be reported as a voice that was too quiet',
    );
    const lowered = run(100);
    assert.ok(lowered.sawSpeech, 'a threshold of 100 must hear the phone');
    assert.equal(lowered.startLevel, 100);
    assert.equal(lowered.endLevel, 60);
});

test('startTimeoutMs closes a stream in which nobody starts speaking', () => {
    const detector = new SpeechDetector({ skipMs: 300, adaptive: true, startTimeoutMs: 1500, maxMs: 60000 });
    let verdict = null;
    let ms = 0;
    for (; ms < 600 && !verdict; ms += 30) {
        verdict = detector.push(frameAt(ms < 300 ? CHIRP_RMS : ROOM_RMS));
    }
    for (; ms < 10000 && !verdict; ms += 30) {
        verdict = detector.push(frameAt(ROOM_RMS));
    }
    assert.equal(verdict, 'no-speech');
    assert.equal(ms, 1500, 'counted from the start of the stream, the chirp included');
    assert.equal(detector.sawSpeech, false);
});

test('startTimeoutMs does not cut off speech that has started', () => {
    const detector = new SpeechDetector({ skipMs: 300, adaptive: true, startTimeoutMs: 1500, silenceMs: 600 });
    let verdict = null;
    for (let i = 0; i < 20 && !verdict; i++) {
        verdict = detector.push(frameAt(i < 10 ? CHIRP_RMS : ROOM_RMS));
    }
    for (let i = 0; i < 100 && !verdict; i++) {
        verdict = detector.push(frameAt(SPEECH_RMS)); // 3 s of speech, well past the start timeout
    }
    assert.equal(verdict, null, 'a speaker who started in time keeps the mic');
    for (let i = 0; i < 40 && !verdict; i++) {
        verdict = detector.push(frameAt(ROOM_RMS));
    }
    assert.equal(verdict, 'speech-end');
});

test('minSpeechMs: a click crosses the gate but is not speech, a short "да" is', () => {
    const opts = { adaptive: true, silenceMs: 600, minSpeechMs: 200, minStartLevel: 150, minEndLevel: 90 };
    const run = frames => {
        const detector = new SpeechDetector(opts);
        let verdict = null;
        for (let i = 0; i < 10; i++) {
            verdict ||= detector.push(frameAt(ROOM_RMS)); // 300 ms of room before anything happens
        }
        for (const rmsLevel of frames) {
            verdict ||= detector.push(frameAt(rmsLevel));
        }
        for (let i = 0; i < 30; i++) {
            verdict ||= detector.push(frameAt(ROOM_RMS));
        }
        return { detector, verdict };
    };

    // Measured on vitanova after a false wake: one 100 ms sound at RMS 197 against the gate 150.
    const click = run([200, 200, 200]);
    assert.equal(click.detector.sawSpeech, false, 'a 90 ms click is no request');
    assert.equal(click.verdict, null, 'and therefore nothing to end');
    assert.equal(click.detector.longestSoundMs, 90, 'the log can say how short it was');
    assert.equal(click.detector.report().speechStartMs, undefined);

    const da = run(Array(9).fill(SPEECH_RMS)); // 270 ms
    assert.equal(da.detector.sawSpeech, true, 'the shortest real answer is speech');
    assert.equal(da.detector.speechStartMs, 300, 'speech starts where the sound began, not where it was confirmed');
    assert.equal(da.verdict, 'speech-end');
    assert.equal(da.detector.report().voicedMs, 270);

    // A word with a short dip between its syllables still adds up; the dip already counts as silence.
    const syllables = run([...Array(4).fill(SPEECH_RMS), ...Array(3).fill(ROOM_RMS), ...Array(4).fill(SPEECH_RMS)]);
    assert.equal(syllables.detector.sawSpeech, true);
    assert.equal(syllables.detector.speechStartMs, 300);

    // Two clicks further apart than speechGapMs do not add up to a word.
    const clicks = run([200, 200, ...Array(12).fill(ROOM_RMS), 200, 200, 200]);
    assert.equal(clicks.detector.sawSpeech, false);
});

test('minSpeechMs 0 keeps the first loud frame as speech', () => {
    const detector = new SpeechDetector({ adaptive: true, silenceMs: 600, minStartLevel: 150, minEndLevel: 90 });
    for (let i = 0; i < 10; i++) {
        detector.push(frameAt(ROOM_RMS));
    }
    detector.push(frameAt(200));
    assert.equal(detector.sawSpeech, true);
    assert.equal(detector.speechStartMs, 300);
});

test('analysedPeak leaves out the skipped wake chirp', () => {
    const detector = new SpeechDetector({ skipMs: 300, adaptive: true, silenceMs: 100000 });
    for (let i = 0; i < 10; i++) {
        detector.push(frameAt(CHIRP_RMS));
    }
    for (let i = 0; i < 10; i++) {
        detector.push(frameAt(ROOM_RMS));
    }
    assert.ok(detector.peak > 10000, 'peak includes the chirp');
    assert.ok(detector.analysedPeak < 100, `analysedPeak must not, was ${detector.analysedPeak}`);
});

test('speech already there after the chirp is reported as started during it', () => {
    // vitanova 2026-12-14: talking straight after the wake word, the first judged frame (after the 600 ms chirp and the
    // 150 ms warm-up) already carried speech: "speech from 0.72 s" both times the start of the request was lost.
    const run = (roomFrames, skipMs = 600) => {
        const detector = new SpeechDetector({ skipMs, adaptive: true, silenceMs: 100000 });
        for (let i = 0; i < skipMs / 30; i++) {
            detector.push(frameAt(CHIRP_RMS));
        }
        for (let i = 0; i < roomFrames; i++) {
            detector.push(frameAt(ROOM_RMS));
        }
        for (let i = 0; i < 20; i++) {
            detector.push(frameAt(SPEECH_RMS));
        }
        return detector;
    };
    const atOnce = run(0);
    assert.equal(atOnce.speechStartMs, 720);
    assert.equal(atOnce.speechAtOnce, true);
    assert.equal(atOnce.report().speechAtOnce, true);

    const later = run(15);
    assert.ok(later.speechStartMs > 720, `waited for the chirp (${later.speechStartMs})`);
    assert.equal(later.speechAtOnce, false);
    assert.equal(later.report().speechAtOnce, undefined);

    assert.equal(run(0, 0).speechAtOnce, false, 'no chirp skipped: the margin before the start is enough');
});

test('the ringing end of the chirp in the warm-up is not taken for a quiet voice', () => {
    // vitanova 2026-12-14: "the loudest sound (RMS 232) stayed below the speech threshold 150" — the 232 was the end of
    // the chirp right after the skipped part, in frames that cannot count as speech.
    const detector = new SpeechDetector({ skipMs: 600, adaptive: true, silenceMs: 100000, minStartLevel: 150 });
    for (let i = 0; i < 20; i++) {
        detector.push(frameAt(CHIRP_RMS));
    }
    for (let i = 0; i < 3; i++) {
        detector.push(frameAt(230));
    }
    for (let i = 0; i < 40; i++) {
        detector.push(frameAt(ROOM_RMS));
    }
    assert.equal(detector.sawSpeech, false);
    assert.ok(detector.analysedPeak < 60, `analysedPeak without the warm-up (${detector.analysedPeak})`);
});

test('speechLevelOf reads the table cell, whatever form it arrives in', () => {
    assert.equal(DEFAULT_SPEECH_LEVEL, 250);
    assert.equal(speechLevelOf({ ip: 'x' }), 0);
    assert.equal(speechLevelOf({ ip: 'x', speechLevel: '' }), 0);
    assert.equal(speechLevelOf({ ip: 'x', speechLevel: null }), 0);
    assert.equal(speechLevelOf({ ip: 'x', speechLevel: 0 }), 0);
    assert.equal(speechLevelOf({ ip: 'x', speechLevel: -5 }), 0);
    assert.equal(speechLevelOf({ ip: 'x', speechLevel: 'abc' }), 0);
    assert.equal(speechLevelOf({ ip: 'x', speechLevel: 100 }), 100);
    assert.equal(speechLevelOf({ ip: 'x', speechLevel: '120' }), 120);
});

// ── media server ────────────────────────────────────────────────────────────

function fetch(url) {
    return new Promise((resolve, reject) => {
        http.get(url, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
        }).on('error', reject);
    });
}

test('media server serves a published clip and 404s an expired one', async () => {
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();
    const port = media.port;
    try {
        const path = media.publish(Buffer.from('audio-bytes'), 'audio/wav', 5000);
        const ok = await fetch(`http://127.0.0.1:${port}${path}`);
        assert.equal(ok.status, 200);
        assert.equal(ok.body.toString(), 'audio-bytes');

        const gone = media.publish(Buffer.from('short-lived'), 'audio/wav', -1);
        assert.equal((await fetch(`http://127.0.0.1:${port}${gone}`)).status, 404);
        assert.equal((await fetch(`http://127.0.0.1:${port}/media/nope.wav`)).status, 404);
    } finally {
        await media.stop();
    }
});

test('media server serves registered files until they are removed, and nothing else', async () => {
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();
    const base = `http://127.0.0.1:${media.port}`;
    try {
        media.serve('/wakeword/hey_test_1234abcd.tflite', Buffer.from('model-bytes'), 'application/octet-stream');
        const ok = await fetch(`${base}/wakeword/hey_test_1234abcd.tflite`);
        assert.equal(ok.status, 200);
        assert.equal(ok.body.toString(), 'model-bytes');
        // The firmware drops the query when it derives the model URL; we must not depend on one either.
        assert.equal((await fetch(`${base}/wakeword/hey_test_1234abcd.tflite?x=1`)).status, 200);

        assert.equal((await fetch(`${base}/wakeword/other.tflite`)).status, 404);

        media.unserve('/wakeword/hey_test_1234abcd.tflite');
        assert.equal((await fetch(`${base}/wakeword/hey_test_1234abcd.tflite`)).status, 404);
    } finally {
        await media.stop();
    }
});

// ── the whole pipeline against a fake device ────────────────────────────────

/**
 * Minimal stand-in for `linux-voice-assistant-cpp`: answers the handshake, fires a wake word, and —
 * like the real firmware — keeps streaming microphone audio until the server sends STT_VAD_END.
 */
/**
 * A fake ESPHome satellite over loopback TCP.
 *
 * @param objectIds false = like ESPHome 2026 (API 1.19): announcements without `object_id`
 * @param formats `supported_formats` of a media player, as [format, sampleRate, channels, purpose]; null = no player
 * @param stopAfterVadEndMs ask to stop (`VoiceAssistantRequest{start:false}`) this long after STT_VAD_END
 * @param screen a device with a screen: yes/no buttons (event `confirm_answer`) and a select `display_language`
 * @param lights like TECHO5: a screen backlight that only dims (`screen`), an RGB LED ring with effects (`led_ring`)
 *        and a button (`dim_screen`); the lights answer a command like ESPHome's `LightCall`
 */
function fakeDevice({
    speechMs = 600,
    chirpMs = 600,
    // silence between the chirp and the speech: 0 = talking straight on after the wake word
    pauseMs = 0,
    speechRms = 0,
    stallAfterMs = 0,
    wakeWords = ['okay_nabu'],
    objectIds = true,
    formats = null,
    stopAfterVadEndMs = 0,
    screen = false,
    lights = false,
    // false: a firmware without external wake words (the Android app) — it ignores every offer
    takesOffers = true,
    // false: no wake word of its own right after subscribing (the test starts every pipeline itself)
    autoWake = true,
    // longer streams than this are a server that never stops the microphone
    maxStreamMs = 10000,
}) {
    const state = {
        events: [],
        fetched: [],
        streamedMs: 0,
        stoppedBy: null,
        /** How many pipelines the server accepted (VoiceAssistantResponse) */
        responses: 0,
        /** When the device stopped sending audio without ending the stream (`stallAfterMs`). */
        stalledAt: 0,
        // The firmware owns the wake-word selection and persists it; mirror that here.
        activeWakeWords: [...wakeWords],
        setConfigCalls: [],
        commands: [],
        /** What each light of `lights` shows now, by key. */
        lights: {
            70: { on: true, brightness: 0.8, red: 1, green: 1, blue: 1, colorBrightness: 1, effect: 'None' },
            71: { on: false, brightness: 1, red: 0, green: 0, blue: 1, colorBrightness: 1, effect: 'None' },
        },
        timerEvents: [],
        announces: [],
        // Custom wake words: what the last configuration request offered, what was downloaded (and is
        // then a local model, like on the real device), and every URL fetched for that.
        externals: [],
        local: [],
        downloads: [],
    };

    const server = net.createServer(socket => {
        let buf = Buffer.alloc(0);
        let queue = Promise.resolve();
        let pump = null;
        let elapsed = 0;
        /** Where in the stream {@link state.speak} put speech, -1 = nowhere */
        let speakFrom = -1;
        let speakMs = 0;
        const send = m => {
            // Current firmware sends no object ids (API 1.19): every announcement goes out without one.
            if (!objectIds && typeof m.setObjectId === 'function') {
                m.setObjectId('');
            }
            socket.write(encode(m));
        };
        /** Like the firmware's `signal_stop_()`: the device ends the conversation from its side. */
        state.sendStop = () => {
            const m = new pb.VoiceAssistantRequest();
            m.setStart(false);
            send(m);
        };
        /**
         * Start a pipeline. ESPHome sends the phrase of the last wake word with every request — the follow-up
         * microphone after a reply with continue_conversation too. The microphone hears only the room, or with
         * `speech` the chirp and speech like after a wake word.
         */
        state.startPipeline = (phrase = '', speech = false, flags = 0) => {
            elapsed = speech ? 0 : chirpMs + pauseMs + speechMs;
            speakFrom = -1;
            const m = new pb.VoiceAssistantRequest();
            m.setStart(true);
            m.setFlags(flags);
            m.setWakeWordPhrase(phrase);
            send(m);
        };
        /** Somebody speaks into the open microphone now. */
        state.speak = (ms = 600) => {
            speakFrom = elapsed;
            speakMs = ms;
        };
        /** How much audio the open microphone has sent. */
        state.position = () => elapsed;
        /** A touch on the screen's yes or no button. */
        state.press = type => {
            const m = new pb.EventResponse();
            m.setKey(50);
            m.setEventType(type);
            send(m);
        };

        const stop = why => {
            if (pump) {
                clearInterval(pump);
                pump = null;
                state.streamedMs = elapsed;
                state.stoppedBy ??= why;
            }
        };

        /** The three wake words the fake firmware ships, mirroring the real message shape. */
        const sendWakeWordConfig = () => {
            const reply = new pb.VoiceAssistantConfigurationResponse();
            reply.setAvailableWakeWordsList(
                [
                    ['okay_nabu', 'Okay Nabu', ['en', 'de']],
                    ['hey_jarvis', 'Hey Jarvis', ['en']],
                    ['alexa', 'Alexa', ['en']],
                    // Like the firmware: the model folder first, then the offered ones — so a
                    // downloaded custom wake word that is still offered appears twice.
                    ...state.local.map(w => [w.id, w.phrase, w.languages]),
                    ...state.externals.map(w => [w.id, w.phrase, w.languages]),
                ].map(([id, phrase, langs]) => {
                    const w = new pb.VoiceAssistantWakeWord();
                    w.setId(id);
                    w.setWakeWord(phrase);
                    w.setTrainedLanguagesList(langs);
                    return w;
                }),
            );
            reply.setActiveWakeWordsList(state.activeWakeWords);
            reply.setMaxActiveWakeWords(2);
            send(reply);
        };

        /** Entities mirroring the shape of a real voice speaker: a switch, a number and a select. */
        const ENTITIES = [
            { kind: 'switch', key: 1, objectId: 'thinking_sound', name: 'Thinking Sound' },
            { kind: 'number', key: 7, objectId: 'mic_gain', name: 'Mic Gain', min: 0, max: 31, step: 1 },
            {
                kind: 'select',
                key: 8,
                objectId: 'mic_noise',
                name: 'Noise Suppression',
                options: ['Off', 'Low', 'Medium', 'High', 'Max'],
            },
        ];
        const sendSwitchState = (key, value) => {
            const m = new pb.SwitchStateResponse();
            m.setKey(key);
            m.setState(value);
            send(m);
        };
        const sendNumberState = (key, value) => {
            const m = new pb.NumberStateResponse();
            m.setKey(key);
            m.setState(value);
            m.setMissingState(false);
            send(m);
        };
        const sendLightState = key => {
            const l = state.lights[key];
            const m = new pb.LightStateResponse();
            m.setKey(key);
            m.setState(l.on);
            m.setBrightness(l.brightness);
            m.setColorBrightness(l.colorBrightness);
            m.setRed(l.red);
            m.setGreen(l.green);
            m.setBlue(l.blue);
            m.setEffect(l.effect);
            m.setColorMode(key === 71 ? 35 : 3);
            send(m);
        };
        const sendSelectState = (key, value) => {
            const m = new pb.SelectStateResponse();
            m.setKey(key);
            m.setState(value);
            m.setMissingState(false);
            send(m);
        };
        const sendSensors = () => {
            // A voice box also reports about its room: a measurement, a detection and a status text.
            const temp = new pb.ListEntitiesSensorResponse();
            temp.setObjectId('temperature');
            temp.setKey(31);
            temp.setName('Temperature');
            temp.setUnitOfMeasurement('°C');
            temp.setAccuracyDecimals(1);
            send(temp);
            const detected = new pb.ListEntitiesBinarySensorResponse();
            detected.setObjectId('occupancy');
            detected.setKey(32);
            detected.setName('Occupancy');
            send(detected);
            const status = new pb.ListEntitiesTextSensorResponse();
            status.setObjectId('wifi_bssid');
            status.setKey(33);
            status.setName('BSSID');
            send(status);
        };
        const sendSensorStates = () => {
            const t = new pb.SensorStateResponse();
            t.setKey(31);
            t.setState(21.5);
            t.setMissingState(false);
            send(t);
            const o = new pb.BinarySensorStateResponse();
            o.setKey(32);
            o.setState(true);
            o.setMissingState(false);
            send(o);
            const b = new pb.TextSensorStateResponse();
            b.setKey(33);
            b.setState('a4:2b:b0:11:22:33');
            b.setMissingState(false);
            send(b);
            // A reading the device does not have yet: `missing_state` must not arrive as 0.
            const missing = new pb.SensorStateResponse();
            missing.setKey(31);
            missing.setState(0);
            missing.setMissingState(true);
            send(missing);
        };
        const sendEntities = () => {
            sendSensors();
            if (formats) {
                // Like a Voice PE: the media player has no name of its own, so it is named after the device.
                const player = new pb.ListEntitiesMediaPlayerResponse();
                player.setKey(40);
                player.setName(objectIds ? 'Fake Speaker' : '');
                if (objectIds) {
                    player.setObjectId('fake_speaker');
                }
                player.setSupportsPause(true);
                player.setSupportedFormatsList(
                    formats.map(([format, rate, channels, purpose]) => {
                        const f = new pb.MediaPlayerSupportedFormat();
                        f.setFormat(format);
                        f.setSampleRate(rate);
                        f.setNumChannels(channels);
                        f.setPurpose(purpose === 'announcement' ? 1 : 0);
                        f.setSampleBytes(2);
                        return f;
                    }),
                );
                send(player);
            }
            for (const e of ENTITIES) {
                if (e.kind === 'switch') {
                    const m = new pb.ListEntitiesSwitchResponse();
                    m.setObjectId(e.objectId);
                    m.setKey(e.key);
                    m.setName(e.name);
                    m.setEntityCategory(1);
                    send(m);
                } else if (e.kind === 'number') {
                    const m = new pb.ListEntitiesNumberResponse();
                    m.setObjectId(e.objectId);
                    m.setKey(e.key);
                    m.setName(e.name);
                    m.setEntityCategory(1);
                    m.setMinValue(e.min);
                    m.setMaxValue(e.max);
                    m.setStep(e.step);
                    send(m);
                } else {
                    const m = new pb.ListEntitiesSelectResponse();
                    m.setObjectId(e.objectId);
                    m.setKey(e.key);
                    m.setName(e.name);
                    m.setEntityCategory(1);
                    m.setOptionsList(e.options);
                    send(m);
                }
            }
            if (screen) {
                const buttons = new pb.ListEntitiesEventResponse();
                buttons.setObjectId('confirm_answer');
                buttons.setKey(50);
                buttons.setName('Confirm Answer');
                buttons.setEventTypesList(['yes', 'no']);
                send(buttons);
                const language = new pb.ListEntitiesSelectResponse();
                language.setObjectId('display_language');
                language.setKey(51);
                language.setName('Display Language');
                language.setEntityCategory(1);
                language.setOptionsList(['Deutsch', 'English', 'Русский']);
                send(language);
                // Labels of the screen's pages, and a secret the adapter must not mirror
                for (const [key, objectId, name, max, pattern, mode] of [
                    [52, 'value_1_label', 'Value 1 label', 20, '', 0],
                    [53, 'value_1_unit', 'Value 1 unit', 8, '[^0-9]*', 0],
                    [54, 'pin', 'PIN', 8, '', 1],
                ]) {
                    const text = new pb.ListEntitiesTextResponse();
                    text.setObjectId(objectId);
                    text.setKey(key);
                    text.setName(name);
                    text.setMinLength(0);
                    text.setMaxLength(max);
                    text.setPattern(pattern);
                    text.setMode(mode);
                    send(text);
                }
                const firmware = new pb.ListEntitiesUpdateResponse();
                firmware.setObjectId('firmware');
                firmware.setKey(60);
                firmware.setName('Firmware');
                send(firmware);
            }
            if (lights) {
                const backlight = new pb.ListEntitiesLightResponse();
                backlight.setObjectId('screen');
                backlight.setKey(70);
                backlight.setName('Screen');
                backlight.setSupportedColorModesList([3]); // COLOR_MODE_BRIGHTNESS
                send(backlight);
                const ring = new pb.ListEntitiesLightResponse();
                ring.setObjectId('led_ring');
                ring.setKey(71);
                ring.setName('LED Ring');
                ring.setSupportedColorModesList([35]); // COLOR_MODE_RGB
                ring.setEffectsList(['Rainbow', 'Pulse']);
                send(ring);
                const dim = new pb.ListEntitiesButtonResponse();
                dim.setObjectId('dim_screen');
                dim.setKey(72);
                dim.setName('Dim screen');
                send(dim);
            }
            send(new pb.ListEntitiesDoneResponse());
            // Like the real device: the current values follow the announcements.
            sendSwitchState(1, false);
            sendNumberState(7, 10);
            sendSelectState(8, 'Medium');
            sendSensorStates();
            if (screen) {
                sendSelectState(51, 'English');
                sendTextState(52, 'Wert 1');
                sendTextState(53, '');
                sendTextState(54, '1234');
                sendUpdateState('1.0.0');
            }
            if (lights) {
                sendLightState(70);
                sendLightState(71);
            }
        };
        const sendTextState = (key, value) => {
            const m = new pb.TextStateResponse();
            m.setKey(key);
            m.setState(value);
            m.setMissingState(false);
            send(m);
        };
        /** The firmware entity: what is installed, and what the last check found */
        const sendUpdateState = latest => {
            const m = new pb.UpdateStateResponse();
            m.setKey(60);
            m.setMissingState(false);
            m.setCurrentVersion('1.0.0');
            m.setLatestVersion(latest);
            m.setTitle('Firmware');
            send(m);
        };

        const handle = (name, message) => {
            if (name === 'HelloRequest') {
                const reply = new pb.HelloResponse();
                reply.setApiVersionMajor(1);
                reply.setApiVersionMinor(10);
                reply.setServerInfo('fake-lva');
                reply.setName('fake-speaker');
                send(reply);
            } else if (name === 'AuthenticationRequest') {
                const reply = new pb.AuthenticationResponse();
                reply.setInvalidPassword(false);
                send(reply);
            } else if (name === 'DeviceInfoRequest') {
                const reply = new pb.DeviceInfoResponse();
                reply.setName('fake-speaker');
                reply.setFriendlyName('Fake Speaker');
                reply.setModel('fake');
                send(reply);
            } else if (name === 'SubscribeVoiceAssistantRequest' && autoWake) {
                setTimeout(() => {
                    const wake = new pb.VoiceAssistantRequest();
                    wake.setStart(true);
                    wake.setWakeWordPhrase('okay nabu');
                    send(wake);
                }, 50);
            } else if (name === 'ListEntitiesRequest') {
                sendEntities();
            } else if (name === 'SwitchCommandRequest') {
                state.commands.push({ kind: 'switch', key: message.getKey(), value: message.getState() });
                sendSwitchState(message.getKey(), message.getState());
            } else if (name === 'NumberCommandRequest') {
                state.commands.push({ kind: 'number', key: message.getKey(), value: message.getState() });
                sendNumberState(message.getKey(), message.getState());
            } else if (name === 'SelectCommandRequest') {
                state.commands.push({ kind: 'select', key: message.getKey(), value: message.getState() });
                sendSelectState(message.getKey(), message.getState());
            } else if (name === 'TextCommandRequest') {
                state.commands.push({ kind: 'text', key: message.getKey(), value: message.getState() });
                sendTextState(message.getKey(), message.getState());
            } else if (name === 'MediaPlayerCommandRequest') {
                const value = message.getHasMediaUrl()
                    ? {
                          url: message.getMediaUrl(),
                          announcement: message.getHasAnnouncement() ? message.getAnnouncement() : null,
                      }
                    : message.getHasCommand()
                      ? message.getCommand()
                      : message.getVolume();
                state.commands.push({ kind: 'mediaPlayer', key: message.getKey(), value });
            } else if (name === 'LightCommandRequest') {
                const key = message.getKey();
                const command = { kind: 'light', key };
                const light = state.lights[key];
                if (message.getHasState()) {
                    command.on = message.getState();
                    light.on = command.on;
                }
                if (message.getHasBrightness()) {
                    command.brightness = message.getBrightness();
                    light.brightness = command.brightness;
                }
                if (message.getHasRgb()) {
                    command.rgb = [message.getRed(), message.getGreen(), message.getBlue()];
                    [light.red, light.green, light.blue] = command.rgb;
                }
                if (message.getHasColorBrightness()) {
                    command.colorBrightness = message.getColorBrightness();
                    light.colorBrightness = command.colorBrightness;
                }
                if (message.getHasEffect()) {
                    command.effect = message.getEffect();
                    light.effect = command.effect;
                }
                state.commands.push(command);
                sendLightState(key);
            } else if (name === 'ButtonCommandRequest') {
                state.commands.push({ kind: 'button', key: message.getKey() });
            } else if (name === 'UpdateCommandRequest') {
                state.commands.push({ kind: 'update', key: message.getKey(), value: message.getCommand() });
                if (message.getCommand() === 2) {
                    sendUpdateState('1.1.0'); // the check found a release
                }
            } else if (name === 'VoiceAssistantTimerEventResponse') {
                state.timerEvents.push({
                    type: message.getEventType(),
                    id: message.getTimerId(),
                    name: message.getName(),
                    total: message.getTotalSeconds(),
                    left: message.getSecondsLeft(),
                    active: message.getIsActive(),
                });
            } else if (name === 'VoiceAssistantConfigurationRequest') {
                // Each request replaces the offer; only microWakeWord models are taken.
                state.externals = message
                    .getExternalWakeWordsList()
                    .filter(w => takesOffers && w.getModelType() === 'micro')
                    .map(w => ({
                        id: w.getId(),
                        phrase: w.getWakeWord(),
                        languages: w.getTrainedLanguagesList(),
                        size: w.getModelSize(),
                        sha256: w.getModelHash(),
                        url: w.getUrl(),
                    }));
                sendWakeWordConfig();
            } else if (name === 'VoiceAssistantSetConfiguration') {
                const ids = message.getActiveWakeWordsList();
                state.setConfigCalls.push(ids);
                // An offered id is downloaded while handling this message (the firmware blocks on
                // curl): `<url>` → `<id>.json`, the model from the same folder as `<id>.tflite`.
                return (async () => {
                    const loaded = [];
                    for (const id of ids) {
                        const builtIn = ['okay_nabu', 'hey_jarvis', 'alexa'].includes(id);
                        if (builtIn || state.local.some(w => w.id === id)) {
                            loaded.push(id);
                            continue;
                        }
                        const offer = state.externals.find(w => w.id === id);
                        if (!offer) {
                            continue;
                        }
                        const config = await fetch(offer.url).catch(() => null);
                        state.downloads.push({ url: offer.url, status: config?.status });
                        if (config?.status !== 200) {
                            continue;
                        }
                        const modelUrl = `${offer.url.split('?')[0].replace(/[^/]*$/, '')}${id}.tflite`;
                        const model = await fetch(modelUrl).catch(() => null);
                        state.downloads.push({ url: modelUrl, status: model?.status });
                        const sha = model ? crypto.createHash('sha256').update(model.body).digest('hex') : '';
                        const json = JSON.parse(config.body.toString());
                        if (model?.status === 200 && json.model === `${id}.tflite`) {
                            state.local.push({ id, phrase: json.wake_word, languages: json.trained_languages, sha });
                            loaded.push(id);
                        }
                    }
                    // Nothing loadable → the firmware keeps its previous selection.
                    if (loaded.length) {
                        state.activeWakeWords = loaded;
                    }
                })();
            } else if (name === 'VoiceAssistantResponse') {
                state.responses++;
                pump = setInterval(() => {
                    if (stallAfterMs && elapsed >= stallAfterMs) {
                        // Seen on a ThirdReality speaker: the audio just stops, no end flag, the stream stays open.
                        state.stalledAt ||= Date.now();
                        return;
                    }
                    const audio = new pb.VoiceAssistantAudio();
                    // Like the real firmware: the wake acknowledgement chirp comes back in through
                    // the device's own microphone first, then whatever the speaker says.
                    // `speechRms` = a quiet microphone (a phone), otherwise loud speech.
                    audio.setData(
                        speakFrom >= 0 && elapsed >= speakFrom && elapsed < speakFrom + speakMs
                            ? micFrame(true)
                            : elapsed < chirpMs
                              ? micFrame(true)
                              : elapsed < chirpMs + pauseMs
                                ? micFrame(false)
                                : elapsed < chirpMs + pauseMs + speechMs
                                  ? speechRms
                                      ? frameAt(speechRms)
                                      : micFrame(true)
                                  : micFrame(false),
                    );
                    send(audio);
                    elapsed += 30;
                    if (elapsed > maxStreamMs) {
                        stop('runaway'); // the server never stopped us — that is a bug worth failing on
                    }
                }, 5);
            } else if (name === 'VoiceAssistantEventResponse') {
                const type = message.getEventType();
                const data = Object.fromEntries(message.getDataList().map(d => [d.getName(), d.getValue()]));
                state.events.push({ type, data, at: Date.now() });
                // RUN_END while the mic streams stops it, like ESPHome's voice_assistant
                if (type === 12 || type === 4 || type === 2) {
                    stop(`event ${type}`);
                }
                if (type === 12 && stopAfterVadEndMs) {
                    setTimeout(() => state.sendStop(), stopAfterVadEndMs);
                }
                if (type === 8 && data.url) {
                    // .catch: a download cut off by the end of a test is no failure of the next one
                    void fetch(data.url)
                        .then(r => {
                            state.fetched.push(r);
                            const done = new pb.VoiceAssistantAnnounceFinished();
                            done.setSuccess(true);
                            send(done);
                        })
                        .catch(() => {});
                }
            } else if (name === 'VoiceAssistantAnnounceRequest') {
                // start_conversation is how a question re-opens the mic — record it like the firmware would.
                state.announces.push({
                    mediaId: message.getMediaId(),
                    text: message.getText(),
                    startConversation: message.getStartConversation(),
                });
                void fetch(message.getMediaId())
                    .then(r => {
                        state.fetched.push(r);
                        const done = new pb.VoiceAssistantAnnounceFinished();
                        done.setSuccess(true);
                        send(done);
                    })
                    .catch(() => {});
            } else if (name === 'PingRequest') {
                send(new pb.PingResponse());
            }
        };

        socket.on('data', d => {
            buf = Buffer.concat([buf, d]);
            const { frames, rest } = decode(buf);
            buf = rest;
            for (const frame of frames) {
                if (frame.name && frame.message) {
                    // One message after the other, like the firmware's message loop — a download
                    // inside SetConfiguration delays the read-back that follows it.
                    queue = queue
                        .then(() => handle(frame.name, frame.message))
                        .catch(e => console.error('fake device:', e));
                }
            }
        });
        socket.on('close', () => stop('closed'));
        socket.on('error', () => stop('error'));
    });

    state.listen = () => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    state.close = () => new Promise(resolve => server.close(() => resolve()));
    return state;
}

test('wake word → captured audio → STT → answer → TTS url the device fetches', async t => {
    // The speaker waits for the chirp; talking straight on is the next test.
    const device = fakeDevice({ speechMs: 600, pauseMs: 300 });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();

    const seen = { pcmBytes: 0, question: null, room: null, statuses: [] };
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Wohnzimmer' }],
        language: 'de',
        stt: {
            transcribe: async pcm => {
                seen.pcmBytes = pcm.length;
                return 'wie spät ist es';
            },
        },
        tts: { synthesize: async () => ({ pcm: Buffer.alloc(3200), sampleRate: 16000 }) },
        answer: async (question, ctx) => {
            seen.question = question;
            seen.room = ctx.room;
            seen.audioMs = ctx.audioMs;
            seen.vad = ctx.vad;
            return 'Es ist zwölf Uhr';
        },
        onSpoken: (device, info) => (seen.spoken = { device, ...info }),
        media,
        silenceMs: 300,
        log: silentLog,
        onStatus: (_device, _room, status) => seen.statuses.push(status),
        expectsFollowUp: () => false,
    });

    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await new Promise(resolve => setTimeout(resolve, 3000));

    assert.deepEqual(satellites.devices(), ['fake-speaker'], 'device should be connected by name');
    assert.notEqual(device.stoppedBy, 'runaway', 'the server must stop the mic stream itself');
    assert.ok(device.streamedMs > 0, 'the device should have streamed audio');
    assert.ok(seen.pcmBytes > 0, 'STT should have received the captured audio');
    assert.equal(seen.question, 'wie spät ist es');
    assert.equal(seen.room, 'Wohnzimmer');
    assert.ok(seen.vad.peak > seen.vad.noiseFloor, 'the journal gets the VAD levels');
    assert.equal(seen.vad.end, 'speech-end');
    assert.equal(seen.vad.silenceMs, 300, 'a short request ends after the configured silence');
    assert.ok(seen.vad.speechStartMs >= 900, `speech is found after the chirp (${seen.vad.speechStartMs})`);
    assert.equal(seen.vad.speechAtOnce, undefined);
    // STT gets the speech without the chirp in front and the silence behind; the journal the whole recording.
    assert.ok(seen.vad.stt.fromMs > 0, `the chirp is cut off (${seen.vad.stt.fromMs})`);
    // 300 ms of closing silence is less than the margin kept after the last sound (speechAudio.test.js cuts longer ones).
    assert.ok(seen.vad.stt.toMs <= seen.audioMs, 'the cut ends inside the recording');
    assert.equal(seen.pcmBytes, (seen.vad.stt.toMs - seen.vad.stt.fromMs) * 32, 'STT gets exactly the cut');
    assert.equal(seen.vad.levels.length, Math.ceil(seen.audioMs / 100), 'the trace gets a level per 100 ms');
    assert.equal(seen.spoken.device, 'fake-speaker');
    assert.equal(seen.spoken.audioMs, 100, 'the journal gets the length of the reply');

    const types = device.events.map(e => e.type);
    for (const [label, type] of [
        ['RUN_START', 1],
        ['STT_START', 3],
        ['STT_VAD_END', 12],
        ['STT_END', 4],
        ['TTS_END', 8],
        ['RUN_END', 2],
    ]) {
        assert.ok(types.includes(type), `missing ${label} event`);
    }
    assert.ok(types.indexOf(12) < types.indexOf(8), 'the mic must be stopped before the reply is sent');
    // ESPHome keeps the flag of the last INTENT_END that carried it: "0" has to be said, not left out
    assert.equal(device.events.find(e => e.type === 6).data.continue_conversation, '0');
    assert.equal(device.events.find(e => e.type === 2).data.continue_conversation, '0');

    const ttsEnd = device.events.find(e => e.type === 8);
    assert.match(ttsEnd.data.url, /^http:\/\/127\.0\.0\.1:\d+\/media\/[0-9a-f]+\.wav$/);
    assert.equal(device.fetched.at(-1)?.status, 200, 'the device must be able to fetch the reply');
    assert.equal(device.fetched.at(-1).body.subarray(0, 4).toString(), 'RIFF', 'the reply must be served as a WAV');

    for (const status of ['idle', 'listening', 'processing', 'speaking']) {
        assert.ok(seen.statuses.includes(status), `missing status ${status}`);
    }
});

test('talking straight on after the wake word: the recognition gets the recording from its start', async t => {
    // vitanova 2026-12-14: "Алиса, выключи свет" in one breath — the cut at the detected start lost the "вы", and the
    // light went on instead of off.
    const device = fakeDevice({ speechMs: 900 });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();

    const seen = {};
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Salon' }],
        language: 'ru',
        stt: {
            transcribe: async pcm => {
                seen.pcmBytes = pcm.length;
                return 'выключи свет';
            },
        },
        tts: { synthesize: async () => ({ pcm: Buffer.alloc(3200), sampleRate: 16000 }) },
        answer: async (question, ctx) => {
            seen.vad = ctx.vad;
            return '';
        },
        media,
        silenceMs: 300,
        log: silentLog,
        expectsFollowUp: () => false,
    });

    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await new Promise(resolve => setTimeout(resolve, 3000));

    assert.ok(seen.vad, 'the request was answered');
    assert.equal(seen.vad.speechAtOnce, true, `speech found at the first judged frame (${seen.vad.speechStartMs})`);
    assert.equal(seen.vad.stt.fromMs, 0, 'kept from the start, chirp and all');
    assert.equal(seen.pcmBytes, seen.vad.stt.toMs * 32, 'STT gets exactly that');
});

test('a quiet satellite is heard once its speech threshold is lowered', async t => {
    // No chirp, speech at phone level: with the default gate this would be dropped as silence.
    const device = fakeDevice({ speechMs: 1500, chirpMs: 0, speechRms: PHONE_SPEECH_RMS });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();

    const seen = { question: null, vad: null };
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Küche', speechLevel: 100 }],
        language: 'de',
        stt: { transcribe: async () => 'licht an' },
        tts: { synthesize: async () => ({ pcm: Buffer.alloc(3200), sampleRate: 16000 }) },
        answer: async (question, ctx) => {
            seen.question = question;
            seen.vad = ctx.vad;
            return 'Ok';
        },
        media,
        silenceMs: 300,
        log: silentLog,
        expectsFollowUp: () => false,
    });

    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await new Promise(resolve => setTimeout(resolve, 3000));

    assert.notEqual(device.stoppedBy, 'runaway', 'the server must end the utterance on silence');
    assert.equal(seen.question, 'licht an', 'the quiet speech must reach STT');
    assert.equal(seen.vad.startLevel, 100, 'the configured threshold is the gate');
    assert.equal(seen.vad.endLevel, 60, 'the silence gate keeps the 250/150 ratio');
});

test('a false wake closes the mic after 5 s instead of the full 12 s cap', async t => {
    const device = fakeDevice({ speechMs: 0 }); // the chirp, then nobody says anything
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();

    const seen = { answered: false, sttCalled: false, debug: [], discarded: [] };
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Salon' }],
        language: 'de',
        stt: {
            transcribe: async () => {
                seen.sttCalled = true;
                return '';
            },
        },
        tts: { synthesize: async () => ({ pcm: Buffer.alloc(3200), sampleRate: 16000 }) },
        answer: async () => {
            seen.answered = true;
            return 'Ok';
        },
        media,
        log: { ...silentLog, debug: m => seen.debug.push(m) },
        expectsFollowUp: () => false,
        onDiscarded: capture => seen.discarded.push(capture),
    });

    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    // 5 s of audio at one frame per timer tick: on Windows (15.6 ms ticks) that alone takes ~2.6 s, so wait for
    // the stream to end instead of a fixed time.
    for (const deadline = Date.now() + 10000; !device.stoppedBy && Date.now() < deadline;) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    await new Promise(resolve => setTimeout(resolve, 300)); // let the server finish the capture

    assert.notEqual(device.stoppedBy, 'runaway', 'the server must close the stream itself');
    assert.ok(device.streamedMs >= 5000 && device.streamedMs < 6000, `streamed ${device.streamedMs} ms`);
    assert.equal(seen.sttCalled, false, 'a false wake is not billed to speech recognition');
    assert.equal(seen.answered, false);
    assert.ok(
        seen.debug.some(m => /nobody started speaking/.test(m)),
        'the log says why the utterance was dropped',
    );
    // What the diagnosis recording gets: the whole stream, the reason and the detector levels.
    assert.equal(seen.discarded.length, 1);
    const [discarded] = seen.discarded;
    assert.equal(discarded.reason, 'no-speech');
    assert.equal(discarded.device, 'fake-speaker');
    assert.equal(discarded.room, 'Salon');
    assert.equal(discarded.wakeWord, 'okay nabu', 'the phrase the device reported');
    assert.equal(discarded.sampleRate, 16000);
    assert.ok(discarded.pcm.length >= 5 * 16000 * 2, 'the full recording, chirp included');
    assert.ok(discarded.vad.peak > discarded.vad.analysedPeak, 'the chirp is in peak, not in analysedPeak');
    assert.equal(discarded.vad.startLevel, 250);
    // A RUN_END right behind STT_VAD_END is lost while the firmware stops its microphone; the error is not.
    const types = device.events.map(e => e.type);
    const vadEnd = types.indexOf(12);
    assert.deepEqual(types.slice(vadEnd), [12, 0, 2], 'STT_VAD_END, ERROR, RUN_END');
    assert.equal(device.events[vadEnd + 1].data.code, 'stt-no-text-recognized');
});

test('a device that stops sending audio is closed after 2 s instead of the 30 s pipeline timeout', async t => {
    // Chirp, speech, a moment of quiet — and then no more audio, but no end of the stream either.
    const device = fakeDevice({ speechMs: 600, stallAfterMs: 1500 });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();

    const seen = { info: [] };
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Salon' }],
        language: 'de',
        stt: { transcribe: async () => 'licht an' },
        tts: { synthesize: async () => ({ pcm: Buffer.alloc(3200), sampleRate: 16000 }) },
        answer: async (question, ctx) => {
            seen.question = question;
            seen.vad = ctx.vad;
            return 'Ok';
        },
        media,
        silenceMs: 1200, // longer than the quiet the device sends before it stalls
        log: { ...silentLog, info: m => seen.info.push(m) },
        expectsFollowUp: () => false,
    });

    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    for (const deadline = Date.now() + 10000; !device.stoppedBy && Date.now() < deadline;) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    await new Promise(resolve => setTimeout(resolve, 300));

    assert.ok(device.stalledAt, 'the fake device stalled');
    assert.equal(device.stoppedBy, 'event 12', 'the server ends the stream itself');
    assert.equal(seen.question, 'licht an', 'what was said before the stall is still answered');
    assert.equal(seen.vad.end, 'stall');
    assert.ok(
        seen.info.some(m => /stopped sending audio after 1\.50 s/.test(m)),
        `the log says what happened: ${seen.info.join(' | ')}`,
    );
});

test('a recording the speech recognition returns empty is reported for diagnosis', async t => {
    const device = fakeDevice({ speechMs: 600 });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();

    const discarded = [];
    let answered = false;
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Salon' }],
        language: 'de',
        stt: { transcribe: async () => '' },
        tts: { synthesize: async () => ({ pcm: Buffer.alloc(3200), sampleRate: 16000 }) },
        answer: async () => {
            answered = true;
            return 'Ok';
        },
        media,
        silenceMs: 300,
        log: silentLog,
        expectsFollowUp: () => false,
        onDiscarded: capture => discarded.push(capture),
    });

    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await new Promise(resolve => setTimeout(resolve, 3000));

    assert.equal(answered, false);
    assert.equal(discarded.length, 1);
    assert.equal(discarded[0].reason, 'empty-stt');
    assert.ok(discarded[0].vad.analysedPeak >= discarded[0].vad.startLevel, 'it did sound like speech');
    // Like Home Assistant: no STT_END without text, an error the firmware takes to idle in any state, then RUN_END.
    const types = device.events.map(e => e.type);
    assert.ok(!types.includes(4), 'no STT_END without text');
    const error = device.events.find(e => e.type === 0);
    assert.equal(error?.data.code, 'stt-no-text-recognized');
    assert.ok(types.indexOf(0) < types.lastIndexOf(2), 'the error comes before RUN_END');
});

test('announce reaches a connected satellite as a media url', async t => {
    const device = fakeDevice({ speechMs: 0 });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();

    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Küche' }],
        language: 'de',
        stt: { transcribe: async () => '' },
        tts: { synthesize: async () => ({ pcm: Buffer.alloc(1600), sampleRate: 16000 }) },
        answer: async () => '',
        media,
        silenceMs: 300,
        log: silentLog,
    });

    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await new Promise(resolve => setTimeout(resolve, 1500));

    const delivered = await satellites.announce(null, Buffer.alloc(1600), 16000);
    assert.equal(delivered, 1);
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(device.fetched.at(-1)?.status, 200);

    assert.equal(device.announces.at(-1).startConversation, false, 'a plain announcement must not open the mic');

    // A question: same path, but the device is asked to listen afterwards (askUser).
    assert.equal(await satellites.announce(null, Buffer.alloc(1600), 16000, true), 1);
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(device.announces.at(-1).startConversation, true, 'a question must open the mic');

    assert.equal(await satellites.announce('does-not-exist', Buffer.alloc(16), 16000), 0);
});

// ── a satellite with a screen ───────────────────────────────────────────────

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(condition, what, ms = 8000) {
    for (const deadline = Date.now() + ms; !condition();) {
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${what}`);
        }
        await sleep(20);
    }
}

test('yes/no word, button event and display language option', () => {
    assert.equal(yesNoWord('de', true), 'Ja');
    assert.equal(yesNoWord('ru', false), 'Нет');
    assert.equal(yesNoWord('zh-cn', true), '是');
    assert.equal(yesNoWord('xx', true), 'Yes');
    assert.equal(confirmAnswerOf('yes'), true);
    assert.equal(confirmAnswerOf(' NO '), false);
    assert.equal(confirmAnswerOf('maybe'), null);
    assert.equal(confirmAnswerOf(undefined), null);
    const names = ['Deutsch', 'English', 'Русский'];
    assert.equal(displayLanguageOption(names, 'de'), 'Deutsch');
    assert.equal(displayLanguageOption(names, 'en'), 'English');
    assert.equal(displayLanguageOption(names, 'ru'), 'Русский');
    assert.equal(displayLanguageOption(names, 'fr'), null);
    assert.equal(displayLanguageOption(names, ''), null);
    // codes instead of names, if the firmware switches to them
    assert.equal(displayLanguageOption(['de', 'en', 'ru'], 'ru'), 'ru');
    assert.equal(displayLanguageOption(['de-DE', 'en-US'], 'de'), 'de-DE');
    assert.equal(displayLanguageOption(['German', 'Russian'], 'ru'), 'Russian');
});

/** A satellite with a screen whose first request is answered with a question that waits for yes or no. */
async function screenSatellite(t) {
    const device = fakeDevice({ speechMs: 600, screen: true });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();
    const QUESTION = 'testLamp auf true setzen? Sag ja oder nein.';
    const asked = [];
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Salon' }],
        language: 'de',
        stt: { transcribe: async () => 'schalte die Testlampe ein' },
        tts: { synthesize: async text => ({ pcm: Buffer.alloc(text.length * 32), sampleRate: 16000 }) },
        answer: async (question, ctx) => {
            asked.push({ question, ctx });
            return asked.length === 1 ? QUESTION : 'Die Testlampe ist jetzt eingeschaltet.';
        },
        media,
        silenceMs: 300,
        log: silentLog,
        // like the [[LISTEN]] marker pi-agent puts on its confirmation
        expectsFollowUp: answer => answer === QUESTION,
    });
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });
    await satellites.start();
    await waitFor(() => device.events.some(e => e.type === 2), 'the end of the first run');
    return { device, asked };
}

test('a screen shows the voice language: set once on connect', async t => {
    const { device } = await screenSatellite(t);
    await sleep(200);
    // English on the device, German in the assistant; the device's echo of the new value is not answered again
    assert.deepEqual(
        device.commands.filter(c => c.key === 51),
        [{ kind: 'select', key: 51, value: 'Deutsch' }],
    );
});

/**
 * A satellite that recognises what follows its wake word in the language of `table` (wake word → language, as the
 * setting `wakeWordLanguages`) and the purpose of `purposes` (wake word → `chat`); the first reply asks a question, so
 * the next microphone is a follow-up.
 */
async function languageSatellite(t, table, purposes = {}) {
    const device = fakeDevice({ speechMs: 600, screen: true });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();
    const QUESTION = 'Свет включить? Скажи да или нет.';
    const heard = [];
    const spoken = [];
    const asked = [];
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Salon' }],
        language: 'de',
        stt: {
            transcribe: async (pcm, rate, lang) => {
                heard.push(lang);
                return 'включи свет';
            },
        },
        tts: {
            synthesize: async (text, lang) => {
                spoken.push(lang);
                return { pcm: Buffer.alloc(text.length * 32), sampleRate: 16000 };
            },
        },
        answer: async (question, ctx) => {
            asked.push({ question, ctx });
            return asked.length === 1 ? QUESTION : 'Свет включён.';
        },
        wakeWordLanguage: phrase => table[phrase.toLowerCase()] || '',
        wakeWordPurpose: phrase => purposes[phrase.toLowerCase()] || 'home',
        media,
        silenceMs: 300,
        log: silentLog,
        expectsFollowUp: answer => answer === QUESTION,
    });
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });
    await satellites.start();
    await waitFor(() => device.events.some(e => e.type === 2), 'the end of the first run');
    return { device, satellites, heard, spoken, asked };
}

test('a wake word with a language: recognition, reply and the follow-up of its conversation use it', async t => {
    const { device, heard, spoken, asked } = await languageSatellite(t, { 'okay nabu': 'ru' });
    assert.deepEqual(heard, ['ru'], 'speech recognition in the language of the wake word');
    assert.equal(asked[0].ctx.language, 'ru', 'the answer knows the language too (pi-agent asks in it)');
    assert.deepEqual(spoken, ['ru']);

    // The microphone for the answer to the question comes without a new wake word: it keeps the language.
    device.startPipeline('okay nabu', true);
    await waitFor(() => asked.length === 2, 'the answer to the question');
    assert.deepEqual(heard, ['ru', 'ru']);
    assert.equal(asked[1].ctx.wakeWord, '', 'a follow-up');
    assert.equal(asked[1].ctx.language, 'ru');

    // The conversation is over (no question): the next one starts without a wake word, in the voice language.
    await waitFor(() => device.events.filter(e => e.type === 2).length === 2, 'the end of the second run');
    device.startPipeline('', true);
    await waitFor(() => asked.length === 3, 'a request without a wake word');
    assert.deepEqual(heard, ['ru', 'ru', 'de']);
    assert.equal(asked[2].ctx.language, 'de');
});

test('another wake word while a question is open: its language, not the one of the question', async t => {
    const { device, heard, asked } = await languageSatellite(t, { 'okay nabu': 'ru', 'hey bro': 'en' });
    assert.deepEqual(heard, ['ru']);
    // A follow-up repeats the last phrase; a different one was just said, even inside the question window.
    device.startPipeline('hey bro', true);
    await waitFor(() => asked.length === 2, 'the request after the other wake word');
    assert.deepEqual(heard, ['ru', 'en']);
    assert.equal(asked[1].ctx.language, 'en');
});

test('a question from ioBroker after the conversation: the answer is heard in the voice language', async t => {
    const { device, satellites, heard, asked } = await languageSatellite(t, { 'okay nabu': 'ru' });
    // answer the question: the reply asks nothing, the conversation is over
    device.startPipeline('okay nabu', true);
    await waitFor(
        () => asked.length === 2 && device.events.filter(e => e.type === 2).length >= 2,
        'the end of the conversation',
    );
    assert.deepEqual(heard, ['ru', 'ru']);

    // A script asks (askUser): the device opens its microphone with the stale phrase of "okay nabu"
    assert.equal(await satellites.announce(null, Buffer.alloc(1600), 16000, true), 1);
    device.startPipeline('okay nabu', true);
    await waitFor(() => asked.length === 3, 'the answer to the question from ioBroker');
    assert.equal(heard[2], 'de', 'asked in the voice language, heard in it');
    assert.equal(asked[2].ctx.wakeWord, '', 'the answer to a question');
});

test('a wake word without a language: the voice language, as before', async t => {
    const { heard, spoken, asked } = await languageSatellite(t, { alisa: 'ru' });
    assert.deepEqual(heard, ['de']);
    assert.equal(asked[0].ctx.language, 'de');
    assert.deepEqual(spoken, ['de']);
});

test('a wake word for free questions: its conversation keeps the purpose, the next one has its own', async t => {
    const { device, asked } = await languageSatellite(t, { 'hey bro': 'de' }, { 'hey bro': 'chat' });
    assert.equal(asked[0].ctx.purpose, 'home', 'okay nabu has no row: the house');

    // "Hey Bro" while the question is open: a wake word just said — a free conversation
    device.startPipeline('hey bro', true);
    await waitFor(() => asked.length === 2, 'the request after Hey Bro');
    assert.equal(asked[1].ctx.purpose, 'chat');
    assert.equal(asked[1].ctx.language, 'de');

    // its reply asks nothing: the conversation is over, a microphone without a wake word is the house again
    await waitFor(() => device.events.filter(e => e.type === 2).length >= 2, 'the end of the free conversation');
    device.startPipeline('', true);
    await waitFor(() => asked.length === 3, 'a request without a wake word');
    assert.equal(asked[2].ctx.purpose, 'home');
});

test('the follow-up of a free question stays a free question', async t => {
    const { device, asked } = await languageSatellite(t, {}, { 'okay nabu': 'chat' });
    assert.equal(asked[0].ctx.purpose, 'chat');
    // the reply asked a question: the next microphone comes without a new wake word
    device.startPipeline('okay nabu', true);
    await waitFor(() => asked.length === 2, 'the answer to the question');
    assert.equal(asked[1].ctx.wakeWord, '', 'a follow-up');
    assert.equal(asked[1].ctx.purpose, 'chat');
});

test('a yes button answers the open question: the mic closes, the reply is announced', async t => {
    const { device, asked } = await screenSatellite(t);
    assert.equal(device.events.find(e => e.type === 6).data.continue_conversation, '1', 'the question continues');

    // The device re-opens the mic for the answer — with the phrase of the last wake word, as ESPHome never clears it
    // (field report 2026-11-05: the press was ignored as "without an open question"); the user touches "yes" instead
    // of speaking.
    const opened = device.events.length;
    device.startPipeline('okay nabu');
    await waitFor(() => device.responses === 2, 'the follow-up pipeline');
    await sleep(150);
    assert.ok(!device.events.slice(opened).some(e => e.type === 10), 'no WAKE_WORD_END for the follow-up');
    const before = device.events.length;
    device.press('yes');
    await waitFor(() => device.announces.length === 1, 'the announced reply');

    const after = device.events.slice(before);
    assert.ok(
        after.some(e => e.type === 2),
        'RUN_END closes the microphone',
    );
    assert.ok(!after.some(e => e.type === 0 || e.type === 12), 'no error and no end of speech: nothing was said');
    assert.equal(device.stoppedBy, 'event 12', 'the first run ended normally');
    assert.equal(asked.length, 2);
    assert.equal(asked[1].question, 'Ja', 'the button goes on as the yes word of the voice language');
    assert.equal(asked[1].ctx.button, 'yes');
    assert.equal(asked[1].ctx.wakeWord, undefined);
    assert.deepEqual(
        { text: device.announces[0].text, startConversation: device.announces[0].startConversation },
        { text: 'Die Testlampe ist jetzt eingeschaltet.', startConversation: false },
    );
    await waitFor(() => device.fetched.length === 2, 'the device fetching the reply');

    // No question open any more: a press changes nothing.
    device.press('no');
    await sleep(300);
    assert.equal(asked.length, 2);
});

test('a button pressed before the mic opened answers too, and that mic is closed at once', async t => {
    const { device, asked } = await screenSatellite(t);
    device.press('no');
    await waitFor(() => device.announces.length === 1, 'the announced reply');
    assert.equal(asked[1].question, 'Nein');

    // The firmware still opens the mic for the question (its continue flag): it is closed without a pipeline.
    const before = device.events.length;
    device.startPipeline('okay nabu');
    await waitFor(() => device.events.length > before, 'the answer to the follow-up request');
    await sleep(200);
    assert.deepEqual(
        device.events.slice(before).map(e => e.type),
        [2],
        'only RUN_END: no RUN_START, nothing recorded',
    );
    assert.equal(device.responses, 1, 'the follow-up pipeline is not accepted');

    // A wake word afterwards is a new request as usual.
    device.startPipeline('okay nabu');
    await waitFor(() => device.responses === 2, 'the next pipeline');
});

test('the device stops its conversation right after the press: the answer still goes through', async t => {
    const { device, asked } = await screenSatellite(t);
    device.startPipeline('okay nabu');
    await waitFor(() => device.responses === 2, 'the follow-up pipeline');
    await sleep(100);
    const before = device.events.length;
    // Like the screen firmware: the event, then voice_assistant.stop at once
    device.press('yes');
    device.sendStop();
    await waitFor(() => device.announces.length === 1, 'the announced reply');
    assert.equal(asked[1].question, 'Ja');
    assert.deepEqual(
        device.events.slice(before).map(e => e.type),
        [2],
        'one RUN_END: the stop after the button ends nothing more',
    );
    // That stop dropped the device's continue flag, so a wake word right after is a new request, not a stale mic.
    device.startPipeline('okay nabu');
    await waitFor(() => device.responses === 3, 'the next pipeline');
});

test('the stop arrives before the press: the question waits for the report', async t => {
    const { device, asked } = await screenSatellite(t);
    device.startPipeline('okay nabu');
    await waitFor(() => device.responses === 2, 'the follow-up pipeline');
    await sleep(100);
    // State messages may be batched by the firmware, the stop is not: it can overtake the event.
    device.sendStop();
    await waitFor(() => device.events.at(-1).type === 2, 'the end of the follow-up run');
    device.press('no');
    await waitFor(() => device.announces.length === 1, 'the announced reply');
    assert.equal(asked[1].question, 'Nein');
    assert.equal(asked[1].ctx.button, 'no');
});

test('a spoken answer closes the question: a button afterwards is no answer', async t => {
    const { device, asked } = await screenSatellite(t);
    device.startPipeline('okay nabu', true);
    await waitFor(() => asked.length === 2, 'the spoken answer');
    assert.equal(asked[1].ctx.wakeWord, '', 'answered in the follow-up, not after a wake word');
    await waitFor(() => device.events.filter(e => e.type === 2).length === 2, 'the end of the answer');
    device.press('yes');
    await sleep(400);
    assert.equal(asked.length, 2, 'the press was ignored');
    assert.equal(device.announces.length, 0);
});

// ── dialog mode ─────────────────────────────────────────────────────────────

/**
 * A satellite whose first request, after the wake word, is answered normally. `texts` is what the speech recognition
 * hears next (then "wie spät ist es"); "Licht an" is done without words, like with the confirmation tone.
 */
async function dialogSatellite(t) {
    const device = fakeDevice({ speechMs: 600, maxStreamMs: 30000 });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();
    const texts = [];
    const asked = [];
    const changes = [];
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Salon' }],
        language: 'de',
        stt: { transcribe: async () => (texts.length ? texts.shift() : 'wie spät ist es') },
        tts: { synthesize: async text => ({ pcm: Buffer.alloc(text.length * 32), sampleRate: 16000 }) },
        answer: async (question, ctx) => {
            asked.push({ question, ctx });
            return question === 'Licht an' ? '' : `Antwort auf ${question}`;
        },
        media,
        silenceMs: 300,
        log: silentLog,
        onDialog: (d, room, on, reason) => changes.push({ on, reason }),
    });
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });
    await satellites.start();
    await waitFor(() => device.events.some(e => e.type === 2), 'the end of the first run');
    return { device, satellites, texts, asked, changes, name: satellites.devices()[0] };
}

test('dialog mode: no wake word, silence does not end the turn, every reply listens again, a stop ends it', async t => {
    const { device, satellites, asked, changes, name } = await dialogSatellite(t);
    assert.equal(device.events.find(e => e.type === 6).data.continue_conversation, '0', 'a plain request');
    assert.equal(satellites.dialog(name), false);

    // switched on while a request is answered ("Dialogmodus an"): the reply opens the mic, nothing is announced
    assert.equal(satellites.setDialog(name, true), true);
    assert.equal(satellites.dialog(name), true);
    assert.deepEqual(changes, [{ on: true, reason: 'command' }]);
    assert.equal(device.announces.length, 0);

    // The device opens its microphone — with the stale phrase of the last wake word, as ESPHome never clears it.
    const opened = device.events.length;
    device.startPipeline('okay nabu');
    await waitFor(() => device.responses === 2, 'the dialog microphone');
    // More than a window of silence: the detector starts over, the turn goes on.
    await waitFor(() => device.position() > 14000, 'more than one window of silence', 20000);
    const silent = device.events.slice(opened);
    assert.ok(!silent.some(e => e.type === 10), 'no WAKE_WORD_END in dialog mode');
    assert.ok(!silent.some(e => [0, 2, 12].includes(e.type)), 'silence neither ends the stream nor the run');

    device.speak();
    await waitFor(() => asked.length === 2, 'the request spoken in the dialog');
    assert.equal(asked[1].ctx.wakeWord, '', 'not a wake word');
    await waitFor(() => device.events.filter(e => e.type === 2).length === 2, 'the end of the reply');
    const reply = device.events.slice(opened);
    assert.equal(reply.find(e => e.type === 6).data.continue_conversation, '1', 'ESPHome reads it in INTENT_END');
    assert.equal(reply.find(e => e.type === 2).data.continue_conversation, '1', 'linux-voice-assistant in RUN_END');
    assert.equal(reply.find(e => e.type === 7).data.text, 'Antwort auf wie spät ist es');

    // The stop button (or the wake word during the reply) ends the dialog.
    device.sendStop();
    await waitFor(() => !satellites.dialog(name), 'the dialog mode ending');
    assert.deepEqual(changes.at(-1), { on: false, reason: 'stop' });
});

test('dialog mode: nothing recognised listens on, a wordless command answers with the tone, switched off the mic closes', async t => {
    const { device, satellites, texts, asked, changes, name } = await dialogSatellite(t);
    await waitFor(() => device.fetched.length === 1, 'the first reply played');

    // Switched on while idle (the state): the tone is announced and opens the microphone, no question is open.
    const tone = { pcm: Buffer.alloc(3200), sampleRate: 16000 };
    assert.equal(satellites.setDialog(name, true, tone), true);
    await waitFor(() => device.announces.length === 1, 'the tone that opens the microphone');
    assert.deepEqual(
        { text: device.announces[0].text, startConversation: device.announces[0].startConversation },
        { text: '', startConversation: true },
    );

    // A cough: speech the recognition makes no text of. No error, the device just listens again.
    texts.push('');
    let opened = device.events.length;
    device.startPipeline('okay nabu');
    await waitFor(() => device.responses === 2, 'the dialog microphone');
    // after the part the detector skips for the wake chirp
    await waitFor(() => device.position() > 2400, 'a moment of silence');
    device.speak();
    await waitFor(() => device.events.slice(opened).some(e => e.type === 2), 'the end of the turn');
    let turn = device.events.slice(opened);
    assert.ok(!turn.some(e => e.type === 0), 'no error');
    assert.ok(!turn.some(e => e.type === 4), 'no STT_END without text');
    assert.equal(turn.find(e => e.type === 6).data.continue_conversation, '1');
    assert.equal(turn.find(e => e.type === 2).data.continue_conversation, '1');
    assert.ok(turn.find(e => e.type === 8).data.url, 'a silent clip, after which the device listens again');
    assert.equal(asked.length, 1, 'nothing was asked');
    assert.equal(satellites.dialog(name), true);

    // A command done without words: the tone is the reply.
    texts.push('Licht an');
    opened = device.events.length;
    device.startPipeline('okay nabu');
    await waitFor(() => device.responses === 3, 'the next dialog microphone');
    await waitFor(() => device.position() > 2400, 'a moment of silence');
    device.speak();
    await waitFor(() => device.events.slice(opened).some(e => e.type === 2), 'the end of the command');
    turn = device.events.slice(opened);
    assert.equal(asked.at(-1).question, 'Licht an');
    assert.ok(turn.find(e => e.type === 8).data.url, 'the tone as the reply');
    assert.equal(turn.find(e => e.type === 2).data.continue_conversation, '1');

    // Listening, nobody speaks: switched off, the microphone closes at once.
    opened = device.events.length;
    device.startPipeline('okay nabu');
    await waitFor(() => device.responses === 4, 'the last dialog microphone');
    await sleep(150);
    assert.equal(satellites.setDialog(name, false), true);
    await waitFor(() => device.events.slice(opened).some(e => e.type === 2), 'the microphone closing');
    turn = device.events.slice(opened);
    assert.ok(
        turn.some(e => e.type === 12),
        'end of speech stops the stream',
    );
    assert.equal(turn.find(e => e.type === 2).data.continue_conversation, undefined, 'nothing more to listen for');
    assert.deepEqual(changes, [
        { on: true, reason: 'command' },
        { on: false, reason: 'command' },
    ]);
});

test('dialog mode: a device that does not listen again after its reply ends the mode', async t => {
    const { device, satellites, changes, name } = await dialogSatellite(t);
    satellites.setDialog(name, true);
    device.startPipeline('okay nabu');
    await waitFor(() => device.responses === 2, 'the dialog microphone');
    await waitFor(() => device.position() > 2400, 'a moment of silence');
    device.speak();
    await waitFor(() => device.fetched.length === 2, 'the reply played');
    // Field report 2026-11-05: the speaker stopped the reply itself and went idle — no microphone, the mode stayed on.
    await sleep(1000);
    assert.equal(satellites.dialog(name), true, 'the device gets a moment to open the microphone');
    await waitFor(() => !satellites.dialog(name), 'the dialog mode ending', 9000);
    assert.deepEqual(changes.at(-1), { on: false, reason: 'no-listen' });
});

// ── wake words ──────────────────────────────────────────────────────────────

/** Bring up a satellite against a fake device and wait until the handshake reported its wake words. */
async function connectedSatellite(t, opts = {}, satelliteOpts = {}, prepare = () => {}) {
    const device = fakeDevice({ speechMs: 0, ...opts });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();
    prepare(media);
    const reported = [];
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Küche' }],
        language: 'de',
        stt: { transcribe: async () => '' },
        tts: { synthesize: async () => ({ pcm: Buffer.alloc(0), sampleRate: 16000 }) },
        answer: async () => '',
        media,
        silenceMs: 300,
        log: silentLog,
        onWakeWords: (d, room, cfg) => reported.push(cfg),
        ...satelliteOpts,
    });
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });
    await satellites.start();
    await new Promise(resolve => setTimeout(resolve, 1200));
    return { device, satellites, reported, name: satellites.devices()[0] };
}

test('wake word configuration is reported on connect', async t => {
    const { reported, satellites, name } = await connectedSatellite(t);
    assert.ok(reported.length >= 1, 'the handshake must report the wake words');
    const cfg = reported[0];
    assert.deepEqual(cfg.active, ['okay_nabu']);
    assert.equal(cfg.max, 2);
    assert.deepEqual(
        cfg.available.map(w => w.id),
        ['okay_nabu', 'hey_jarvis', 'alexa'],
    );
    assert.deepEqual(cfg.available.find(w => w.id === 'okay_nabu').languages, ['en', 'de']);
    assert.deepEqual(satellites.wakeWords(name).active, ['okay_nabu']);
});

test('setting wake words reaches the device and is read back from it', async t => {
    const { device, satellites, reported, name } = await connectedSatellite(t);

    assert.equal(satellites.setWakeWords(name, ['okay_nabu', 'hey_jarvis']), true);
    await new Promise(resolve => setTimeout(resolve, 400));

    assert.deepEqual(device.setConfigCalls.at(-1), ['okay_nabu', 'hey_jarvis'], 'device must receive the ids');
    assert.deepEqual(reported.at(-1).active, ['okay_nabu', 'hey_jarvis'], 'and echo them back to us');
    assert.deepEqual(satellites.wakeWords(name).active, ['okay_nabu', 'hey_jarvis']);
});

test('unknown wake words are dropped rather than sent to the device', async t => {
    const { device, satellites, name } = await connectedSatellite(t);

    satellites.setWakeWords(name, ['okay_nabu', 'not_a_wake_word']);
    await new Promise(resolve => setTimeout(resolve, 400));

    assert.deepEqual(device.setConfigCalls.at(-1), ['okay_nabu'], 'only the known id may be sent');
});

test('more wake words than the device allows are trimmed to its limit', async t => {
    const { device, satellites, name } = await connectedSatellite(t);

    satellites.setWakeWords(name, ['okay_nabu', 'hey_jarvis', 'alexa']); // max is 2
    await new Promise(resolve => setTimeout(resolve, 400));

    assert.equal(device.setConfigCalls.at(-1).length, 2);
    assert.deepEqual(device.setConfigCalls.at(-1), ['okay_nabu', 'hey_jarvis']);
});

test('setting wake words on an unknown satellite reports failure', async t => {
    const { satellites } = await connectedSatellite(t);
    assert.equal(satellites.setWakeWords('no-such-device', ['alexa']), false);
    assert.equal(satellites.wakeWords('no-such-device'), null);
});

// ── custom (uploaded) wake words ────────────────────────────────────────────

/** Serve a prepared wake word like main.ts does and return the offer for the satellites. */
function offerFor(media, word) {
    media.serve(`/wakeword/${word.id}.json`, word.config, 'application/json');
    media.serve(`/wakeword/${word.id}.tflite`, word.model, 'application/octet-stream');
    return {
        id: word.id,
        phrase: word.phrase,
        languages: word.languages,
        size: word.size,
        sha256: word.sha256,
        path: `/wakeword/${word.id}.json`,
    };
}

test('an uploaded wake word is offered, downloaded on selection and becomes active', async t => {
    const word = prepareWakeWord({ model: microModel('a'), fileName: 'hey_hannah.tflite' }, 'de');
    const offers = [];
    const { device, satellites, reported, name } = await connectedSatellite(
        t,
        {},
        { externalWakeWords: () => offers },
        media => offers.push(offerFor(media, word)),
    );

    // Offered with everything the device needs to fetch and verify it…
    assert.equal(device.externals.length, 1);
    const offer = device.externals[0];
    assert.equal(offer.id, word.id);
    assert.equal(offer.phrase, 'Hey Hannah');
    assert.deepEqual(offer.languages, ['de']);
    assert.equal(offer.size, word.size);
    assert.equal(offer.sha256, word.sha256);
    assert.match(offer.url, new RegExp(`^http://127\\.0\\.0\\.1:\\d+/wakeword/${word.id}\\.json$`));
    // …and listed among the device's wake words, but not downloaded before anyone picks it.
    assert.ok(reported.at(-1).available.some(w => w.id === word.id && w.phrase === 'Hey Hannah'));
    assert.equal(device.downloads.length, 0);

    assert.equal(satellites.setWakeWords(name, ['okay_nabu', word.id]), true);
    await new Promise(resolve => setTimeout(resolve, 500));

    assert.deepEqual(
        device.downloads.map(d => [d.url.replace(/^.*\//, ''), d.status]),
        [
            [`${word.id}.json`, 200],
            [`${word.id}.tflite`, 200],
        ],
    );
    assert.equal(device.local[0].sha, word.sha256, 'the device got exactly the uploaded model');
    assert.deepEqual(reported.at(-1).active, ['okay_nabu', word.id]);
    // Downloaded *and* still offered: the device lists it twice, we show it once.
    assert.equal(reported.at(-1).available.filter(w => w.id === word.id).length, 1);
});

test('a wake word uploaded while connected reaches the device with the next offer', async t => {
    const offers = [];
    let media;
    const { device, satellites, reported } = await connectedSatellite(
        t,
        {},
        { externalWakeWords: () => offers },
        m => (media = m),
    );
    assert.equal(device.externals.length, 0);

    const word = prepareWakeWord({ model: microModel('b'), fileName: 'computer.tflite' }, 'en');
    offers.push(offerFor(media, word));
    assert.equal(satellites.refreshWakeWords(), 1);
    await new Promise(resolve => setTimeout(resolve, 300));

    assert.equal(device.externals[0]?.id, word.id);
    assert.ok(reported.at(-1).available.some(w => w.id === word.id));

    // Every request repeats the offer — the firmware forgets it otherwise.
    satellites.setWakeWords(satellites.devices()[0], ['okay_nabu']);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(device.externals[0]?.id, word.id);
});

test('a wake word selected right after it was offered is activated without waiting for the echo', async t => {
    const offers = [];
    let media;
    const { device, satellites, reported, name } = await connectedSatellite(
        t,
        {},
        { externalWakeWords: () => offers },
        m => (media = m),
    );
    // One click in the settings: store + offer, then select at once — before the device listed it.
    const word = prepareWakeWord({ model: microModel('d'), fileName: 'hey_bro.tflite' }, 'en');
    offers.push(offerFor(media, word));
    satellites.refreshWakeWords();
    assert.ok(!satellites.wakeWords(name).available.some(w => w.id === word.id), 'not yet echoed');
    assert.equal(satellites.setWakeWords(name, ['okay_nabu', word.id]), true);
    await new Promise(resolve => setTimeout(resolve, 500));

    assert.equal(device.local[0]?.sha, word.sha256, 'downloaded');
    assert.deepEqual(reported.at(-1).active, ['okay_nabu', word.id]);
});

test('a wake word the device cannot download is reported, and the old selection stays', async t => {
    const warnings = [];
    const word = prepareWakeWord({ model: microModel('c'), fileName: 'broken.tflite' }, 'de');
    const offers = [];
    const { device, satellites, reported, name } = await connectedSatellite(
        t,
        {},
        {
            externalWakeWords: () => offers,
            log: { ...silentLog, warn: msg => warnings.push(msg) },
        },
        // Offered, but the files are not on the media server.
        () => offers.push({ ...offerFor({ serve() {} }, word) }),
    );

    satellites.setWakeWords(name, [word.id]);
    await new Promise(resolve => setTimeout(resolve, 500));

    assert.equal(device.downloads[0]?.status, 404);
    assert.deepEqual(reported.at(-1).active, ['okay_nabu'], 'the device keeps what it had');
    assert.ok(
        warnings.some(w => w.includes('could not activate') && w.includes(word.id)),
        `expected a warning, got: ${warnings.join(' | ')}`,
    );
});

test('switching on an uploaded wake word reports the answer of the device', async t => {
    const word = prepareWakeWord({ model: microModel('e'), fileName: 'hey_bro.tflite' }, 'en');
    const offers = [];
    const { satellites, reported, name } = await connectedSatellite(t, {}, { externalWakeWords: () => offers }, media =>
        offers.push(offerFor(media, word)),
    );
    assert.equal(reported.at(-1).ownWords, true, 'the device lists the offered word');

    const answer = await new Promise(resolve => satellites.setWakeWords(name, ['okay_nabu', word.id], resolve));
    assert.deepEqual(answer.active, ['okay_nabu', word.id], 'the answer comes after the download');
});

test('a device that ignores offered wake words is recognised', async t => {
    const warnings = [];
    const word = prepareWakeWord({ model: microModel('f'), fileName: 'hey_bro.tflite' }, 'en');
    const offers = [];
    const { device, satellites, reported, name } = await connectedSatellite(
        t,
        { takesOffers: false },
        { externalWakeWords: () => offers, log: { ...silentLog, warn: msg => warnings.push(msg) } },
        media => offers.push(offerFor(media, word)),
    );
    assert.equal(reported.at(-1).ownWords, false, 'offered, but not listed');
    assert.equal(satellites.wakeWords(name).ownWords, false);

    const answer = await new Promise(resolve => satellites.setWakeWords(name, ['okay_nabu', word.id], resolve));
    assert.deepEqual(answer.active, ['okay_nabu'], 'the device keeps its own selection');
    assert.equal(answer.ownWords, false);
    assert.equal(device.downloads.length, 0);
    assert.ok(
        warnings.some(w => w.includes(word.id) && w.includes('does not take wake words from ioBroker')),
        `expected the reason in the warning, got: ${warnings.join(' | ')}`,
    );

    // A request without offers says nothing about it: the device stays known as one that ignores them.
    offers.length = 0;
    satellites.refreshWakeWords();
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(reported.at(-1).ownWords, false);
});

test('a device without offers leaves it open whether it takes them', async t => {
    const { reported } = await connectedSatellite(t, {}, { externalWakeWords: () => [] });
    assert.equal(reported.at(-1).ownWords, undefined);
});

test('a wake-word answer that cannot come any more is reported as null', async t => {
    const { satellites, name } = await connectedSatellite(t);
    const answer = new Promise(resolve => satellites.setWakeWords(name, ['okay_nabu'], resolve));
    // Stopped before the device could answer: nobody waits for an answer forever.
    await satellites.stop();
    assert.equal(await answer, null);
});

// ── second check of the wake word (USE_WAKE_WORD) ───────────────────────────

/** `VoiceAssistantRequestFlag.USE_WAKE_WORD` */
const USE_WAKE_WORD = 2;

/**
 * A satellite that asks to check its wake word. Its recording starts before the detection: `chirpMs` is the wake word,
 * `speechMs` what follows in the same breath. The speech recognition answers from `transcripts` in turn (an Error
 * throws).
 */
async function checkedSatellite(t, transcripts, deviceOpts = {}) {
    const device = fakeDevice({ autoWake: false, ...deviceOpts });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();
    const asked = [];
    const discarded = [];
    const sttAudioMs = [];
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Salon' }],
        language: 'ru',
        stt: {
            transcribe: async pcm => {
                sttAudioMs.push(pcm.length / 32);
                const next = transcripts.shift() ?? '';
                if (next instanceof Error) {
                    throw next;
                }
                return next;
            },
        },
        tts: { synthesize: async text => ({ pcm: Buffer.alloc(text.length * 32), sampleRate: 16000 }) },
        answer: async (question, ctx) => {
            asked.push({ question, ctx });
            return 'Готово.';
        },
        onDiscarded: capture => discarded.push(capture),
        media,
        silenceMs: 300,
        log: silentLog,
    });
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });
    await satellites.start();
    await waitFor(() => satellites.devices().length === 1, 'the connection');
    return { device, asked, discarded, sttAudioMs };
}

const eventTypes = device => device.events.map(e => e.type);

test('a checked wake word said in one breath with the request: confirmed, then cut from the text', async t => {
    const { device, asked, sttAudioMs } = await checkedSatellite(t, ['Алиса, включи', 'Алиса, включи свет']);
    device.startPipeline('Alisa', true, USE_WAKE_WORD);
    await waitFor(() => asked.length === 1, 'the request');
    // The request ended before the check had its 2 s, so the events after the check and the answer leave at once: the
    // device may not have read them yet (it did not on a slower CI machine).
    await waitFor(() => eventTypes(device).includes(3), 'STT_START at the device');

    assert.equal(asked[0].question, 'включи свет', 'the wake word is not part of the request');
    assert.equal(asked[0].ctx.wakeWord, 'Alisa');
    assert.deepEqual(asked[0].ctx.vad.wakeCheck && asked[0].ctx.vad.wakeCheck.heard, 'Алиса, включи');
    assert.ok(sttAudioMs[0] <= 2000, `the check hears only the start, got ${sttAudioMs[0]} ms`);
    const types = eventTypes(device);
    assert.deepEqual(types.slice(0, 2), [1, 9], 'RUN_START, WAKE_WORD_START — nothing to hear yet');
    assert.ok(types.indexOf(10) > 1, 'WAKE_WORD_END only after the check');
    assert.ok(types.indexOf(3) > types.indexOf(10), 'STT_START after it');
});

test('a checked wake word alone: the request after the acknowledgement is recorded on its own', async t => {
    const { device, asked } = await checkedSatellite(t, ['Алиса', 'включи свет'], { speechMs: 0 });
    device.startPipeline('Alisa', true, USE_WAKE_WORD);
    await waitFor(() => device.events.some(e => e.type === 10), 'WAKE_WORD_END');
    await sleep(150); // the acknowledgement plays; then the user speaks
    device.speak(1500);
    await waitFor(() => asked.length === 1, 'the request');

    assert.equal(asked[0].question, 'включи свет');
    assert.equal(asked[0].ctx.vad.wakeCheck.confirmed, true);
});

test('a wake word the check does not hear: no answer, not a sound', async t => {
    const tv = 'Mitten in der Ecke ist, die wohl wie kaum eine andere das Bild verkörpert';
    const { device, asked, discarded, sttAudioMs } = await checkedSatellite(t, [tv], { speechMs: 3000 });
    device.startPipeline('hey_luna', true, USE_WAKE_WORD);
    await waitFor(() => device.events.some(e => e.type === 2), 'RUN_END');
    await sleep(100);

    const types = eventTypes(device);
    assert.ok(!types.includes(10), 'no WAKE_WORD_END: the device never acknowledges the wake word');
    assert.ok(!types.includes(3) && !types.includes(7), 'no speech recognition, no reply');
    const error = device.events.find(e => e.type === 0);
    assert.equal(error && error.data.code, 'wake-word-timeout', 'the code ESPHome takes without an error sound');
    assert.equal(asked.length, 0, 'nobody is asked');
    assert.equal(sttAudioMs.length, 1, 'the recognition ran once, for the check');
    assert.equal(discarded[0].reason, 'wake-rejected');
    assert.equal(discarded[0].vad.wakeCheck.heard, tv);
    assert.equal(discarded[0].wakeWord, 'hey_luna');
});

test('a recognition that fails during the check does not make the satellite deaf', async t => {
    const { device, asked } = await checkedSatellite(t, [new Error('STT down'), 'Алиса, включи свет']);
    device.startPipeline('Alisa', true, USE_WAKE_WORD);
    await waitFor(() => asked.length === 1, 'the request');
    assert.equal(asked[0].question, 'включи свет');
    assert.equal(asked[0].ctx.vad.wakeCheck.error, 'STT down');
});

test('without the flag nothing is checked', async t => {
    const { device, asked, sttAudioMs } = await checkedSatellite(t, ['включи свет']);
    device.startPipeline('Alisa', true);
    await waitFor(() => asked.length === 1, 'the request');
    assert.equal(sttAudioMs.length, 1);
    assert.equal(asked[0].ctx.vad.wakeCheck, undefined);
    assert.deepEqual(eventTypes(device).slice(0, 2), [1, 10], 'RUN_START, WAKE_WORD_END at once');
});

// ── device settings (entities) ──────────────────────────────────────────────

test('the device settings a satellite exposes are discovered', async t => {
    const { satellites, name } = await connectedSatellite(t);
    const entities = satellites.entities(name);

    assert.deepEqual(
        entities.map(e => e.objectId),
        ['temperature', 'occupancy', 'wifi_bssid', 'thinking_sound', 'mic_gain', 'mic_noise'],
    );
    const gain = entities.find(e => e.objectId === 'mic_gain');
    assert.equal(gain.kind, 'number');
    assert.equal(gain.min, 0);
    assert.equal(gain.max, 31);
    assert.equal(gain.value, 10, 'the value the device pushed after announcing must be picked up');

    const noise = entities.find(e => e.objectId === 'mic_noise');
    assert.deepEqual(noise.options, ['Off', 'Low', 'Medium', 'High', 'Max']);
    assert.equal(noise.value, 'Medium');
    assert.equal(entities.find(e => e.objectId === 'thinking_sound').value, false);
});

test('a satellite also reports what it measures about its room, read-only', async t => {
    const { satellites, name } = await connectedSatellite(t);
    const entities = satellites.entities(name);

    const temp = entities.find(e => e.objectId === 'temperature');
    assert.equal(temp.kind, 'sensor');
    assert.equal(temp.writable, false);
    assert.equal(temp.unit, '°C');
    assert.equal(temp.decimals, 1);
    // The device sent 21.5 and then a `missing_state` update: the last reading must survive, because
    // "no reading yet" is not the same as 0 degrees.
    assert.equal(temp.value, 21.5);

    const occupancy = entities.find(e => e.objectId === 'occupancy');
    assert.equal(occupancy.kind, 'binarySensor');
    assert.equal(occupancy.writable, false);
    assert.equal(occupancy.value, true);

    const bssid = entities.find(e => e.objectId === 'wifi_bssid');
    assert.equal(bssid.kind, 'textSensor');
    assert.equal(bssid.writable, false);
    assert.equal(bssid.value, 'a4:2b:b0:11:22:33');

    // Read-only means read-only: a write attempt is refused rather than silently sent.
    assert.equal(satellites.setEntity(name, 'temperature', 25), false);
});

test('a setting is written to the device and the reported value comes back', async t => {
    const { device, satellites, name } = await connectedSatellite(t);

    assert.equal(satellites.setEntity(name, 'mic_gain', 20), true);
    assert.equal(satellites.setEntity(name, 'thinking_sound', true), true);
    assert.equal(satellites.setEntity(name, 'mic_noise', 'High'), true);
    await new Promise(resolve => setTimeout(resolve, 400));

    assert.deepEqual(
        device.commands.map(c => [c.kind, c.value]),
        [
            ['number', 20],
            ['switch', true],
            ['select', 'High'],
        ],
    );
    const now = id => satellites.entities(name).find(e => e.objectId === id).value;
    assert.equal(now('mic_gain'), 20);
    assert.equal(now('thinking_sound'), true);
    assert.equal(now('mic_noise'), 'High');
});

test('float32 values of the device arrive as the numbers it meant', () => {
    const { EntityRegistry, float32 } = require('../../build/lib/voice/esphomeEntities.js');
    // What the protobuf float fields really hand over (measured on a ThirdReality speaker).
    assert.equal(float32(0.5000000237487257), 0.5);
    assert.equal(float32(0.0010000000474974513), 0.001);
    assert.equal(float32(0.9020000428427011), 0.902);
    assert.equal(float32(4000), 4000);
    assert.equal(float32(21.3999996185302734), 21.4);

    // Through the real message path: a float field set to 0.001 comes back as float32.
    const registry = new EntityRegistry();
    const announce = new pb.ListEntitiesNumberResponse();
    announce.setKey(9);
    announce.setObjectId('stop_word_sensitivity');
    announce.setName('Stop Word Sensitivity');
    announce.setMinValue(0);
    announce.setMaxValue(1);
    announce.setStep(0.001);
    const [decodedAnnounce] = decode(encode(announce)).frames;
    const entity = registry.addFromAnnouncement(decodedAnnounce.name, decodedAnnounce.message);
    assert.equal(entity.step, 0.001, 'not 0.0010000000474974513');
    const state = new pb.NumberStateResponse();
    state.setKey(9);
    state.setState(0.5);
    const [decodedState] = decode(encode(state)).frames;
    assert.equal(registry.applyState(decodedState.name, decodedState.message).value, 0.5);
});

test('out-of-range numbers are clamped to what the device allows', async t => {
    const { device, satellites, name } = await connectedSatellite(t);

    satellites.setEntity(name, 'mic_gain', 9999); // max is 31
    satellites.setEntity(name, 'mic_gain', -5); // min is 0
    await new Promise(resolve => setTimeout(resolve, 400));

    assert.deepEqual(
        device.commands.map(c => c.value),
        [31, 0],
    );
});

test('a select takes its own options in any case and rejects anything else', async t => {
    const { device, satellites, name } = await connectedSatellite(t);

    assert.equal(satellites.setEntity(name, 'mic_noise', 'hIgH'), true, 'case must not matter');
    assert.equal(satellites.setEntity(name, 'mic_noise', 'Bogus'), false);
    assert.equal(satellites.setEntity(name, 'no_such_control', 1), false);
    await new Promise(resolve => setTimeout(resolve, 300));

    assert.equal(device.commands.length, 1, 'only the valid write may reach the device');
    assert.equal(device.commands[0].value, 'High', 'and it must be sent with the device spelling');
});

test('text entities are read and written within their limits', async t => {
    const { device, satellites, name } = await connectedSatellite(t, { screen: true });
    const entity = id => satellites.entities(name).find(e => e.objectId === id);

    const label = entity('value_1_label');
    assert.equal(label.kind, 'text');
    assert.equal(label.writable, true);
    assert.equal(label.maxLength, 20);
    assert.equal(label.value, 'Wert 1');
    assert.equal(entity('pin').password, true, 'the adapter keeps a password text out of the states');
    assert.equal(label.password, false);

    assert.equal(satellites.setEntity(name, 'value_1_label', 'Licht Büro'), true);
    assert.equal(satellites.setEntity(name, 'value_1_unit', '°C'), true);
    // 20 characters, but 21 bytes: the firmware counts bytes
    assert.equal(satellites.setEntity(name, 'value_1_label', 'Lüftung Badezimmer 1'), false);
    assert.equal(satellites.setEntity(name, 'value_1_unit', 'm3/h'), false, 'the pattern allows no digits');
    assert.equal(satellites.setEntity(name, 'value_1_label', { text: 'x' }), false);
    await sleep(300);

    assert.deepEqual(
        device.commands.filter(c => c.kind === 'text').map(c => [c.key, c.value]),
        [
            [52, 'Licht Büro'],
            [53, '°C'],
        ],
    );
    assert.equal(entity('value_1_label').value, 'Licht Büro', 'the device echoes what it took');
});

test('a firmware update entity can be asked to check for a new version now', async t => {
    const { device, satellites, name } = await connectedSatellite(t, { screen: true });
    const latest = () => satellites.entities(name).find(e => e.objectId === 'firmware').value.latestVersion;
    assert.equal(latest(), '1.0.0');

    assert.equal(satellites.setEntity(name, 'firmware', 'check'), true);
    await sleep(300);
    assert.deepEqual(
        device.commands.filter(c => c.kind === 'update').map(c => c.value),
        [2],
        'UpdateCommandRequest with UPDATE_COMMAND_CHECK',
    );
    assert.equal(latest(), '1.1.0', 'the device reports what the check found');
});

test('lights and buttons are announced with what they can do', async t => {
    const { satellites, name } = await connectedSatellite(t, { lights: true });
    const entity = id => satellites.entities(name).find(e => e.objectId === id);

    const screen = entity('screen');
    assert.equal(screen.kind, 'light');
    assert.equal(screen.supportsBrightness, true);
    assert.equal(screen.supportsColor, false, 'COLOR_MODE_BRIGHTNESS has no RGB');
    assert.deepEqual(screen.effects, []);
    assert.deepEqual(screen.value, { on: true, brightness: 80, color: '#ffffff', effect: 'None' });

    const ring = entity('led_ring');
    assert.equal(ring.supportsBrightness, true, 'COLOR_MODE_RGB dims too');
    assert.equal(ring.supportsColor, true);
    assert.deepEqual(ring.effects, ['Rainbow', 'Pulse']);
    assert.deepEqual(ring.value, { on: false, brightness: 100, color: '#0000ff', effect: 'None' });

    const dim = entity('dim_screen');
    assert.equal(dim.kind, 'button');
    assert.equal(dim.writable, true);
    assert.equal(dim.value, undefined, 'a button has no state');
});

test('a light is switched, dimmed, coloured and given an effect the way Home Assistant does it', async t => {
    const { device, satellites, name } = await connectedSatellite(t, { lights: true });
    const set = (id, value) => satellites.setEntity(name, id, value);

    assert.equal(set('screen', false), true);
    assert.equal(set('screen', { brightness: 50 }), true, 'a brightness turns the screen on');
    assert.equal(set('screen', { brightness: 0 }), true, '0 % is off, not a brightness');
    assert.equal(set('screen', { brightness: 150 }), true, 'clamped to 100 %');
    assert.equal(set('screen', { color: '#ff0000' }), false, 'the backlight has no colour');
    assert.equal(set('screen', { effect: 'Rainbow' }), false, 'nor effects');
    assert.equal(set('screen', { brightness: 'hell' }), false);
    assert.equal(set('screen', {}), false, 'nothing to do is no command');

    assert.equal(set('led_ring', { color: '#804000' }), true);
    assert.equal(set('led_ring', { effect: 'rainbow' }), true, 'in any case, sent in the device spelling');
    assert.equal(set('led_ring', { effect: '' }), true, 'empty = no effect');
    assert.equal(set('led_ring', { effect: 'Disco' }), false);
    assert.equal(set('led_ring', { color: 'red' }), false, 'only #rrggbb / #rgb');
    assert.equal(set('led_ring', { brightness: 30, on: false }), true, 'an explicit on wins');
    assert.equal(set('led_ring', { color: '#000' }), true, 'black is off');
    await sleep(400);

    const commands = device.commands.filter(c => c.kind === 'light');
    // the protobuf floats are 32 bit: 0.3 comes back as 0.30000001192092896
    const round = c => ({
        ...c,
        ...(c.brightness !== undefined ? { brightness: Math.round(c.brightness * 1000) / 1000 } : {}),
        ...(c.rgb ? { rgb: c.rgb.map(v => Math.round(v * 1000) / 1000) } : {}),
        ...(c.colorBrightness !== undefined ? { colorBrightness: Math.round(c.colorBrightness * 1000) / 1000 } : {}),
    });
    assert.deepEqual(commands.map(round), [
        { kind: 'light', key: 70, on: false },
        { kind: 'light', key: 70, on: true, brightness: 0.5 },
        { kind: 'light', key: 70, on: false },
        { kind: 'light', key: 70, on: true, brightness: 1 },
        // normalised to the brightest channel, its brightness apart — as Home Assistant sends a colour
        { kind: 'light', key: 71, on: true, rgb: [1, 0.5, 0], colorBrightness: 0.502 },
        { kind: 'light', key: 71, on: true, effect: 'Rainbow' },
        { kind: 'light', key: 71, effect: 'None' },
        { kind: 'light', key: 71, on: false, brightness: 0.3 },
        { kind: 'light', key: 71, on: false },
    ]);
    const ring = satellites.entities(name).find(e => e.objectId === 'led_ring').value;
    // the device keeps the colour normalised (1, 0.5, 0) and its brightness apart (0.502): read back as written
    assert.deepEqual(ring, { on: false, brightness: 30, color: '#804000', effect: 'None' }, 'what the device echoed');
});

test('a button is pressed by true and never by false', async t => {
    const { device, satellites, name } = await connectedSatellite(t, { lights: true });
    assert.equal(satellites.setEntity(name, 'dim_screen', true), true);
    assert.equal(satellites.setEntity(name, 'dim_screen', undefined), true, 'setControl without a value presses');
    assert.equal(satellites.setEntity(name, 'dim_screen', false), false);
    await sleep(300);
    assert.deepEqual(
        device.commands.filter(c => c.kind === 'button'),
        [
            { kind: 'button', key: 72 },
            { kind: 'button', key: 72 },
        ],
    );
});

test('a write to a control is confirmed: commands and buttons as written, settings by the device report', () => {
    const { controlWrite } = require('../../build/lib/voice/esphomeEntities.js');
    // the device reports nothing for these: confirmed with the value as written once it was sent
    assert.deepEqual(controlWrite('mediaPlayer', 'command', 'stop'), { send: 'stop', ack: 'written' });
    assert.deepEqual(controlWrite('update', 'install', true), { send: 'install', ack: 'written' });
    assert.deepEqual(controlWrite('update', 'check', true), { send: 'check', ack: 'written' });
    assert.deepEqual(controlWrite('button', '', true), { send: true, ack: 'written' });
    // a released button sends nothing, and is confirmed all the same
    assert.deepEqual(controlWrite('update', 'install', false), { ack: 'written' });
    assert.deepEqual(controlWrite('button', '', false), { ack: 'written' });
    // the device reports the value it took
    assert.deepEqual(controlWrite('switch', '', true), { send: true, ack: 'reported' });
    assert.deepEqual(controlWrite('number', '', 2400), { send: 2400, ack: 'reported' });
    assert.deepEqual(controlWrite('select', '', 'High'), { send: 'High', ack: 'reported' });
    assert.deepEqual(controlWrite('mediaPlayer', 'volume', 0.4), { send: 0.4, ack: 'reported' });
    assert.deepEqual(controlWrite('light', 'brightness', 30), { send: { brightness: 30 }, ack: 'reported' });
    assert.deepEqual(controlWrite('light', 'on', false), { send: { on: false }, ack: 'reported' });
    // not connected: the kind is unknown, the value goes to the device (which fails) as before
    assert.deepEqual(controlWrite(undefined, '', false), { send: false, ack: 'reported' });
    // read-only leaves of a compound entity
    assert.deepEqual(controlWrite('mediaPlayer', 'state', 'idle'), { ack: 'none' });
    assert.deepEqual(controlWrite('update', 'progress', 50), { ack: 'none' });
});

test('colours are read as #rrggbb or #rgb', () => {
    const { parseColor } = require('../../build/lib/voice/esphomeEntities.js');
    assert.deepEqual(parseColor('#ff8000'), [255, 128, 0]);
    assert.deepEqual(parseColor('FF8000'), [255, 128, 0]);
    assert.deepEqual(parseColor(' #f80 '), [255, 136, 0]);
    assert.equal(parseColor('red'), null);
    assert.equal(parseColor('#ff80'), null);
    assert.equal(parseColor(0xff8000), null);
});

test('a URL plays on the media player as music, not as an announcement', async t => {
    const { device, satellites, name } = await connectedSatellite(t, { formats: [['flac', 48000, 1, 'announcement']] });
    const player = satellites.entities(name).find(e => e.kind === 'mediaPlayer');
    assert.ok(player, 'the fake device has a media player');
    assert.equal(satellites.setEntity(name, player.objectId, { url: 'http://radio.example/bob.mp3' }), true);
    assert.equal(satellites.setEntity(name, player.objectId, 'stop'), true);
    assert.equal(satellites.setEntity(name, player.objectId, { url: '  ' }), false, 'no URL, no command');
    await sleep(300);
    assert.deepEqual(
        device.commands.filter(c => c.kind === 'mediaPlayer').map(c => c.value),
        [{ url: 'http://radio.example/bob.mp3', announcement: false }, 2],
        'media_url with has_announcement = true, announcement = false; then STOP',
    );
    // a live stream of ours is addressed with the host the device reaches us on
    assert.match(satellites.mediaUrl(name, '/stream/x.flac'), /^http:\/\/127\.0\.0\.1:\d+\/stream\/x\.flac$/);
    assert.equal(satellites.mediaUrl('nobody', '/stream/x.flac'), null);
});

test('a text pattern is matched against the whole value', () => {
    const { matchesPattern } = require('../../build/lib/voice/esphomeEntities.js');
    assert.equal(matchesPattern('°C', '[^0-9]*'), true);
    assert.equal(matchesPattern('m3', '[^0-9]*'), false);
    assert.equal(matchesPattern('abc', 'b'), false, 'like an HTML pattern: the whole value');
    assert.equal(matchesPattern('abc', '(unclosed'), true, 'a pattern JavaScript cannot read is not held against it');
});

test('timers are mirrored to the satellite as started / updated / cancelled', async t => {
    const { device, satellites, name } = await connectedSatellite(t);

    const timer = { type: 'started', id: 't1', name: 'Nudeln', totalSeconds: 600, secondsLeft: 600, active: true };
    assert.equal(satellites.timerEvent(null, timer), 1, 'a broadcast must reach the connected device');
    assert.equal(satellites.timerEvent(name, { ...timer, type: 'updated', secondsLeft: 540 }), 1);
    assert.equal(satellites.timerEvent(name, { ...timer, type: 'cancelled', secondsLeft: 0, active: false }), 1);
    await new Promise(resolve => setTimeout(resolve, 400));

    assert.deepEqual(
        device.timerEvents.map(e => [e.type, e.left, e.active]),
        [
            [0, 600, true], // started
            [1, 540, true], // updated
            [2, 0, false], // cancelled
        ],
    );
    assert.equal(device.timerEvents[0].name, 'Nudeln');
    assert.equal(device.timerEvents[0].total, 600);
    assert.equal(satellites.timerEvent('no-such-device', timer), 0);
});

// ── conversation end, reply format, entities of current firmware ────────────

/** Wait until `check()` holds (or the deadline passes) — the fake device runs on real timers. */
async function until(check, ms = 8000) {
    for (const deadline = Date.now() + ms; !check() && Date.now() < deadline;) {
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

test('the device ending the conversation while the answer is worked out gets RUN_END, and no reply', async t => {
    // The firmware waits for an answer after STT_VAD_END; a wake word then sends `start:false` and nothing else.
    const device = fakeDevice({ speechMs: 600, stopAfterVadEndMs: 100 });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();
    const seen = { answered: false, spoken: false, statuses: [] };
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Gast' }],
        language: 'de',
        stt: {
            transcribe: async () => {
                await new Promise(resolve => setTimeout(resolve, 600)); // still recognising when the stop comes
                return 'licht an';
            },
        },
        tts: {
            synthesize: async () => {
                seen.spoken = true;
                return { pcm: Buffer.alloc(3200), sampleRate: 16000 };
            },
        },
        answer: async () => {
            seen.answered = true;
            return 'Ok';
        },
        media,
        silenceMs: 300,
        log: silentLog,
        onStatus: (_d, _r, status) => seen.statuses.push(status),
        expectsFollowUp: () => false,
    });
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await until(() => device.events.some(e => e.type === 2));
    await new Promise(resolve => setTimeout(resolve, 1200)); // let the STT finish: it must stay silent

    const types = device.events.map(e => e.type);
    const vadEnd = types.indexOf(12);
    assert.ok(vadEnd >= 0, 'the utterance was closed');
    assert.deepEqual(types.slice(vadEnd), [12, 2], 'RUN_END answers the stop, nothing follows');
    assert.equal(seen.answered, false, 'the request is not answered any more');
    assert.equal(seen.spoken, false);
    assert.equal(seen.statuses.at(-1), 'idle');
});

test('a stop outside a conversation ends it on the device, but the echo of our own error is left alone', async t => {
    const device = fakeDevice({ speechMs: 600 });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Gast' }],
        language: 'de',
        stt: { transcribe: async () => '' },
        tts: { synthesize: async () => ({ pcm: Buffer.alloc(3200), sampleRate: 16000 }) },
        answer: async () => 'Ok',
        media,
        silenceMs: 300,
        log: silentLog,
        expectsFollowUp: () => false,
    });
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await until(() => device.events.some(e => e.type === 2));
    const runEnds = () => device.events.filter(e => e.type === 2).length;
    assert.equal(runEnds(), 1);

    // The firmware answers our error with `signal_stop_()` — that one needs no reply.
    device.sendStop();
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(runEnds(), 1, 'no second RUN_END for the echo of the error');

    // Later, a device still waiting in the conversation (it missed a RUN_END) asks to stop: end it there.
    await new Promise(resolve => setTimeout(resolve, 2000));
    device.sendStop();
    await until(() => runEnds() === 2, 2000);
    assert.equal(runEnds(), 2, 'a stop outside a conversation gets its RUN_END');
});

test('replies go out as FLAC at the rate the media player asks for, and ids are derived without object_id', async t => {
    // ESPHome 2026.10: the player decodes only what its pipelines use, and announcements carry no object_id.
    const device = fakeDevice({
        speechMs: 600,
        objectIds: false,
        formats: [
            ['mp3', 44100, 2, 'default'],
            ['flac', 48000, 1, 'announcement'],
        ],
    });
    const port = await device.listen();
    const media = new MediaServer({ port: 0, log: silentLog });
    await media.start();
    const seen = { info: [], entities: [] };
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Gast' }],
        language: 'de',
        // A slow STT: the reply is published after the entity list has arrived, as on a real device.
        stt: {
            transcribe: async () => {
                await new Promise(resolve => setTimeout(resolve, 300));
                return 'wie spät ist es';
            },
        },
        tts: { synthesize: async () => ({ pcm: Buffer.alloc(4800), sampleRate: 24000 }) },
        answer: async () => 'Es ist zwölf',
        media,
        silenceMs: 300,
        log: { ...silentLog, info: m => seen.info.push(m) },
        onEntities: (_d, _r, entities) => (seen.entities = entities),
        expectsFollowUp: () => false,
    });
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await until(() => device.fetched.length > 0);

    assert.deepEqual(
        seen.entities.map(e => e.objectId).sort(),
        // The fake's own ids do not all come from the names (mic_noise = 'Noise Suppression'); a real device's do.
        ['bssid', 'fake_speaker', 'mic_gain', 'noise_suppression', 'occupancy', 'temperature', 'thinking_sound'],
        'ids from the names, as older firmware sent them; the nameless player is named after the device',
    );
    const ttsEnd = device.events.find(e => e.type === 8);
    assert.match(ttsEnd.data.url, /\/media\/[0-9a-f]+\.flac$/);
    const body = device.fetched.at(-1).body;
    assert.equal(body.subarray(0, 4).toString('latin1'), 'fLaC');
    const packed = body.readBigUInt64BE(8 + 10);
    assert.equal(Number(packed >> 44n), 48000, 'at the rate of the announcement format');
    assert.equal(Number(packed & 0xfffffffffn), 4800, '100 ms of 24 kHz speech is 4800 samples at 48 kHz');
    assert.ok(
        seen.info.some(m => /spoken replies as FLAC 48000 Hz/.test(m)),
        `the log says which format: ${seen.info.join(' | ')}`,
    );
});
