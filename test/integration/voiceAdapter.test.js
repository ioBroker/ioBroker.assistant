'use strict';
// Speech output by ioBroker.voice (sendTo 'synthesize'): Supertonic 3 and its Piper voices.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { VoiceAdapterTts, listVoiceAdapterVoices, splitSpeech } = require('../../build/lib/voice/voiceAdapter.js');
const { createTtsEngine, createSttEngine, listVoices } = require('../../build/lib/voice/engines.js');
const { knownVoiceGender } = require('../../build/lib/voice/voiceGender.js');

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

/** 16-bit mono WAV like the one of ioBroker.voice */
function wav(pcm, rate = 44100) {
    const h = Buffer.alloc(44);
    h.write('RIFF', 0);
    h.writeUInt32LE(36 + pcm.length, 4);
    h.write('WAVEfmt ', 8);
    h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20);
    h.writeUInt16LE(1, 22);
    h.writeUInt32LE(rate, 24);
    h.writeUInt32LE(rate * 2, 28);
    h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34);
    h.write('data', 36);
    h.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([h, pcm]).toString('base64');
}

function fakeVoice(sent) {
    return async (instance, command, message) => {
        sent.push({ instance, command, message });
        if (command === 'piperVoices') {
            return [{ value: 'de_DE-thorsten-low', label: 'x' }, { value: 'supertonic:F1' }, {}];
        }
        return command === 'synthesize'
            ? { audio: wav(Buffer.from([1, 0, 2, 0])), sampleRate: 44100 }
            : { result: 'ok' };
    };
}

test('voice adapter: text, voice and language go out, the samples of the WAV come back', async () => {
    const sent = [];
    const tts = new VoiceAdapterTts('voice.0', '', fakeVoice(sent));
    const result = await tts.synthesize('Доброе утро', 'ru-RU');
    assert.deepEqual(result, { pcm: Buffer.from([1, 0, 2, 0]), sampleRate: 44100 });
    assert.deepEqual(sent, [
        {
            instance: 'voice.0',
            command: 'synthesize',
            message: { text: 'Доброе утро', voice: 'supertonic:F1', language: 'ru' },
        },
    ]);
    await tts.prepare();
    assert.deepEqual(sent[1].message, { voice: 'supertonic:F1' });
    assert.equal(sent[1].command, 'downloadPiperVoice');
    // an uploaded voice cannot be downloaded
    await new VoiceAdapterTts('voice.0', 'custom:me', fakeVoice(sent)).prepare();
    assert.equal(sent.length, 2);
    assert.throws(() => new VoiceAdapterTts('', '', fakeVoice(sent)), /needs an instance/);
});

test('voice adapter: a long text is spoken in parts, nothing gets lost', async () => {
    const text = Array.from({ length: 40 }, (_, i) => `Das ist der Satz mit der Nummer ${i}.`).join(' ');
    const parts = splitSpeech(text);
    assert.ok(parts.length > 1 && parts.every(p => p.length <= 500 && p.endsWith('.')));
    assert.equal(parts.join(' '), text);
    assert.equal(splitSpeech('x'.repeat(1200)).join(''), 'x'.repeat(1200));
    const sent = [];
    const { pcm } = await new VoiceAdapterTts('voice.0', 'supertonic:M1', fakeVoice(sent)).synthesize(text, 'de');
    assert.equal(sent.length, parts.length);
    assert.equal(pcm.length, 4 * parts.length);
});

test('voice adapter: errors name the instance, an old version is told apart', async () => {
    const answer = error => new VoiceAdapterTts('voice.0', '', async () => error);
    await assert.rejects(answer({ error: 'queue is full' }).synthesize('a', 'de'), /voice\.0: queue is full/);
    await assert.rejects(
        answer({ error: 'Unknown Piper voice; use piperVoices to list available voices' }).synthesize('a', 'de'),
        /update ioBroker\.voice/,
    );
    await assert.rejects(answer(undefined).synthesize('a', 'de'), /gave no answer/);
    await assert.rejects(answer({ audio: 'AAAA' }).synthesize('a', 'de'), /no 16-bit mono WAV/);
});

test('voice adapter: as provider with a voice per language, a cache per voice and the gender', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-tts-'));
    try {
        const sent = [];
        const ctx = {
            creds: { openaiKey: '', openrouterKey: '', azureKey: '', azureRegion: '', aws: {} },
            voices: { openai: 'alloy', azure: '', aws: '', piper: '', openrouter: '', voice: '' },
            dataDir,
            log: silentLog,
            language: 'de',
            parakeetInstance: 'voice.0',
            sendMessage: fakeVoice(sent),
            voicesByLanguage: { ru: { voice: 'supertonic:M2', model: '' } },
        };
        const tts = createTtsEngine('voice', ctx);
        const german = await tts.synthesize('Das Licht ist an.', 'de');
        assert.equal(german.spokenBy.voice, 'supertonic:F1');
        await tts.synthesize('Свет включён.', 'de');
        assert.deepEqual(
            sent.map(s => [s.message.voice, s.message.language]),
            [
                ['supertonic:F1', 'de'],
                ['supertonic:M2', 'ru'],
            ],
        );
        await tts.synthesize('Das Licht ist an.', 'de');
        assert.equal(sent.length, 2, 'the second time from the cache');
        assert.equal(await tts.voiceGender('de'), 'female');
        assert.equal(await tts.voiceGender('ru'), 'male');
        assert.deepEqual(await listVoices('voice', ctx, 'de'), ['de_DE-thorsten-low', 'supertonic:F1']);
        assert.deepEqual(await listVoices('voice', { ...ctx, parakeetInstance: '' }, 'de'), []);
        assert.throws(() => createTtsEngine('voice', { ...ctx, sendMessage: undefined }), /not available/);
        assert.throws(() => createSttEngine('voice', ctx), /'parakeet'/);
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('voice adapter: the voice list and the gender of its voices', async () => {
    assert.deepEqual(await listVoiceAdapterVoices('voice.0', fakeVoice([])), ['de_DE-thorsten-low', 'supertonic:F1']);
    assert.equal(knownVoiceGender('voice', 'supertonic:M5'), 'male');
    assert.equal(knownVoiceGender('voice', 'de_DE-kerstin-low'), 'female');
    assert.equal(knownVoiceGender('voice', 'custom:me'), '');
});
