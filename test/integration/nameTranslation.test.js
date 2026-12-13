'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    parseTranslations,
    scriptFits,
    translationPrompt,
    translationTarget,
    withTranslation,
} = require('../../build/lib/nameTranslation');

const device = (smartName, name, nameId = 'alias.0.lamp') => ({ stateId: 'alias.0.lamp.ON', smartName, nameId, name });

test('a plain name of the object becomes a translated one', () => {
    const plan = translationTarget(device(undefined, 'Stehlampe'), 'de', 'ru');
    assert.deepEqual(plan, { where: 'name', objectId: 'alias.0.lamp', source: 'Stehlampe' });
    assert.deepEqual(withTranslation('Stehlampe', 'de', 'ru', 'Торшер'), { de: 'Stehlampe', ru: 'Торшер' });
});

test('a translated name keeps its other languages, and one that has the language is left alone', () => {
    const plan = translationTarget(device(undefined, { en: 'Floor lamp', de: 'Stehlampe' }), 'de', 'ru');
    assert.equal(plan.source, 'Stehlampe');
    assert.deepEqual(withTranslation({ en: 'Floor lamp', de: 'Stehlampe' }, 'de', 'ru', ' Торшер '), {
        en: 'Floor lamp',
        de: 'Stehlampe',
        ru: 'Торшер',
    });
    assert.equal(translationTarget(device(undefined, { de: 'Stehlampe', ru: 'Торшер' }), 'de', 'ru'), 'translated');
});

test('a smartName gets the translation where it has one', () => {
    const plan = translationTarget(device({ de: 'Leselampe', smartType: 'LIGHT' }, 'Stehlampe'), 'de', 'ru');
    assert.deepEqual(plan, { where: 'smartName', objectId: 'alias.0.lamp.ON', source: 'Leselampe' });
    assert.deepEqual(withTranslation({ de: 'Leselampe', smartType: 'LIGHT', byON: '80' }, 'de', 'ru', 'Лампа'), {
        de: 'Leselampe',
        smartType: 'LIGHT',
        byON: '80',
        ru: 'Лампа',
    });
    // hidden from iot or empty: the name of the object counts
    assert.equal(translationTarget(device('ignore', 'Stehlampe'), 'de', 'ru').where, 'name');
    assert.equal(translationTarget(device(false, 'Stehlampe'), 'de', 'ru').where, 'name');
    assert.equal(translationTarget(device({ smartType: 'LIGHT' }, 'Stehlampe'), 'de', 'ru').where, 'name');
});

test('a name in another script is not translated, a device without a name neither', () => {
    assert.equal(translationTarget(device(undefined, 'Торшер'), 'de', 'ru'), 'other-script');
    assert.equal(translationTarget(device(undefined, 'Stehlampe'), 'ru', 'de'), 'other-script');
    assert.equal(translationTarget(device(undefined, '', ''), 'de', 'ru'), 'no-name');
    assert.ok(scriptFits('Wohnzimmer 2', 'de'));
    assert.ok(scriptFits('Гостиная', 'uk'));
    assert.ok(!scriptFits('客厅', 'de'));
    assert.ok(scriptFits('客厅', 'zh-cn'));
});

test('the model answers with a list in the same order, text around it does not matter', () => {
    const prompt = translationPrompt(['Stehlampe', 'Licht Küche'], 'German', 'Russian');
    assert.match(prompt, /from German into Russian/);
    assert.match(prompt, /\["Stehlampe","Licht Küche"\]/);
    assert.deepEqual(parseTranslations('```json\n["Торшер", " Свет на кухне "]\n```', 2), ['Торшер', 'Свет на кухне']);
    assert.equal(parseTranslations('["Торшер"]', 2), null, 'one missing');
    assert.equal(parseTranslations('Торшер, Свет', 2), null);
    assert.equal(parseTranslations('[1, 2]', 2), null);
});
