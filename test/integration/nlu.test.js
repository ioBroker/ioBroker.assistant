'use strict';
// Integration test: rule-based NLU (device command parsing) — the offline fast-path.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
    Nlu,
    normalize,
    splitCommands,
    spelledNumbersToDigits,
    mentionsScript,
    longTextWords,
    MAX_COMMAND_WORDS,
    dialogCommand,
    cyrillicToLatin,
    openClosedText,
} = require('../../build/lib/nlu.js');

const light = {
    name: 'Licht',
    room: 'Wohnzimmer',
    type: 'light',
    controls: { power: 'x.p' },
    writable: { power: true },
    types: { power: 'boolean' },
};
const blind = {
    name: 'Rollo',
    room: 'Schlafzimmer',
    type: 'blind',
    controls: { level: 'x.l' },
    writable: { level: true },
    types: { level: 'number' },
};
const temp = {
    name: 'Temperatur',
    room: 'Wohnzimmer',
    type: 'temperature',
    controls: { actual: 'x.t' },
    writable: { actual: false },
    types: { actual: 'number' },
};
const nlu = new Nlu(['Wohnzimmer', 'Schlafzimmer'], [light, blind, temp]);

test('turn on / off', () => {
    const on = nlu.parse('Licht im Wohnzimmer an');
    assert.equal(on.action, 'on');
    assert.equal(on.value, true);
    assert.equal(on.stateId, 'x.p');
    assert.equal(nlu.parse('Licht aus').action, 'off');
});

test('set level (%)', () => {
    const r = nlu.parse('Rollo auf 50 Prozent');
    assert.equal(r.action, 'level');
    assert.equal(r.value, 50);
    assert.equal(r.stateId, 'x.l');
});

test('status query (?)', () => {
    const r = nlu.parse('Temperatur im Wohnzimmer?');
    assert.equal(r.action, 'query');
    assert.equal(r.device.name, 'Temperatur');
});

test('no device → null (falls through to the LLM)', () => {
    assert.equal(nlu.parse('erzähl mir einen Witz'), null);
    assert.equal(nlu.parse('Kaffeemaschine anschalten'), null);
});

// ── Time / date queries (device-independent, answered from the host clock) ───
test('time query (de/en/ru)', () => {
    assert.equal(nlu.parse('wie spät ist es').action, 'timeQuery');
    assert.equal(nlu.parse('wie viel Uhr ist es?').action, 'timeQuery');
    assert.equal(nlu.parse('what time is it').action, 'timeQuery');
    assert.equal(nlu.parse("what's the time?").action, 'timeQuery');
    assert.equal(nlu.parse('который час').action, 'timeQuery');
    assert.equal(nlu.parse('сколько сейчас времени').action, 'timeQuery');
});

test('date query (de/en/ru)', () => {
    assert.equal(nlu.parse('welcher Tag ist heute?').action, 'dateQuery');
    assert.equal(nlu.parse('welches Datum haben wir').action, 'dateQuery');
    assert.equal(nlu.parse('what day is it').action, 'dateQuery');
    assert.equal(nlu.parse("what's the date today").action, 'dateQuery');
    assert.equal(nlu.parse('какое сегодня число').action, 'dateQuery');
    assert.equal(nlu.parse('какой сегодня день').action, 'dateQuery');
});

test('time/date query does not steal timer/alarm or device phrases', () => {
    // A clock phrase carrying a timer/alarm keyword stays a schedule intent.
    assert.equal(nlu.parse('weck mich um 7 Uhr').action, 'alarmSet');
    assert.equal(nlu.parse('Timer auf 5 Minuten').action, 'timerSet');
    // "сейчас"/"today"/"monday" must not false-match "час"/"day".
    assert.equal(nlu.parse('Licht im Wohnzimmer an').action, 'on');
    // A device status question is still a device query, not a time query.
    assert.equal(nlu.parse('Temperatur im Wohnzimmer?').action, 'query');
});

// ── Synonym dictionary (alias rewriting before matching) ─────────────────────
test('alias dictionary rewrites synonyms to canonical terms', () => {
    const withAlias = new Nlu(
        ['Wohnzimmer', 'Schlafzimmer'],
        [light, blind, temp],
        [
            { from: 'Beleuchtung', to: 'Licht' },
            { from: 'Jalousie', to: 'Rollo' },
        ],
    );
    // "Beleuchtung" → "Licht" → resolves to the light device
    const on = withAlias.parse('Beleuchtung im Wohnzimmer an');
    assert.equal(on.action, 'on');
    assert.equal(on.stateId, 'x.p');
    // multi-token command still works and a second alias maps the blind
    const lvl = withAlias.parse('Jalousie auf 40 Prozent');
    assert.equal(lvl.action, 'level');
    assert.equal(lvl.stateId, 'x.l');
    assert.equal(lvl.value, 40);
    // without the dictionary, the synonym does not resolve → falls through to the LLM
    assert.equal(nlu.parse('Beleuchtung im Wohnzimmer an'), null);
});

test('alias matches whole words only, not substrings', () => {
    // "auf" → "zu" must not corrupt words that merely contain the alias as a substring ("Aufnahme").
    const n = new Nlu(['Wohnzimmer'], [light], [{ from: 'xyz', to: 'licht' }]);
    // "xyz" as a standalone word is rewritten …
    assert.equal(n.parse('xyz im Wohnzimmer an').action, 'on');
    // … but embedded in another token it is left alone (no device match → null)
    assert.equal(n.parse('xyzabc im Wohnzimmer an'), null);
});

test('normalize lowercases, expands German umlauts and Russian ё', () => {
    assert.equal(normalize('Schöne Grüße'), 'schoene gruesse');
    assert.equal(normalize('WOHNZIMMER'), 'wohnzimmer');
    assert.equal(normalize('Ёлка'), 'елка');
});

// ── Russian (Cyrillic + inflection via stemming) ────────────────────────────
test('Russian: turn on/off with inflected device name', () => {
    const ru = new Nlu(
        ['Кухня', 'Кокпит'],
        [
            {
                name: 'Подсветка кокпита',
                room: 'Кокпит',
                type: 'light',
                controls: { power: 'a.set' },
                writable: { power: true },
                types: { power: 'boolean' },
            },
            {
                name: 'Холодильник',
                room: 'Кухня',
                type: 'temperature',
                controls: { actual: 'k.act' },
                writable: { actual: false },
                types: { actual: 'number' },
            },
        ],
    );
    // "подсветку кокпита" (accusative) must match "Подсветка кокпита" (nominative)
    const off = ru.parse('выключи подсветку кокпита');
    assert.equal(off.action, 'off');
    assert.equal(off.stateId, 'a.set');
    // "в холодильнике" (prepositional) must match "Холодильник"
    const q = ru.parse('какая температура в холодильнике');
    assert.equal(q.action, 'query');
    assert.equal(q.device.name, 'Холодильник');
});

