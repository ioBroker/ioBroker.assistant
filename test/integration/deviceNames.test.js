'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    ioBrokerLanguage,
    nameLanguages,
    otherLanguageAliases,
    otherLanguageNames,
    requestNameLanguage,
} = require('../../build/lib/deviceNames');
const { Nlu } = require('../../build/lib/nlu');

const device = (key, name, room, type = 'light') => ({
    key,
    name,
    room,
    type,
    controls: { on: key },
    writable: { on: true },
    types: { on: 'boolean' },
    roles: { on: 'switch.light' },
});

const ru = {
    rooms: ['Гостиная', 'Кухня'],
    devices: [
        device('alias.0.lamp.ON', 'Торшер', 'Гостиная'),
        device('alias.0.kitchen.ON', 'Свет', 'Кухня'),
        device('alias.0.tv.ON', 'Телевизор', 'Гостиная', 'socket'),
    ],
};
const de = {
    rooms: ['Wohnzimmer', 'Küche'],
    devices: [
        device('alias.0.lamp.ON', 'Stehlampe', 'Wohnzimmer'),
        device('alias.0.kitchen.ON', 'Licht', 'Küche'),
        // not translated: the same name in both
        device('alias.0.tv.ON', 'Телевизор', 'Wohnzimmer', 'socket'),
    ],
};

test('the languages of the names: the voice language first, no duplicates, no unknown codes', () => {
    assert.deepEqual(nameLanguages('ru', ['de', 'ru', '', 'de']), ['ru', 'de']);
    assert.deepEqual(nameLanguages('de-DE', ['de', 'xx']), ['de']);
    assert.deepEqual(nameLanguages('', []), ['en']);
    assert.equal(ioBrokerLanguage('zh-CN'), 'zh-cn');
    assert.equal(ioBrokerLanguage('zh'), 'zh-cn');
    assert.equal(ioBrokerLanguage('ru_RU'), 'ru');
    assert.equal(ioBrokerLanguage('klingon'), '');
});

test('a request names its devices in its own language, else in the one of its wake word', () => {
    const languages = ['ru', 'de'];
    assert.equal(requestNameLanguage(languages, 'de', 'ru'), 'de');
    assert.equal(requestNameLanguage(languages, 'en', 'de'), 'de', 'English is no name language here');
    assert.equal(requestNameLanguage(languages, '', ''), 'ru');
});

test('the names of the other languages become synonyms of the own ones', () => {
    const aliases = otherLanguageAliases(ru, [de]);
    assert.deepEqual(
        aliases.map(a => `${a.from}→${a.to}`),
        ['wohnzimmer→Гостиная', 'stehlampe→Торшер', 'küche→Кухня', 'licht→Свет'],
    );
    // the other way round, and an own name is never rewritten
    const back = otherLanguageAliases(de, [ru]);
    assert.ok(back.some(a => a.from === 'торшер' && a.to === 'Stehlampe'));
    assert.ok(!back.some(a => a.from === 'телевизор'), 'the same name in both is no synonym');
});

test('a German command finds a device whose voice-language name is Russian', () => {
    const nlu = new Nlu(ru.rooms, ru.devices, otherLanguageAliases(ru, [de]));
    const [intent] = nlu.parseAll('Schalte die Stehlampe im Wohnzimmer ein');
    assert.equal(intent?.action, 'on');
    assert.equal(intent?.device?.name, 'Торшер');
    const [russian] = nlu.parseAll('Включи торшер');
    assert.equal(russian?.device?.name, 'Торшер', 'the own names still work');
});

test('the cloud model sees the names of the other languages next to the own one', () => {
    const names = otherLanguageNames(ru, [de]);
    assert.deepEqual(names.get('alias.0.lamp.ON'), ['Stehlampe']);
    assert.equal(names.has('alias.0.tv.ON'), false);
});
