'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isLateReply, readTranscribeRequest } = require('../../build/lib/messages.js');

test('isLateReply: a reply whose callback is gone is no request', () => {
    // pi-agent answering the process of the assistant that stopped for its update
    assert.equal(
        isLateReply({
            command: 'ask',
            from: 'system.adapter.pi-agent.0',
            message: { answer: 'Fertig.' },
            callback: { ack: true, id: 12, message: { text: 'x' }, time: 1 },
        }),
        true,
    );
    // a request that waits for an answer, one that does not, and nothing
    assert.equal(isLateReply({ command: 'ask', callback: { ack: false, id: 3, message: {}, time: 1 } }), false);
    assert.equal(isLateReply({ command: 'ask', callback: { id: 3, message: {}, time: 1 } }), false);
    assert.equal(isLateReply({ command: 'ask' }), false);
    assert.equal(isLateReply(null), false);
});

test('readTranscribeRequest: the recording, its format and the language as the engines know it', () => {
    assert.deepEqual(readTranscribeRequest({ audio: 'AAAA', format: '.WebM', language: 'de-DE' }), {
        audio: 'AAAA',
        format: 'webm',
        language: 'de',
    });
    assert.equal(readTranscribeRequest({ audio: 'AAAA', format: 'mp4', language: 'zh-CN' }).language, 'zh-cn');
    assert.equal(readTranscribeRequest({ audio: 'AAAA', language: 'ru' }).language, 'ru');
    // the voice language of the assistant
    assert.equal(readTranscribeRequest({ audio: 'AAAA', language: '<x>' }).language, '');
    assert.equal(readTranscribeRequest({ audio: 'AAAA', format: 'pcm', sampleRate: 16000 }).sampleRate, 16000);
    assert.deepEqual(readTranscribeRequest({ text: 'hi' }), { error: 'no audio' });
    assert.deepEqual(readTranscribeRequest(null), { error: 'no audio' });
    assert.deepEqual(readTranscribeRequest({ audio: 'A'.repeat(8_000_001) }), { error: 'the recording is too long' });
});