// ── Regression: never control a metering state for on/off ────────────────────
test('on/off prefers the boolean switch, never a CONSUMPTION/metering state', () => {
    const metered = new Nlu(
        ['Kueche'],
        [
            {
                name: 'Licht',
                room: 'Kueche',
                type: 'dimmer',
                controls: { power: 'k.Licht.SET', level: 'k.Licht.ON_SET', consumption: 'k.Licht.CONSUMPTION' },
                writable: { power: true, level: true, consumption: true },
                types: { power: 'boolean', level: 'number', consumption: 'number' },
            },
        ],
    );
    const on = metered.parse('licht in kueche an');
    assert.equal(on.action, 'on');
    assert.equal(on.stateId, 'k.Licht.SET'); // the boolean switch, not CONSUMPTION
    const lvl = metered.parse('licht in kueche auf 30 prozent');
    assert.equal(lvl.stateId, 'k.Licht.ON_SET'); // numeric control for level
});

test('metering-only device: fallback still skips CONSUMPTION', () => {
    const trap = new Nlu(
        ['Kueche'],
        [
            {
                name: 'Lampe',
                room: 'Kueche',
                type: 'socket',
                controls: { consumption: 'z.CONSUMPTION', main: 'z.SET' },
                writable: { consumption: true, main: true },
                types: { consumption: 'number', main: 'boolean' },
            },
        ],
    );
    assert.equal(trap.parse('lampe in kueche an').stateId, 'z.SET');
});

// ── Dimmer with a separate on/off switch (role-based) ───────────────────────
test('on/off picks the boolean switch even under a non-standard control key (ON_SET)', () => {
    // SET is the level (0–100), ON_SET is the boolean switch — the reported real-world case.
    const dimmer = {
        name: 'Küchenlicht',
        room: 'Küche',
        type: 'dimmer',
        controls: { level: 'k.SET', on: 'k.ON_SET' },
        writable: { level: true, on: true },
        types: { level: 'number', on: 'boolean' },
        roles: { level: 'level.dimmer', on: 'switch.light' },
    };
    const nlu = new Nlu(['Küche'], [dimmer]);
    const on = nlu.parse('Küchenlicht anschalten');
    assert.equal(on.action, 'on');
    assert.equal(on.stateId, 'k.ON_SET'); // the boolean, NOT the 0–100 level
    assert.equal(on.value, true);
    assert.equal(nlu.parse('Küchenlicht ausschalten').stateId, 'k.ON_SET');
    assert.equal(nlu.parse('Küchenlicht ausschalten').value, false);
});

test('level command also flips the on/off switch (30% → level 30 + switch on)', () => {
    const dimmer = {
        name: 'Küchenlicht',
        room: 'Küche',
        type: 'dimmer',
        controls: { level: 'k.SET', on: 'k.ON_SET' },
        writable: { level: true, on: true },
        types: { level: 'number', on: 'boolean' },
        roles: { level: 'level.dimmer', on: 'switch.light' },
    };
    const nlu = new Nlu(['Küche'], [dimmer]);
    const r = nlu.parse('Küchenlicht auf 30 Prozent');
    assert.equal(r.action, 'level');
    assert.equal(r.stateId, 'k.SET');
    assert.equal(r.value, 30);
    assert.deepEqual(r.also, { stateId: 'k.ON_SET', value: true }); // switch on
    const zero = nlu.parse('Küchenlicht auf 0 Prozent');
    assert.deepEqual(zero.also, { stateId: 'k.ON_SET', value: false }); // 0% → switch off
});

test('level on a dimmer WITHOUT a switch → no secondary write', () => {
    const dimmer = {
        name: 'Lager Licht',
        room: 'Lager',
        type: 'dimmer',
        controls: { level: 'l.SET' },
        writable: { level: true },
        types: { level: 'number' },
        roles: { level: 'level.dimmer' },
    };
    const r = new Nlu(['Lager'], [dimmer]).parse('Lager Licht auf 40 Prozent');
    assert.equal(r.value, 40);
    assert.equal(r.also, undefined);
});

test('on/off on a dimmer without a boolean switch → full/zero level, not true/false', () => {
    const dimmer = {
        name: 'Lampe',
        room: 'Salon',
        type: 'dimmer',
        controls: { level: 's.SET' },
        writable: { level: true },
        types: { level: 'number' },
        roles: { level: 'level.dimmer' },
    };
    const nlu = new Nlu(['Salon'], [dimmer]);
    const on = nlu.parse('Lampe in Salon an');
    assert.equal(on.stateId, 's.SET');
    assert.equal(on.value, 100); // NOT boolean true (→ would be ~1% on a 0–100 state)
    assert.equal(nlu.parse('Lampe in Salon aus').value, 0);
});

// ── Color ───────────────────────────────────────────────────────────────────
test('set color on a color-capable device', () => {
    const rgb = new Nlu(
        ['Salon'],
        [
            {
                name: 'Lampe',
                room: 'Salon',
                type: 'rgb',
                controls: { rgb: 'r.RGB', power: 'r.ON' },
                writable: { rgb: true, power: true },
                types: { rgb: 'string', power: 'boolean' },
            },
        ],
    );
    const r = rgb.parse('lampe in salon blau');
    assert.equal(r.action, 'color');
    assert.equal(r.value, '#0000FF');
    assert.equal(r.stateId, 'r.RGB');
});

// ── Aggregate query: "which windows are open?" (de/en/ru) ───────────────────
test('aggregate: which windows are open (de/en/ru)', () => {
    const win = (name, room) => ({
        name,
        room,
        type: 'window',
        controls: { actual: `w.${name}` },
        writable: { actual: false },
        types: { actual: 'boolean' },
    });
    const nluW = new Nlu(
        ['Küche', 'Bad'],
        [
            win('Fenster', 'Küche'),
            win('Fenster', 'Bad'),
            {
                name: 'Licht',
                room: 'Küche',
                type: 'light',
                controls: { power: 'p' },
                writable: { power: true },
                types: { power: 'boolean' },
            },
        ],
    );
    for (const q of ['welche Fenster sind offen', 'which windows are open?', 'какие окна открыты']) {
        const r = nluW.parse(q);
        assert.equal(r && r.action, 'listByState', q);
        assert.equal(r.category, 'window');
        assert.equal(r.devices.length, 2); // both windows, not the light
    }
});

