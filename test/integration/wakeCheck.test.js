'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { wakePhraseHeard, afterWakePhrase, wordSound } = require('../../build/lib/voice/wakeCheck');

test('a wake word sounds the same in Latin and Cyrillic letters', () => {
    assert.equal(wordSound('Hey'), wordSound('Хей'));
    assert.equal(wordSound('Hei'), wordSound('Hey'));
    assert.equal(wordSound('Alissa'), wordSound('Алиса'));
    assert.equal(wordSound('Ålisa'), 'alisa');
    assert.equal(wordSound('261103'), '');
});

test('the wake word is found however the recognition spelled it', () => {
    assert.ok(wakePhraseHeard('Hashou. Hei Luna. Hei Luna. Hey Luna.', 'hey_luna'));
    assert.ok(wakePhraseHeard('Хей Луна, который час?', 'Hey Luna'));
    assert.ok(wakePhraseHeard('Алиса, включи свет', 'Alisa'));
    assert.ok(wakePhraseHeard('Alissa mach das Licht an', 'Alisa'));
    assert.ok(wakePhraseHeard('Окей, Набу. Сколько времени?', 'Okay Nabu'));
    assert.ok(wakePhraseHeard('Ok Nabu', 'okay_nabu'));
    assert.ok(wakePhraseHeard('hey bro wie alt werden Katzen', 'Hey Bro'));
    assert.ok(wakePhraseHeard('Хей бро', 'Hey Bro'));
    // the date of a trained model is not spoken; the recognition splits the word
    assert.ok(wakePhraseHeard('IO Broker, Licht an', '261103_iobroker'));
    assert.ok(wakePhraseHeard('Ай-о-брокер', 'ioBroker'));
});

test('the TV is not a wake word', () => {
    // field report 2026-12-13: the tablet woke on "hey_luna" during a documentary
    assert.ok(
        !wakePhraseHeard(
            'Mitten in der Ecke ist, die wohl wie kaum eine andere das Bild verkörpert, das viele von Griechenland im Kopf haben.',
            'hey_luna',
        ),
    );
    assert.ok(
        !wakePhraseHeard(
            'Und dann eine. Doch, bevor wir uns auf die Suchenmarkt einkapf machen können. Lass uns kochen.',
            'hey_luna',
        ),
    );
    assert.ok(!wakePhraseHeard('', 'Alisa'));
    assert.ok(!wakePhraseHeard('Я сейчас приду', 'Alisa'));
    assert.ok(!wakePhraseHeard('okay', 'Okay Nabu'));
});

test('a phrase without letters cannot be checked and passes', () => {
    assert.ok(wakePhraseHeard('whatever', '1234'));
});

test('what follows the wake word is the request', () => {
    assert.equal(afterWakePhrase('Алиса, включи свет', 'Alisa'), 'включи свет');
    assert.equal(afterWakePhrase('…und dann. Hey Bro: wie alt werden Katzen?', 'Hey Bro'), 'wie alt werden Katzen?');
    assert.equal(afterWakePhrase('Окей, Набу.', 'Okay Nabu'), '');
    assert.equal(afterWakePhrase('Licht an', 'Alisa'), null);
});
