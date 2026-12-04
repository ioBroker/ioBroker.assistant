'use strict';
// Piper voices come from the tag v1.0.0 of rhasspy/piper-voices (issue #55): `main` moved to the format of Piper 1.5,
// with phonemes of several codepoints that the bundled Piper 2023.11.14-2 aborts on. A local server plays both
// revisions; the configs are cut down from the real de_DE-thorsten-medium of each revision.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { PiperTts, voiceConfigProblem } = require('../../build/lib/voice/piper');

const silent = { debug() {}, info() {}, warn() {}, error() {} };

const OLD = JSON.stringify({
    audio: { sample_rate: 22050 },
    piper_version: '1.0.0',
    phoneme_id_map: { _: [0], a: [14], ɪ: [74], ʊ: [100] },
});
const NEW = JSON.stringify({
    audio: { sample_rate: 22050 },
    piper_version: '1.5.0',
    phoneme_id_map: { _: [0], a: [14], ɪ: [74], aɪ: [156], aʊ: [157] },
});
const OLD_16K = JSON.stringify({ audio: { sample_rate: 16000 }, phoneme_id_map: { a: [1] } });

const voicePath = (revision, voice) => {
    const [locale, speaker, quality] = voice.split('-');
    return `/${revision}/${locale.split('_')[0]}/${locale}/${speaker}/${quality}/${voice}`;
};