test('aggregate: windows restricted to a room', () => {
    const win = (name, room) => ({
        name,
        room,
        type: 'window',
        controls: { actual: `w.${name}.${room}` },
        writable: { actual: false },
        types: { actual: 'boolean' },
    });
    const nluW = new Nlu(['Küche', 'Bad'], [win('Fenster', 'Küche'), win('Fenster', 'Bad')]);
    const r = nluW.parse('ist ein Fenster im Bad offen');
    assert.equal(r.action, 'listByState');
    assert.equal(r.devices.length, 1);
    assert.equal(r.devices[0].room, 'Bad');
});

test('no window devices → aggregate falls through to LLM', () => {
    const nluNo = new Nlu(
        ['Küche'],
        [
            {
                name: 'Licht',
                room: 'Küche',
                type: 'light',
                controls: { power: 'p' },
                writable: { power: true },
                types: { power: 'boolean' },
            },
        ],
    );
    assert.equal(nluNo.parse('welche Fenster sind offen'), null);
});

// ── Status query control selection (on/off vs value; never a metering state) ─
test('on/off query reads the switch, not a CONSUMPTION metering state', () => {
    const light = {
        name: 'Licht',
        room: 'Kueche',
        type: 'dimmer',
        controls: { power: 'k.SET', level: 'k.ON_SET', actual: 'k.ACTUAL', consumption: 'k.CONSUMPTION' },
        writable: { power: true, level: true, actual: false, consumption: true },
        types: { power: 'boolean', level: 'number', actual: 'boolean', consumption: 'number' },
    };
    const nlu = new Nlu(['Kueche'], [light]);
    const de = nlu.parse('ist das Licht in Kueche an?');
    assert.equal(de.action, 'query');
    assert.equal(de.stateId, 'k.SET'); // boolean switch, not k.CONSUMPTION
    const ru = new Nlu(['Kueche'], [{ ...light, name: 'Свет' }]).parse('включен ли свет в kueche?');
    assert.equal(ru.action, 'query');
    assert.equal(ru.stateId, 'k.SET');
});

test('value query reads the actual value, not a metering state', () => {
    const fridge = {
        name: 'Kuehlschrank',
        room: 'Kueche',
        type: 'temperature',
        controls: { actual: 't.ACTUAL', consumption: 't.CONSUMPTION' },
        writable: { actual: false, consumption: true },
        types: { actual: 'number', consumption: 'number' },
    };
    const r = new Nlu(['Kueche'], [fridge]).parse('welche Temperatur hat der Kuehlschrank?');
    assert.equal(r.stateId, 't.ACTUAL');
});

test('a question containing "an" queries, never turns on', () => {
    const light = {
        name: 'Licht',
        room: 'Kueche',
        type: 'light',
        controls: { power: 'p' },
        writable: { power: true },
        types: { power: 'boolean' },
    };
    const nlu = new Nlu(['Kueche'], [light]);
    assert.equal(nlu.parse('ist das Licht in Kueche an?').action, 'query');
    assert.equal(nlu.parse('Licht in Kueche an').action, 'on'); // command still works
});

// ── Combined commands: several commands in one utterance, or one verb for several devices ───

const lamp = {
    name: 'Lampe',
    room: 'Wohnzimmer',
    type: 'light',
    controls: { power: 'x.l2' },
    writable: { power: true },
    types: { power: 'boolean' },
};
const music = {
    name: 'Musik',
    room: 'Wohnzimmer',
    type: 'media',
    controls: { power: 'x.m' },
    writable: { power: true },
    types: { power: 'boolean' },
};
const combo = new Nlu(['Wohnzimmer', 'Schlafzimmer'], [light, lamp, blind, temp, music]);
/** Compact view of a parse result: "action stateId[=value]" per intent. */
const shape = list => list.map(i => `${i.action} ${i.stateId}${i.value === undefined ? '' : '=' + i.value}`);

test('combined: two different commands joined by "und"', () => {
    assert.deepEqual(shape(combo.parseAll('Schalte das Licht an und setze das Rollo auf 50 Prozent')), [
        'on x.p=true',
        'level x.l=50',
    ]);
});

test('combined: one verb, several devices ("Schalte A und B an")', () => {
    assert.deepEqual(shape(combo.parseAll('Schalte das Licht und die Lampe an')), ['on x.p=true', 'on x.l2=true']);
    // …and with the verb up front, the trailing segment naming only a device inherits it.
    assert.deepEqual(shape(combo.parseAll('Schalte Licht an und Lampe')), ['on x.p=true', 'on x.l2=true']);
});

test('combined: opposite actions stay independent', () => {
    assert.deepEqual(shape(combo.parseAll('Schalte das Licht aus und die Lampe an')), [
        'off x.p=false',
        'on x.l2=true',
    ]);
});

test('combined: comma-separated list of three commands', () => {
    assert.deepEqual(shape(combo.parseAll('Licht an, Lampe an und Rollo auf 50 Prozent')), [
        'on x.p=true',
        'on x.l2=true',
        'level x.l=50',
    ]);
});

test('combined: a segment with its own unknown verb never inherits the action', () => {
    // "die Musik lauter" is not a rule the NLU knows — it must not become "turn the music on".
    const r = combo.parseAll('Mach das Licht an und die Musik lauter');
    assert.deepEqual(shape(r), ['on x.p=true']);
    assert.ok(!r.some(i => i.stateId === 'x.m'));
});

test('combined: query distributes over both devices', () => {
    const r = combo.parseAll('Ist das Licht an und die Lampe?');
    assert.deepEqual(
        r.map(i => i.action),
        ['query', 'query'],
    );
    assert.deepEqual(
        r.map(i => i.stateId),
        ['x.p', 'x.l2'],
    );
});

test('combined: timer plus a device command', () => {
    const r = combo.parseAll('Stelle einen Timer auf 5 Minuten und schalte das Licht aus');
    assert.equal(r.length, 2);
    assert.equal(r[0].action, 'timerSet');
    assert.equal(r[0].durationSec, 300);
    assert.equal(r[1].action, 'off');
    assert.equal(r[1].stateId, 'x.p');
});

