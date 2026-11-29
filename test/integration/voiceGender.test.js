'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { knownVoiceGender } = require('../../build/lib/voice/voiceGender');
const { AwsTts } = require('../../build/lib/voice/aws');
const { AzureTts } = require('../../build/lib/voice/azure');
const { PiperTts } = require('../../build/lib/voice/piper');
const { OpenAiTts } = require('../../build/lib/voice/tts');
const { createTtsEngine } = require('../../build/lib/voice/engines');

const log = { debug() {}, info() {}, warn() {}, error() {} };

test('knownVoiceGender: fixed voice sets of OpenAI, Gemini, ElevenLabs and HeyGen', () => {
    assert.equal(knownVoiceGender('openai', 'nova'), 'female');
    assert.equal(knownVoiceGender('openai', 'onyx'), 'male');
    // not clearly one or the other
    assert.equal(knownVoiceGender('openai', 'alloy'), '');
    assert.equal(knownVoiceGender('openrouter', 'Kore', 'google/gemini-2.5-flash-tts'), 'female');
    assert.equal(knownVoiceGender('openrouter', 'Charon', 'google/gemini-3.1-flash-tts-preview'), 'male');
    assert.equal(knownVoiceGender('openrouter', 'george', 'elevenlabs/eleven-flash-v2.5'), 'male');
    assert.equal(knownVoiceGender('openrouter', 'sarah', 'elevenlabs/eleven-multilingual-v2'), 'female');
    assert.equal(knownVoiceGender('openrouter', 'river', 'elevenlabs/eleven-v3'), '');
    // the voices of vitanova
    assert.equal(knownVoiceGender('openrouter', 'tabitha', 'heygen/heygen-voice-1'), 'female');
    assert.equal(knownVoiceGender('openrouter', 'bram', 'heygen/heygen-voice-1-turbo'), 'male');
    // a name of another family does not count
    assert.equal(knownVoiceGender('openrouter', 'george', 'heygen/heygen-voice-1'), '');
    assert.equal(knownVoiceGender('openrouter', '', 'elevenlabs/eleven-v3'), '');
});

test('knownVoiceGender: the gender in the id of the voice', () => {
    assert.equal(knownVoiceGender('openrouter', 'af_heart', 'hexgrad/kokoro-82m'), 'female');
    assert.equal(knownVoiceGender('openrouter', 'bm_george', 'hexgrad/kokoro-82m'), 'male');
    assert.equal(
        knownVoiceGender('openrouter', 'multi_female_skye_v3_uranus_bigtts', 'bytedance-seed/seed-tts-3-0'),
        'female',
    );
    assert.equal(knownVoiceGender('openrouter', 'multi_male_valentino_v3_uranus_bigtts', 'bytedance-seed/x'), 'male');
    assert.equal(knownVoiceGender('openrouter', 'English_Trustworth_Man', 'minimax/speech-2.8-hd'), 'male');
    assert.equal(knownVoiceGender('openrouter', 'English_compelling_lady1', 'minimax/speech-2.8-hd'), 'female');
    assert.equal(knownVoiceGender('openrouter', 'English_expressive_narrator', 'minimax/speech-2.8-hd'), '');
    // «female» holds «male»: the whole word counts
    assert.equal(knownVoiceGender('piper', 'en_US-hfc_female-medium'), 'female');
    assert.equal(knownVoiceGender('piper', 'en_GB-northern_english_male-medium'), 'male');
});

test('knownVoiceGender: Piper speakers', () => {
    assert.equal(knownVoiceGender('piper', 'de_DE-thorsten-medium'), 'male');
    assert.equal(knownVoiceGender('piper', 'ru_RU-irina-medium'), 'female');
    assert.equal(knownVoiceGender('piper', 'ru_RU-dmitri-medium'), 'male');
    assert.equal(knownVoiceGender('piper', 'de_DE-eva_k-x_low'), 'female');
    // several speakers in one voice
    assert.equal(knownVoiceGender('piper', 'nl_NL-mls-medium'), '');
    assert.equal(knownVoiceGender('piper', 'uk_UA-ukrainian_tts-medium'), '');
});

test('PiperTts and OpenAiTts: the gender of the voice that speaks the language', async () => {
    const piper = new PiperTts(os.tmpdir(), 'de_DE-thorsten-medium', log);
    assert.equal(await piper.voiceGender('de'), 'male');
    // a Russian answer gets the default voice of Russian (irina)
    assert.equal(await piper.voiceGender('ru'), 'female');
    assert.equal(await new OpenAiTts('k', 'shimmer').voiceGender(), 'female');
});

test('AwsTts: the gender from the voice list of Polly, all pages, read once', async () => {
    const polly = new AwsTts({ accessKeyId: 'a', secretAccessKey: 'b', region: 'eu-central-1' }, 'Daniel', 'de');
    let asked = 0;
    polly.client.send = async cmd => {
        asked++;
        assert.equal(cmd.constructor.name, 'DescribeVoicesCommand');
        return cmd.input.NextToken
            ? { Voices: [{ Id: 'Tatyana', Gender: 'Female' }] }
            : { Voices: [{ Id: 'Daniel', Gender: 'Male' }], NextToken: 'next' };
    };
    assert.equal(await polly.voiceGender('de'), 'male');
    // Daniel speaks no Russian: Tatyana does
    assert.equal(await polly.voiceGender('ru'), 'female');
    assert.equal(asked, 2);
});

test('AwsTts: without the voice list the default voices are still known', async () => {
    const polly = new AwsTts({ accessKeyId: 'a', secretAccessKey: 'b', region: 'eu-central-1' }, '', 'de');
    polly.client.send = async () => {
        throw new Error('AccessDenied');
    };
    assert.equal(await polly.voiceGender('ru'), 'female'); // Tatyana
});

test('AzureTts: Azure picks its own voice for a language the set voice does not speak — not known', async () => {
    // no request: KatjaNeural reads no Russian, which voice Azure takes instead its API does not tell
    assert.equal(await new AzureTts('k', 'westeurope', 'de-DE-KatjaNeural').voiceGender('ru'), '');
    assert.equal(await new AzureTts('k', 'westeurope', '').voiceGender('de'), '');
});

test('createTtsEngine: the gender comes from the engine of the language, the reserve does not count', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voicegender-'));
    try {
        const tts = createTtsEngine('piper', {
            creds: { openaiKey: 'k', openrouterKey: '', azureKey: '', azureRegion: '', aws: {} },
            voices: { openai: 'nova', azure: '', aws: '', piper: 'de_DE-thorsten-medium', openrouter: '' },
            dataDir,
            log,
            voskModel: '',
            sttModel: '',
            ttsModel: '',
            openrouterSttModel: '',
            openrouterTtsModel: '',
            language: 'de',
            ttsFallback: 'openai',
            voicesByLanguage: { ru: { voice: 'ru_RU-dmitri-medium', model: '' } },
        });
        assert.equal(await tts.voiceGender('de'), 'male');
        // the row of the table: dmitri, not the default irina
        assert.equal(await tts.voiceGender('ru'), 'male');
        assert.equal(await tts.voiceGender('en'), 'female'); // lessac
        assert.equal(await tts.voiceGender('nl'), ''); // mls: several speakers
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