/** `files`: path → content. Records every request. */
async function voiceServer(t, files) {
    const requests = [];
    const server = http.createServer((req, res) => {
        const url = decodeURIComponent(req.url);
        requests.push(url);
        if (url in files) {
            res.end(files[url]);
        } else {
            res.statusCode = 404;
            res.end('Entry not found');
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return { base: `http://127.0.0.1:${server.address().port}`, requests };
}

function dataDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piper-voices-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

const stored = (dir, voice, ext) => path.join(dir, 'piper-voices', `${voice}.${ext}`);

test('voiceConfigProblem: phonemes of several codepoints, not several UTF-16 units', () => {
    assert.equal(voiceConfigProblem(OLD), '');
    assert.equal(voiceConfigProblem(NEW), 'has phonemes of several characters (aɪ, aʊ)');
    assert.equal(voiceConfigProblem(JSON.stringify({ phoneme_id_map: { '𝓍': [1] } })), '', 'one codepoint, two units');
    assert.equal(voiceConfigProblem('{"phoneme_id_map":'), 'has an unreadable config');
    assert.equal(voiceConfigProblem('{}'), '');
});

test('a new voice comes from v1.0.0, not from main', async t => {
    const voice = 'de_DE-thorsten-medium';
    const { base, requests } = await voiceServer(t, {
        [`${voicePath('v1.0.0', voice)}.onnx.json`]: OLD,
        [`${voicePath('v1.0.0', voice)}.onnx`]: 'old model',
        [`${voicePath('main', voice)}.onnx.json`]: NEW,
        [`${voicePath('main', voice)}.onnx`]: 'new model',
    });
    const dir = dataDir(t);
    const tts = new PiperTts(dir, voice, silent, base);

    const result = await tts.ensureVoice(voice);

    assert.equal(result.sampleRate, 22050);
    assert.equal(fs.readFileSync(stored(dir, voice, 'onnx'), 'utf8'), 'old model');
    assert.equal(fs.readFileSync(stored(dir, voice, 'onnx.json'), 'utf8'), OLD);
    assert.ok(
        requests.every(r => r.startsWith('/v1.0.0/')),
        requests.join('\n'),
    );

    await tts.ensureVoice(voice);
    assert.equal(requests.length, 2, 'checked once per start');
});

test('a voice stored from main by an earlier version is replaced by the one of v1.0.0', async t => {
    const voice = 'de_DE-thorsten-medium';
    const { base, requests } = await voiceServer(t, {
        [`${voicePath('v1.0.0', voice)}.onnx.json`]: OLD,
        [`${voicePath('v1.0.0', voice)}.onnx`]: 'old model',
    });
    const dir = dataDir(t);
    fs.mkdirSync(path.join(dir, 'piper-voices'));
    fs.writeFileSync(stored(dir, voice, 'onnx'), 'new model');
    fs.writeFileSync(stored(dir, voice, 'onnx.json'), NEW);
    const info = [];
    const tts = new PiperTts(dir, voice, { ...silent, info: m => info.push(m) }, base);

    await tts.ensureVoice(voice);

    assert.equal(fs.readFileSync(stored(dir, voice, 'onnx'), 'utf8'), 'old model', 'the model is replaced too');
    assert.equal(fs.readFileSync(stored(dir, voice, 'onnx.json'), 'utf8'), OLD);
    assert.equal(requests.length, 2);
    assert.match(
        info[0],
        /de_DE-thorsten-medium has phonemes of several characters \(aɪ, aʊ\) — loading it from piper-voices v1\.0\.0/,
    );
});

test('a voice stored in the old format is used as it is, without a request', async t => {
    const voice = 'en_US-lessac-medium';
    const { base, requests } = await voiceServer(t, {});
    const dir = dataDir(t);
    fs.mkdirSync(path.join(dir, 'piper-voices'));
    fs.writeFileSync(stored(dir, voice, 'onnx'), 'model');
    fs.writeFileSync(stored(dir, voice, 'onnx.json'), OLD_16K);

    const result = await new PiperTts(dir, voice, silent, base).ensureVoice(voice);

    assert.equal(result.sampleRate, 16000);
    assert.equal(requests.length, 0);
});

test('a voice added after v1.0.0 comes from main, if it is in the old format', async t => {
    const voice = 'de_DE-newer-medium';
    const { base, requests } = await voiceServer(t, {
        [`${voicePath('main', voice)}.onnx.json`]: OLD,
        [`${voicePath('main', voice)}.onnx`]: 'model from main',
    });
    const dir = dataDir(t);

    await new PiperTts(dir, voice, silent, base).ensureVoice(voice);

    assert.equal(fs.readFileSync(stored(dir, voice, 'onnx'), 'utf8'), 'model from main');
    assert.deepEqual(requests, [
        `${voicePath('v1.0.0', voice)}.onnx.json`,
        `${voicePath('main', voice)}.onnx.json`,
        `${voicePath('main', voice)}.onnx`,
    ]);
});

test('a voice only in the new format is a clear error, and its model is never downloaded', async t => {
    const voice = 'de_DE-newer-medium';
    const { base, requests } = await voiceServer(t, {
        [`${voicePath('main', voice)}.onnx.json`]: NEW,
        [`${voicePath('main', voice)}.onnx`]: 'new model',
    });
    const dir = dataDir(t);
    const tts = new PiperTts(dir, voice, silent, base);

    await assert.rejects(
        tts.ensureVoice(voice),
        /de_DE-newer-medium has phonemes of several characters.*choose another voice/,
    );
    assert.ok(!requests.some(r => r.endsWith('.onnx')), requests.join('\n'));
    assert.ok(!fs.existsSync(stored(dir, voice, 'onnx.json')));

    const before = requests.length;
    await assert.rejects(tts.ensureVoice(voice), /choose another voice/);
    assert.equal(requests.length, before, 'not asked again');
});

test('a voice that does not exist at all says so', async t => {
    const { base } = await voiceServer(t, {});
    const tts = new PiperTts(dataDir(t), 'xx_XX-nobody-medium', silent, base);
    await assert.rejects(tts.ensureVoice('xx_XX-nobody-medium'), /does not exist in rhasspy\/piper-voices/);
});

test('a failed model download leaves no config behind, so the next try loads both again', async t => {
    const voice = 'de_DE-thorsten-medium';
    const { base } = await voiceServer(t, { [`${voicePath('v1.0.0', voice)}.onnx.json`]: OLD });
    const dir = dataDir(t);
    const tts = new PiperTts(dir, voice, silent, base);

    await assert.rejects(tts.ensureVoice(voice), /HTTP 404/);
    assert.ok(!fs.existsSync(stored(dir, voice, 'onnx.json')));
    assert.ok(!fs.existsSync(stored(dir, voice, 'onnx')));
});