test('combined: "und" inside one command is not a separator', () => {
    // A duration ("1 Stunde und 30 Minuten") and a decimal comma must survive the split unharmed.
    const timer = combo.parseAll('Timer auf 1 Stunde und 30 Minuten');
    assert.equal(timer.length, 1);
    assert.equal(timer[0].durationSec, 5400);
    assert.equal(combo.parseAll('Rollo auf 50,5 Prozent').length, 1);
    // A single command still parses exactly as before.
    assert.deepEqual(shape(combo.parseAll('Licht an')), ['on x.p=true']);
    assert.deepEqual(combo.parseAll('erzähl mir einen Witz'), []);
});

test('combined: English and Russian', () => {
    const en = new Nlu(
        ['Living room'],
        [
            {
                name: 'Light',
                room: 'Living room',
                type: 'light',
                controls: { power: 'e.p' },
                writable: { power: true },
                types: { power: 'boolean' },
            },
            {
                name: 'Blind',
                room: 'Living room',
                type: 'blind',
                controls: { level: 'e.l' },
                writable: { level: true },
                types: { level: 'number' },
            },
        ],
    );
    assert.deepEqual(shape(en.parseAll('Turn on the light and set the blind to 30 percent')), [
        'on e.p=true',
        'level e.l=30',
    ]);

    const ru = new Nlu(
        ['Гостиная'],
        [
            {
                name: 'Свет',
                room: 'Гостиная',
                type: 'light',
                controls: { power: 'r.p' },
                writable: { power: true },
                types: { power: 'boolean' },
            },
            {
                name: 'Лампа',
                room: 'Гостиная',
                type: 'light',
                controls: { power: 'r.l' },
                writable: { power: true },
                types: { power: 'boolean' },
            },
        ],
    );
    assert.deepEqual(shape(ru.parseAll('Включи свет и лампу')), ['on r.p=true', 'on r.l=true']);
    assert.deepEqual(shape(ru.parseAll('Включи свет и выключи лампу')), ['on r.p=true', 'off r.l=false']);
});

test('splitCommands: conjunctions and punctuation, but not decimals', () => {
    assert.deepEqual(splitCommands('Licht an und Rollo zu'), ['Licht an', 'Rollo zu']);
    assert.deepEqual(splitCommands('A an, B aus; C an'), ['A an', 'B aus', 'C an']);
    assert.deepEqual(splitCommands('turn A on and then B off'), ['turn A on', 'B off']);
    assert.deepEqual(splitCommands('Licht an und dann Rollo zu'), ['Licht an', 'Rollo zu']);
    assert.deepEqual(splitCommands('включи A и B'), ['включи A', 'B']);
    assert.deepEqual(splitCommands('Rollo auf 50,5 Prozent'), ['Rollo auf 50,5 Prozent']);
    assert.deepEqual(splitCommands('Licht an'), ['Licht an']);
});

// ── category queries ("how is the air in here", "how warm is it everywhere") ──

const airWz = {
    name: 'Luftqualität',
    room: 'Wohnzimmer',
    type: 'airQuality',
    controls: { actual: 'x.iaq' },
    writable: { actual: false },
    types: { actual: 'number' },
};
const tempSz = {
    name: 'Temperatur Schlafzimmer',
    room: 'Schlafzimmer',
    type: 'temperature',
    controls: { actual: 'x.t2' },
    writable: { actual: false },
    types: { actual: 'number' },
};
const catNlu = new Nlu(['Wohnzimmer', 'Schlafzimmer'], [light, blind, temp, airWz, tempSz]);

test('a question about a kind of measurement needs no device name', () => {
    const air = catNlu.parse('Wie ist die Luft im Wohnzimmer?');
    assert.equal(air.action, 'categoryQuery');
    assert.equal(air.category, 'airQuality');
    assert.equal(air.room, 'Wohnzimmer');
    assert.deepEqual(
        air.devices.map(d => d.name),
        ['Luftqualität'],
    );
});

test('a room filters the sensors, "everywhere" removes the filter again', () => {
    const inRoom = catNlu.parse('Wie warm ist es im Schlafzimmer?');
    assert.equal(inRoom.action, 'categoryQuery');
    assert.deepEqual(
        inRoom.devices.map(d => d.room),
        ['Schlafzimmer'],
    );

    const all = catNlu.parse('Wie warm ist es überall?');
    assert.equal(all.action, 'categoryQuery');
    assert.equal(all.room, undefined);
    assert.equal(all.devices.length, 2, 'both temperature sensors');
});

test('a named device still wins over the category', () => {
    // "Temperatur" is both a category word and the name of a device in the living room.
    const named = catNlu.parse('Wie ist die Temperatur im Wohnzimmer?');
    assert.equal(named.action, 'query');
    assert.equal(named.stateId, 'x.t');
});

test('a statement is not a category query, and an unknown category falls through', () => {
    assert.equal(catNlu.parse('Luft'), null, 'no question → nothing to report');
    assert.equal(catNlu.parse('Wie ist der Luftdruck?'), null, 'no pressure sensor in this house');
    assert.equal(catNlu.parse('Wie hell ist es?'), null, 'no illuminance sensor either');
});

test('the more specific category wins when two words appear', () => {
    // Named neutrally on purpose: a sensor literally called "Feuchte" would be found by the device path
    // (and answering from it is correct), which is a different code path than the one under test here.
    const humid = {
        name: 'Hygrometer',
        room: 'Bad',
        type: 'humidity',
        controls: { actual: 'x.h' },
        writable: { actual: false },
        types: { actual: 'number' },
    };
    const n = new Nlu(['Bad'], [humid, tempSz]);
    const q = n.parse('Wie warm und wie feucht ist es?');
    assert.equal(q.category, 'humidity', 'humidity is listed before temperature on purpose');
});

test('category queries work in English and Russian too', () => {
    const en = catNlu.parse('How warm is it everywhere?');
    assert.equal(en.action, 'categoryQuery');
    assert.equal(en.category, 'temperature');
    const ru = catNlu.parse('Какая температура в спальне?');
    assert.equal(ru?.action, 'categoryQuery');
    assert.equal(ru?.category, 'temperature');
    assert.equal(ru?.room, 'Schlafzimmer', 'a German room found by a Russian room word');
});

// Field case 2026-11-27 (satellite Mini): both questions got the temperature of every room.
const fieldRooms = ['Küche', 'Schlafzimmer', 'Badezimmer', 'Wohnzimmer', 'Korridor', 'Office'];
const fieldNlu = new Nlu(
    fieldRooms,
    fieldRooms.map((room, i) => ({ ...temp, name: `Sensor ${i}`, room, controls: { actual: `t.${i}` } })),
);

test('category query: a general question about the category goes to the LLM', () => {
    const none = text => assert.deepEqual(fieldNlu.parseAll(text), [], text);
    none('Какие бывают перепады температуры в пустынях?');
    none('Wie warm ist es in Berlin?');
    none('Какая температура в гараже?'); // no such room here: never all rooms instead
    none('How cold does it get on Mars?');
});

test('category query: a Russian room word finds the room named in German or English', () => {
    const room = text => {
        const i = fieldNlu.parse(text);
        return i?.action === 'categoryQuery' ? `${i.room ?? '*'}:${i.devices.length}` : null;
    };
    assert.equal(room('Какая температура на кухне?'), 'Küche:1');
    assert.equal(room('какая температура в ванной'), 'Badezimmer:1');
    assert.equal(room('Сколько градусов в офисе?'), 'Office:1');
    assert.equal(room('Какая температура в коридоре?'), 'Korridor:1');
    assert.equal(room('Wie warm ist es im Schlafzimmer?'), 'Schlafzimmer:1');
    // "tell me" and "has" are no more than the question itself
    assert.equal(room('Скажи, какая температура в спальне'), 'Schlafzimmer:1');
    assert.equal(room('Welche Temperatur hat das Wohnzimmer?'), 'Wohnzimmer:1');
    assert.equal(room('Sag mir, wie warm es bei uns ist'), '*:6');
    // a pure question without a room is still about the whole house
    assert.equal(room('Какая температура?'), '*:6');
    assert.equal(room('Wie warm ist es?'), '*:6');
    // a room word of another language counts in its own forms, not as the start of another word, and the German
    // "Bad" not in an English sentence
    assert.equal(room('Wie warm ist es im Bad?'), 'Badezimmer:1');
    assert.equal(room('how bad is the temperature'), null);
    assert.equal(room('Какая температура в зале?'), 'Wohnzimmer:1');
    assert.equal(room('Какая температура в заливе?'), null); // a bay, no "зал"
    // two rooms of the same kind: the word decides nothing, so the rules step back
    const twoBaths = new Nlu(['Bad oben', 'Bad unten'], [{ ...temp, room: 'Bad oben' }]);
    assert.equal(twoBaths.parse('Какая температура в ванной?'), null);
});

test('windows: a place that is no room here is not answered for all rooms', () => {
    const win = { ...light, name: 'Kontakt', type: 'window', controls: { actual: 'w.1' } };
    const n = new Nlu(['Küche'], [win, { ...win, room: 'Küche', controls: { actual: 'w.2' } }]);
    assert.equal(n.parse('какие окна открыты на кухне')?.room, 'Küche');
    assert.equal(n.parse('welche Fenster sind offen')?.devices.length, 2);
    assert.equal(n.parse('welche Fenster sind in Berlin offen'), null);
    // the usual ways to ask stay with the rules
    for (const text of [
        'Gibt es offene Fenster?',
        'Is there a window open?',
        'Are there any windows open?',
        'Открыто ли где-нибудь окно?',
        'У нас дома есть открытые окна?',
        'Sind überall Fenster offen?',
    ]) {
        assert.equal(n.parse(text)?.action, 'listByState', text);
    }
});

// ── Weather questions without an LLM ────────────────────────────────────────────

const tv = {
    name: 'Fernseher',
    room: 'Wohnzimmer',
    type: 'media',
    controls: { volume: 'x.v' },
    writable: { volume: true },
    types: { volume: 'number' },
};
const wxNlu = new Nlu(['Wohnzimmer', 'Schlafzimmer'], [light, temp, tempSz, tv], [], { weather: true });

test('weather: the day decides which part of the report is read', () => {
    const when = text => {
        const i = wxNlu.parse(text);
        return i?.action === 'weatherQuery' ? i.when : i?.action || null;
    };
    assert.equal(when('Wie ist das Wetter?'), 'now');
    assert.equal(when('Wie wird das Wetter morgen?'), 'tomorrow');
    assert.equal(when('Wie wird das Wetter heute Morgen?'), 'today', '"heute Morgen" is this morning');
    assert.equal(when('Guten Morgen, wie ist das Wetter?'), 'now', 'a greeting is no day');
    assert.equal(when('Wetter übermorgen'), 'dayAfter');
    assert.equal(when('Regnet es morgen?'), 'tomorrow');
    assert.equal(when('Wie warm wird es morgen?'), 'tomorrow', 'a temperature question with a day is the forecast');
    assert.equal(when("What's the weather like tomorrow?"), 'tomorrow');
    assert.equal(when('What is the weather the day after tomorrow?'), 'dayAfter');
    assert.equal(when('Какая погода завтра?'), 'tomorrow');
    assert.equal(when('Будет ли дождь послезавтра?'), 'dayAfter');
});

test('weather: house sensors, other places and later days keep their own paths', () => {
    assert.equal(wxNlu.parse('Wie warm ist es?').action, 'categoryQuery', 'no day → the house sensors');
    assert.equal(wxNlu.parse('Wie ist das Wetter in Berlin?'), null, 'another place → LLM');
    assert.equal(wxNlu.parse('Wie wird das Wetter am Wochenende?'), null, 'later days → LLM');
    assert.equal(wxNlu.parse('Wie wird das Wetter am Freitag?'), null);
    assert.equal(wxNlu.parse('Какая погода в Москве?'), null);
    assert.equal(wxNlu.parse('Wie ist die Regelung?'), null, '"Regen" is matched as a whole word only');
    // Without a weather source there is nothing to read.
    assert.equal(new Nlu([], [light]).parse('Wie wird das Wetter morgen?'), null);
});

test('weather: "is it raining?" is a question for the rain sensor', () => {
    const ask = opts => {
        const nlu = new Nlu(['Wohnzimmer'], [light, temp], [], opts);
        return text => {
            const i = nlu.parse(text);
            return i ? `${i.action} ${i.rain ? 'sensor' : i.when}` : null;
        };
    };
    const both = ask({ weather: true, rainSensor: true });
    for (const text of ['Regnet es?', 'regnet es gerade', 'Regnet es noch?', 'Is it raining?', 'Идёт дождь?']) {
        assert.equal(both(text), 'weatherQuery sensor', text);
    }
    assert.equal(both('Regnet es morgen?'), 'weatherQuery tomorrow', 'a day is the forecast');
    assert.equal(both('Regnet es heute noch?'), 'weatherQuery today');
    assert.equal(both('Wird es regnen?'), 'weatherQuery now', 'the future is the forecast');
    assert.equal(both('Will it rain?'), 'weatherQuery now');
    assert.equal(both('Schneit es?'), 'weatherQuery now', 'a rain sensor knows no snow');
    assert.equal(both('Wie ist das Wetter, regnet es?'), 'weatherQuery now', 'the whole weather was asked for');
    assert.equal(both('Regnet es in Berlin?'), null, 'another place → LLM');

    const sensorOnly = ask({ rainSensor: true });
    assert.equal(sensorOnly('Regnet es?'), 'weatherQuery sensor');
    assert.equal(sensorOnly('Regnet es morgen?'), null, 'no forecast without a weather source → LLM');
    assert.equal(sensorOnly('Wie ist das Wetter?'), null);
    assert.equal(ask({ weather: true })('Regnet es?'), 'weatherQuery now', 'without a sensor as before');
});

// ── Satellite volume ────────────────────────────────────────────────────────────

test('volume: absolute levels on a 1–10 scale or in percent', () => {
    const v = text => {
        const i = wxNlu.parse(text);
        return i?.action === 'volumeSet' ? { value: i.value, delta: i.delta, room: i.room } : i?.action || null;
    };
    assert.deepEqual(v('Lautstärke 5'), { value: 50, delta: undefined, room: undefined });
    assert.deepEqual(v('Lautstärke auf fünf'), { value: 50, delta: undefined, room: undefined }, 'number word (Vosk)');
    assert.deepEqual(v('Lautstärke auf 35 Prozent'), { value: 35, delta: undefined, room: undefined });
    assert.deepEqual(
        v('Lautstärke 3 Prozent'),
        { value: 3, delta: undefined, room: undefined },
        'percent stays percent',
    );
    assert.deepEqual(v('Lautstärke auf Maximum'), { value: 100, delta: undefined, room: undefined });
    assert.deepEqual(v('Lautstärke im Schlafzimmer auf 2'), { value: 20, delta: undefined, room: 'Schlafzimmer' });
    assert.deepEqual(v('volume 7'), { value: 70, delta: undefined, room: undefined });
    assert.deepEqual(v('громкость на 4'), { value: 40, delta: undefined, room: undefined });
    assert.equal(v('Wie ist die Lautstärke?'), null, 'a question is no command');
});

test('volume and levels: spelled-out numbers above twelve (as speech recognition writes them)', () => {
    const v = text => wxNlu.parse(text)?.value;
    // the real sentence from the satellite, with the recognition error "Setzer"
    assert.equal(v('Setzer Lautstärke auf fünfzig Prozent.'), 50);
    assert.equal(v('Lautstärke auf fünfundzwanzig Prozent'), 25);
    assert.equal(v('Lautstärke auf einundsiebzig Prozent'), 71);
    assert.equal(v('Lautstärke auf hundert Prozent'), 100);
    assert.equal(v('volume to twenty five percent'), 25);
    assert.equal(v('volume to forty-two percent'), 42);
    assert.equal(v('громкость на тридцать процентов'), 30);
    assert.equal(v('громкость на двадцать пять процентов'), 25);
});

test('spelledNumbersToDigits: only number words, articles and punctuation stay', () => {
    assert.equal(spelledNumbersToDigits('licht auf fuenfzig prozent.'), 'licht auf 50 prozent.');
    assert.equal(spelledNumbersToDigits('ein bisschen lauter'), 'ein bisschen lauter');
    assert.equal(spelledNumbersToDigits('a hundred percent'), '100 percent');
    assert.equal(spelledNumbersToDigits('twenty, five'), '20, 5', 'a comma ends the number');
    assert.equal(spelledNumbersToDigits('dreizehn und zwanzig'), '13 und 20');
});

test('volume: louder / quieter are relative steps', () => {
    const delta = text => wxNlu.parse(text)?.delta;
    assert.equal(delta('lauter'), 10);
    assert.equal(delta('Mach leiser'), -10);
    assert.equal(delta('ein bisschen lauter'), 10, '"ein" is no step count');
    assert.equal(delta('um 3 lauter'), 30);
    assert.equal(delta('louder'), 10);
    assert.equal(delta('потише'), -10);
});

test('volume: a sentence that asks for more than the volume goes to the LLM', () => {
    const sat = new Nlu(['Mobil', 'Mini', 'Gast', 'Küche'], []);
    const none = text => {
        assert.equal(sat.parse(text), null, text);
        assert.deepEqual(sat.parseAll(text), [], text);
    };
    // field case 2026-11-26, spoken into "Mini": the rule set Mini to 40 % and the radio never started
    none('Включи радиостанцию Рекорд на сателите мобиль с громкостью сорок процентов.');
    none('Включи радиостанцию Рекорд на сателите мобиль с громкостью тридцать процентов.');
    none('Включи радиостанцию Рекорд с громкостью 40 процентов');
    none('Spiel Radio Rekord auf Mobil mit Lautstärke 40 Prozent');
    none('Starte die Musik in der Küche, Lautstärke 30');
    none('Play Radio Record on Mobil at 40 percent volume');
    none('Поставь музыку погромче');
});

test('volume: pure volume commands still work (de/en/ru)', () => {
    const sat = new Nlu(['Mobil', 'Mini', 'Gast', 'Küche'], []);
    const v = text => {
        const i = sat.parse(text);
        return i?.action === 'volumeSet' ? { value: i.value, delta: i.delta, room: i.room } : null;
    };
    assert.deepEqual(v('громкость 40'), { value: 40, delta: undefined, room: undefined });
    assert.deepEqual(v('сделай тише'), { value: undefined, delta: -10, room: undefined });
    assert.deepEqual(v('сделай погромче, пожалуйста'), { value: undefined, delta: 10, room: undefined });
    assert.deepEqual(v('Lautstärke auf 30 Prozent in der Küche'), { value: 30, delta: undefined, room: 'Küche' });
    assert.deepEqual(v('Mach bitte etwas leiser'), { value: undefined, delta: -10, room: undefined });
    assert.deepEqual(v('volume up'), { value: undefined, delta: 10, room: undefined });
    assert.deepEqual(v('turn the volume down'), { value: undefined, delta: -10, room: undefined });
    assert.deepEqual(v('set the volume to 25 percent'), { value: 25, delta: undefined, room: undefined });
    // a Latin room name spoken in Russian
    assert.deepEqual(v('громкость на сателите мобиль 30 процентов'), { value: 30, delta: undefined, room: 'Mobil' });
});

test('findRoom: a Latin room name matches its Cyrillic spelling', () => {
    const n = new Nlu(['Mobil', 'Salon'], [{ ...light, name: 'Свет', room: 'Salon' }]);
    assert.equal(n.parse('включи свет в салоне')?.room, 'Salon');
    assert.equal(cyrillicToLatin('мобиль'), 'mobil');
});

test('volume: a named device wins over the satellite', () => {
    // The device path has no "louder" of its own, so this goes on to the LLM — but never to the satellite.
    assert.equal(wxNlu.parse('Fernseher lauter'), null);
});

test('volume and a device command in one sentence', () => {
    const intents = wxNlu.parseAll('Schalte das Licht an und mach leiser');
    assert.deepEqual(
        intents.map(i => i.action),
        ['on', 'volumeSet'],
    );
    assert.equal(intents[1].delta, -10);
});

// ── Device commands for later ("in 2 Stunden", "um 22 Uhr") — never executed now ────────────────

test('deferred: a delay makes the command wait (de/en/ru)', () => {
    const svet = { ...light, name: 'Свет', room: 'Гостиная', controls: { power: 'y.p' } };
    const n = new Nlu(['Wohnzimmer', 'Schlafzimmer', 'Гостиная'], [light, blind, temp, svet]);
    const d = text => {
        const [i, ...rest] = n.parseAll(text);
        return i && !rest.length ? { action: i.action, value: i.value, delaySec: i.delaySec, at: i.at } : null;
    };
    assert.deepEqual(d('Licht im Wohnzimmer in 2 Stunden aus'), {
        action: 'off',
        value: false,
        delaySec: 7200,
        at: undefined,
    });
    assert.equal(d('Schalte das Licht in 30 Minuten aus').delaySec, 1800);
    assert.equal(d('Licht in einer halben Stunde aus').delaySec, 1800);
    assert.equal(d('Licht in einer Stunde an').delaySec, 3600);
    assert.equal(d('Licht nach zwanzig Minuten aus').delaySec, 1200);
    // the sentence from the chat: "часа" must not turn it into "который час"
    assert.deepEqual(d('выключи свет в гостиной через 2 часа'), {
        action: 'off',
        value: false,
        delaySec: 7200,
        at: undefined,
    });
    assert.equal(d('выключи свет через полчаса').delaySec, 1800);
    assert.equal(d('выключи свет через час').delaySec, 3600);
    assert.equal(d('Rollo in 10 Minuten auf 30 Prozent').value, 30);
    // "in der Küche" is no delay
    assert.equal(d('Licht in der Küche aus').delaySec, undefined);
});

test('deferred: a clock time, with the day when it is said', () => {
    const at = text => n1(text)?.at;
    const n1 = text => nlu.parseAll(text)[0];
    assert.deepEqual(at('Licht um 22 Uhr aus'), { hour: 22, minute: 0 });
    assert.deepEqual(at('Rollo morgen um 7:30 auf 50 Prozent'), { hour: 7, minute: 30, day: 1 });
    assert.deepEqual(at('Licht übermorgen um 6 Uhr an'), { hour: 6, minute: 0, day: 2 });
    assert.deepEqual(at('Licht at 10 pm off'), { hour: 22, minute: 0 });
    // spelled out (#68): before, "um fünfzehn Uhr" switched right away
    assert.deepEqual(at('Licht um fünfzehn Uhr aus'), { hour: 15, minute: 0 });
    assert.deepEqual(at('Licht um zwanzig nach sieben aus'), { hour: 7, minute: 20 });
    assert.deepEqual(at('Rollo um zehn vor acht auf 50 Prozent'), { hour: 7, minute: 50 });
    // a spelled-out percent stays a level, no clock time
    assert.equal(nlu.parseAll('Rollo um zwanzig Prozent')[0].at, undefined);
});

test('deferred: what is unclear goes to the LLM, nothing runs now', () => {
    const none = text => assert.deepEqual(nlu.parseAll(text), [], text);
    none('Licht um 7 aus'); // 7 o'clock? — not clear enough to switch now or later
    none('Licht jeden Montag um 7 Uhr an'); // recurring: the LLM (or the calendar itself)
    none('Licht an und in 2 Stunden wieder aus'); // which of the two is for later?
    none('Licht an und Rollo in 10 Minuten zu'); // "zu" not understood: the delay must not go to "Licht an"
    none('Ist das Licht in 10 Minuten an?'); // a question about later
    none('Wie wird das Wetter morgen um 15 Uhr?');
    // not a time at all: still the old meaning
    assert.equal(nlu.parseAll('Rollo um 20 Prozent')[0].value, 20);
    assert.equal(wxNlu.parse('um 3 lauter').delta, 30);
});

test('deferred: in a combined command each part keeps its own time, a bare part borrows it', () => {
    const now = nlu.parseAll('Licht an und Rollo in 10 Minuten auf 30 Prozent');
    assert.deepEqual(
        now.map(i => [i.action, i.delaySec]),
        [
            ['on', undefined],
            ['level', 600],
        ],
    );
    const both = nlu.parseAll('Schalte Licht und Rollo in 10 Minuten aus');
    assert.deepEqual(
        both.map(i => [i.stateId, i.delaySec]),
        [
            ['x.p', 600],
            ['x.l', 600],
        ],
    );
});

test('mentionsScript: a request about a script goes to the cloud model, whatever details it names', () => {
    for (const text of [
        // from the journal: the rule NLU answered these with a switch state and with the time
        'В каком скрипте у меня обрабатывается, что Старлин выключается ночью',
        'напиши мне скрипт, который включает, выключает свет на кухне каждый час.',
        'Поменяй скрипт.',
        'Schreib ein Skript, das um 22 Uhr das Licht in der Küche ausschaltet',
        'Ändere das Lichtskript',
        'Kannst du Skripte modifizieren?',
        'Mach ein Script für die Rollos',
        'change the script that turns the kitchen light on',
        'Is there a JavaScript for the alarm?',
        'Erstelle ein Blockly für die Heizung',
    ]) {
        assert.equal(mentionsScript(text), true, text);
    }
    for (const text of [
        'Licht in der Küche aus',
        'выключи свет на кухне через 2 часа',
        'который час',
        'read the description of the lamp',
        'my subscription',
        'скрипка играет',
        'дверь скрипит',
    ]) {
        assert.equal(mentionsScript(text), false, text);
    }
});

test('longTextWords: a prompt or a letter is no command, a long combined command is', () => {
    // the summary of the admin's Mio: the rules set an alarm for 2 o'clock from "Seite 21_Alarm"
    const mio = [
        'You are Mio, the tomcat on the system status page of ioBroker admin. The deep check of the system is done.',
        'Sum up for the user in two to four short sentences, as Mio (first person, friendly, exact).',
        'Findings:',
        '- id=missingUsage/vis-2.0/Projekt JaegerDesign › Seite 21_Alarm | warning | config | benutzt Objekte, die es nicht gibt',
        '- id=missingUsage/vis-2.0/Projekt JaegerDesign › Seite 02_Erdgeschoss | warning | config',
        '- id=missingUsage/vis-2.0/Projekt JaegerDesign › Seite 27_Wetter | warning | config',
        'The user says: Sum up the state of my system.',
    ].join('\n');
    assert.ok(longTextWords(mio) > MAX_COMMAND_WORDS);

    for (const text of [
        'Licht an',
        'Schalte bitte das Licht im Wohnzimmer und in der Küche an, stelle das Rollo im Schlafzimmer auf 30 Prozent und mach die Heizung im Bad auf 22 Grad',
        'Weck mich morgen um zwanzig nach sieben',
        'выключи свет в гостиной через 2 часа',
    ]) {
        assert.equal(longTextWords(text), 0, text);
    }
    // a dash or an arrow alone is no word
    assert.equal(longTextWords(`${'Licht – '.repeat(MAX_COMMAND_WORDS)}an`), MAX_COMMAND_WORDS + 1);
});

test('dialogCommand: switching the dialog mode of a satellite, but not a question about it', () => {
    for (const [text, wanted] of [
        ['ioBroker, Dialogmodus an', 'on'],
        ['Dialogmodus an.', 'on'],
        ['Schalte den Dialog-Modus ein', 'on'],
        ['Gesprächsmodus aktivieren', 'on'],
        ['Dialogmodus aus', 'off'],
        ['Dialogmodus beenden!', 'off'],
        ['Mach den Dialog Modus aus', 'off'],
        ['turn on dialog mode', 'on'],
        ['conversation mode off', 'off'],
        ['exit dialogue mode', 'off'],
        ['включи режим диалога', 'on'],
        ['Режим разговора включить', 'on'],
        ['выключи режим диалога', 'off'],
        ['Заверши диалоговый режим', 'off'],
    ]) {
        assert.equal(dialogCommand(text), wanted, text);
    }
    for (const text of [
        'Wie schalte ich den Dialogmodus an?',
        'Ist der Dialogmodus an?',
        'is dialog mode on',
        'Включен ли режим диалога?',
        'Dialogmodus',
        'Dialogmodus an oder aus',
        'Licht an',
        'Erklär mir bitte ganz genau, was der Dialogmodus macht, wenn ich ihn an der Box einschalte',
    ]) {
        assert.equal(dialogCommand(text), null, text);
    }
});

test('without devices (in front of smart-text2command) the rules find their own requests and leave the rest', () => {
    // vitanova 2026-12-14: the device model took 8.7 s to build before smart-text2command was asked. The rules there only
    // keep timers, alarms, time, weather and volume, and those they find by their words.
    const nlu = new Nlu(['Салон', 'Küche'], [], [], { weather: true });
    const actions = text => nlu.parseAll(text).map(i => i.action);
    assert.deepEqual(actions('поставь таймер на 5 минут'), ['timerSet']);
    assert.deepEqual(actions('разбуди меня в 7 утра'), ['alarmSet']);
    assert.deepEqual(actions('который час'), ['timeQuery']);
    assert.deepEqual(actions('wie spät ist es'), ['timeQuery']);
    assert.deepEqual(actions('wie wird das Wetter morgen'), ['weatherQuery']);
    assert.deepEqual(actions('Lautstärke auf 5'), ['volumeSet']);
    const louder = nlu.parseAll('сделай громче в салоне');
    assert.deepEqual(
        louder.map(i => [i.action, i.room]),
        [['volumeSet', 'Салон']],
    );
    // a device command: nothing of the rules, it goes on to smart-text2command
    for (const text of ['выключи свет в салоне', 'включи свет', 'Rollo in der Küche auf 30 Prozent']) {
        assert.ok(
            nlu
                .parseAll(text)
                .every(i => !['timerSet', 'alarmSet', 'timeQuery', 'weatherQuery', 'volumeSet'].includes(i.action)),
            `${text}: ${JSON.stringify(actions(text))}`,
        );
    }
});

test('a door or window contact is described as open or closed, everything else is not', () => {
    const contact = {
        name: 'Haustür',
        room: 'Flur',
        type: 'door',
        controls: { openedClosed: 'd.open', LOWBAT: 'd.lowbat' },
        writable: {},
        types: { openedClosed: 'boolean', LOWBAT: 'boolean' },
        roles: { openedClosed: 'sensor.door', LOWBAT: 'indicator.lowbat' },
    };
    const [intent] = new Nlu(['Flur'], [contact], []).parseAll('Ist die Haustür offen?');
    assert.equal(intent.action, 'query');
    assert.equal(openClosedText(contact, intent.stateId, true, 'de'), 'offen');
    assert.equal(openClosedText(contact, intent.stateId, false, 'de'), 'geschlossen');
    assert.equal(openClosedText(contact, intent.stateId, true, 'en'), 'open');
    assert.equal(openClosedText(contact, intent.stateId, false, 'ru'), 'закрыто');
    // the battery of the contact, a missing value and a tilt number are left to the general wording
    assert.equal(openClosedText(contact, 'd.lowbat', true, 'de'), '');
    assert.equal(openClosedText(contact, 'd.open', null, 'de'), '');
    assert.equal(openClosedText(contact, 'd.open', 2, 'de'), '');
    // a lock with a contact: only the contact is open or closed
    const lock = {
        ...contact,
        type: 'lock',
        controls: { lock: 'l.set', DOOR_STATE: 'l.door' },
        roles: { lock: 'switch.lock', DOOR_STATE: 'sensor.door' },
    };
    assert.equal(openClosedText(lock, 'l.door', true, 'de'), 'offen');
    assert.equal(openClosedText(lock, 'l.set', true, 'de'), '');
    assert.equal(openClosedText(light, 'x.p', true, 'de'), '');
});
