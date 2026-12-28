'use strict';
// Integration test: alarm engine (fixed clock time) + NLU clock/weekday parsing (roadmap #2).
const test = require('node:test');
const assert = require('node:assert/strict');
const {
    AlarmManager,
    computeNextFire,
    formatClock,
    formatSpokenTime,
    formatWeekdays,
} = require('../../build/lib/alarms.js');
const { Nlu, parseClockTime, parseWeekdays } = require('../../build/lib/nlu.js');

// ── Clock-time parsing (de/en/ru) ───────────────────────────────────────────
test('parseClockTime: numeric and "Uhr"', () => {
    assert.deepEqual(parseClockTime('7:30'), { hour: 7, minute: 30 });
    assert.deepEqual(parseClockTime('7 Uhr'), { hour: 7, minute: 0 });
    assert.deepEqual(parseClockTime('7 Uhr 45'), { hour: 7, minute: 45 });
    assert.deepEqual(parseClockTime('at 6'), { hour: 6, minute: 0 });
    assert.deepEqual(parseClockTime('в 8 часов'), { hour: 8, minute: 0 });
});

test('parseClockTime: German spoken forms', () => {
    assert.deepEqual(parseClockTime('halb acht'), { hour: 7, minute: 30 });
    assert.deepEqual(parseClockTime('viertel nach sieben'), { hour: 7, minute: 15 });
    assert.deepEqual(parseClockTime('viertel vor acht'), { hour: 7, minute: 45 });
    assert.deepEqual(parseClockTime('dreiviertel acht'), { hour: 7, minute: 45 });
});

test('parseClockTime: English spoken forms + am/pm', () => {
    assert.deepEqual(parseClockTime('half past seven'), { hour: 7, minute: 30 });
    assert.deepEqual(parseClockTime('quarter past six'), { hour: 6, minute: 15 });
    assert.deepEqual(parseClockTime('quarter to eight'), { hour: 7, minute: 45 });
    assert.deepEqual(parseClockTime('7 pm'), { hour: 19, minute: 0 });
});

test('parseClockTime: no time → null', () => {
    assert.equal(parseClockTime('mach das Licht an'), null);
});

test('parseWeekdays: named, ranges, single', () => {
    assert.deepEqual(parseWeekdays('jeden Tag'), [0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(parseWeekdays('wochentags'), [1, 2, 3, 4, 5]);
    assert.deepEqual(parseWeekdays('am Wochenende'), [0, 6]);
    assert.deepEqual(parseWeekdays('jeden Montag'), [1]);
    assert.deepEqual(parseWeekdays('every Monday and Friday'), [1, 5]);
    assert.deepEqual(parseWeekdays('keine Angabe'), []);
});

// ── NLU alarm intents ───────────────────────────────────────────────────────
const nlu = new Nlu(['Schlafzimmer'], []);

test('NLU: set alarm at a clock time', () => {
    const r = nlu.parse('weck mich um 7 Uhr');
    assert.equal(r.action, 'alarmSet');
    assert.equal(r.hour, 7);
    assert.equal(r.minute, 0);

    const r2 = nlu.parse('stelle einen Wecker auf halb acht');
    assert.equal(r2.action, 'alarmSet');
    assert.equal(r2.hour, 7);
    assert.equal(r2.minute, 30);
});

test('NLU: recurring alarm with weekdays', () => {
    const r = nlu.parse('Wecker jeden Montag um 6:30');
    assert.equal(r.action, 'alarmSet');
    assert.equal(r.hour, 6);
    assert.equal(r.minute, 30);
    assert.deepEqual(r.weekdays, [1]);
});

test('NLU: alarm query and cancel', () => {
    assert.equal(nlu.parse('welche Wecker sind gestellt').action, 'alarmQuery');
    assert.equal(nlu.parse('Wecker löschen').action, 'alarmCancel');
    assert.equal(nlu.parse('delete the alarm').action, 'alarmCancel');
});

test('NLU: alarm plurals and German compounds still match', () => {
    assert.equal(nlu.parse('list my alarms').action, 'alarmQuery');
    assert.equal(nlu.parse('Eierwecker').action, 'alarmQuery');
});

test('parseClockTime: spelled-out numbers (#68)', () => {
    assert.deepEqual(parseClockTime('fünfzehn Uhr'), { hour: 15, minute: 0 });
    assert.deepEqual(parseClockTime('sechs Uhr dreißig'), { hour: 6, minute: 30 });
    assert.deepEqual(parseClockTime('ein Uhr'), { hour: 1, minute: 0 });
    assert.deepEqual(parseClockTime('15 Uhr'), { hour: 15, minute: 0 });
    assert.deepEqual(parseClockTime('6 Uhr 30'), { hour: 6, minute: 30 });
    assert.equal(parseClockTime('stelle einen Wecker'), null);
});

test('parseClockTime: "M nach/vor H" and "M past H"', () => {
    assert.deepEqual(parseClockTime('zwanzig nach sieben'), { hour: 7, minute: 20 });
    assert.deepEqual(parseClockTime('um 20 nach 7'), { hour: 7, minute: 20 });
    assert.deepEqual(parseClockTime('zehn vor acht'), { hour: 7, minute: 50 });
    assert.deepEqual(parseClockTime('fünf nach halb acht'), { hour: 7, minute: 35 });
    assert.deepEqual(parseClockTime('fünf vor halb acht'), { hour: 7, minute: 25 });
    assert.deepEqual(parseClockTime('fünfundzwanzig nach elf'), { hour: 11, minute: 25 });
    assert.deepEqual(parseClockTime('zehn vor acht abends'), { hour: 19, minute: 50 });
    assert.deepEqual(parseClockTime('twenty past seven'), { hour: 7, minute: 20 });
    assert.deepEqual(parseClockTime('twenty five past seven pm'), { hour: 19, minute: 25 });
    // the forms that were there before stay
    assert.deepEqual(parseClockTime('viertel nach sieben'), { hour: 7, minute: 15 });
    assert.deepEqual(parseClockTime('quarter to eight'), { hour: 7, minute: 45 });
    // a unit after the hour: no clock time
    assert.equal(parseClockTime('5 nach 10 Minuten'), null);
    // "to" stays out: a level command is no clock time
    assert.equal(parseClockTime('set lamp 2 to 5'), null);
    // a full stop at the end of the sentence (STT with punctuation, #70)
    assert.deepEqual(parseClockTime('20 nach 7.'), { hour: 7, minute: 20 });
    assert.deepEqual(parseClockTime('zehn vor acht.'), { hour: 7, minute: 50 });
    assert.deepEqual(parseClockTime('twenty past seven.'), { hour: 7, minute: 20 });
    // ... but a decimal number after it is still no hour
    assert.equal(parseClockTime('5 nach 7.5'), null);
    assert.equal(parseClockTime('5 nach 7,5'), null);
});

test('NLU: spelled-out numbers in alarms and timers (#68)', () => {
    const expectAlarm = (text, hour, minute) => {
        const r = nlu.parse(text);
        assert.equal(r.action, 'alarmSet', text);
        assert.equal(r.hour, hour, text);
        assert.equal(r.minute, minute, text);
    };
    const expectTimer = (text, durationSec) => {
        const r = nlu.parse(text);
        assert.equal(r.action, 'timerSet', text);
        assert.equal(r.durationSec, durationSec, text);
    };
    expectAlarm('Stelle einen Wecker auf 15 Uhr', 15, 0);
    expectAlarm('Stelle einen Wecker auf fünfzehn Uhr', 15, 0);
    expectAlarm('Weck mich um fünfzehn Uhr', 15, 0);
    expectAlarm('Weck mich um sechs Uhr dreißig', 6, 30);
    expectAlarm('Weck mich um 6 Uhr 30', 6, 30);
    expectAlarm('Weck mich um ein Uhr', 1, 0);
    expectAlarm('Weck mich um halb acht', 7, 30);
    expectAlarm('Weck mich um viertel nach sieben', 7, 15);
    expectAlarm('Weck mich um zwanzig nach sieben', 7, 20);
    expectAlarm('Weck mich um zehn vor acht', 7, 50);
    expectAlarm('Wake me up at twenty past seven', 7, 20);
    // a full stop at the end of the sentence (#70)
    expectAlarm('Wecker auf 20 nach 7', 7, 20);
    expectAlarm('Wecker auf 20 nach 7.', 7, 20);
    expectAlarm('Wecker auf zwanzig nach sieben.', 7, 20);
    expectAlarm('Wecker um zehn vor acht.', 7, 50);
    assert.equal(nlu.parse('Hast du einen Wecker?').action, 'alarmQuery');
    expectTimer('Timer zwanzig Minuten', 1200);
    expectTimer('Timer fünf Minuten', 300);
    expectTimer('Weck mich in einer Stunde', 3600);
    expectTimer('Timer eine halbe Stunde', 1800);
});

test('NLU: "weck mich in 5 Minuten" is a timer, not an alarm', () => {
    const r = nlu.parse('weck mich in 5 Minuten');
    assert.equal(r.action, 'timerSet');
    assert.equal(r.durationSec, 300);
});

test('NLU: ambiguous clock-vs-duration cases', () => {
    // Russian "7 часов" = 7 o'clock (alarm), not 7 hours (timer).
    assert.equal(nlu.parse('разбуди меня в 7 часов').action, 'alarmSet');
    // German "Timer um 5 Minuten" must stay a countdown, not become 5 o'clock.
    const t = nlu.parse('Timer um 5 Minuten');
    assert.equal(t.action, 'timerSet');
    assert.equal(t.durationSec, 300);
    // "Wecker auf 8" (bare hour in the alarm domain) → 08:00.
    const a = nlu.parse('Wecker auf 8');
    assert.equal(a.action, 'alarmSet');
    assert.equal(a.hour, 8);
});

test('NLU: english + russian alarm set', () => {
    const en = nlu.parse('set an alarm for 6:15');
    assert.equal(en.action, 'alarmSet');
    assert.equal(en.hour, 6);
    assert.equal(en.minute, 15);
    const ru = nlu.parse('разбуди меня в 7 часов');
    assert.equal(ru.action, 'alarmSet');
    assert.equal(ru.hour, 7);
});

test('parseClockTime: a dot as the separator ("6.30 Uhr")', () => {
    assert.deepEqual(parseClockTime('6.30 Uhr'), { hour: 6, minute: 30 });
    assert.deepEqual(parseClockTime('06.30 Uhr'), { hour: 6, minute: 30 });
    assert.deepEqual(parseClockTime('um 6.30 Uhr'), { hour: 6, minute: 30 });
    assert.deepEqual(parseClockTime('18.45 Uhr'), { hour: 18, minute: 45 });
    assert.deepEqual(parseClockTime('um 18.45'), { hour: 18, minute: 45 });
    assert.deepEqual(parseClockTime('в 6.30'), { hour: 6, minute: 30 });
    // no clock time: decimals, dates, durations
    assert.equal(parseClockTime('Heizung auf 21.5 Grad'), null);
    assert.equal(parseClockTime('am 24.12.'), null);
    assert.equal(parseClockTime('am 24.12.2026'), null);
    assert.equal(parseClockTime('Timer 1.5 Stunden'), null);
    assert.equal(parseClockTime('Timer auf 1.30 Stunden'), null);
    assert.equal(parseClockTime('Rollo auf 0.75'), null);
    // a minute out of range is no time
    assert.equal(parseClockTime('6.75 Uhr'), null);
});

test('NLU: alarm with a dot in the time (field report 2026-12-28)', () => {
    const expectAlarm = (text, hour, minute) => {
        const r = nlu.parse(text);
        assert.equal(r?.action, 'alarmSet', text);
        assert.equal(r.hour, hour, text);
        assert.equal(r.minute, minute, text);
        return r;
    };
    // the original sentence: was 6:00 with the label "uhr stellen"
    const r = expectAlarm('Wecker für 6.30 Uhr stellen.', 6, 30);
    assert.equal(r.label, undefined);
    expectAlarm('Wecker auf 6.30', 6, 30);
    expectAlarm('Wecker auf 6.30 Uhr', 6, 30);
    expectAlarm('Stell den Wecker um 06.30 Uhr', 6, 30);
    expectAlarm('weck mich um 18.45 Uhr', 18, 45);
    expectAlarm('будильник на 6.30', 6, 30);
    expectAlarm('поставь будильник на 6.30', 6, 30);
    // the colon form keeps working, and without a label as well
    assert.equal(expectAlarm('Wecker für 6:30 Uhr stellen', 6, 30).label, undefined);
    assert.equal(expectAlarm('Wecker für 7 Uhr stellen', 7, 0).label, undefined);
    // a timer with a decimal duration stays a timer
    const t = nlu.parse('Timer 1.5 Stunden');
    assert.equal(t.action, 'timerSet');
    assert.equal(t.durationSec, 5400);
});

test('NLU: alarm time said in words or after a day word (prod 2026-12-28)', () => {
    const expectAlarm = (text, hour, minute) => {
        const r = nlu.parse(text);
        assert.equal(r?.action, 'alarmSet', text);
        assert.equal(r.hour, hour, text);
        assert.equal(r.minute, minute, text);
    };
    // the sentences from prod: all three were set to 6:00
    expectAlarm('Поставь будильник на завтра утром 6.30.', 6, 30);
    expectAlarm('Поставь будильник на завтра на шесть тридцать.', 6, 30);
    expectAlarm('Я сказал, поставь будильник на шесть тридцать.', 6, 30);
    expectAlarm('Wecker auf sechs dreißig', 6, 30);
    expectAlarm('Wecker morgen früh 6 30', 6, 30);
    expectAlarm('wake me up at six thirty', 6, 30);
    expectAlarm('будильник на 7 30 вечером', 19, 30);
    // unchanged: an hour alone, a duration, a timer
    expectAlarm('Wecker auf 8', 8, 0);
    expectAlarm('разбуди меня в 7 часов', 7, 0);
    assert.equal(nlu.parse('Wecker in 6 30 Minuten').action, 'timerSet');
    assert.equal(nlu.parse('Timer 6 30').action, 'timerSet');
    // outside a wake-up, two numbers without a time preposition are no clock time
    assert.equal(parseClockTime('Rollo auf 6 30'), null);
    assert.deepEqual(parseClockTime('at 6 30'), { hour: 6, minute: 30 });
});

test('NLU: real alarm and timer labels still work', () => {
    assert.equal(nlu.parse('Wecker um 7 Uhr für die Arbeit').label, 'arbeit');
    assert.equal(nlu.parse('Wecker für 6.30 Uhr für den Zug').label, 'zug');
    assert.equal(nlu.parse('Timer 5 Minuten für die Nudeln').label, 'nudeln');
    assert.equal(nlu.parse('erinnere mich in 5 minuten an den ofen').label, 'ofen');
    assert.equal(nlu.parse('set an alarm for 6:15 for the gym').label, 'gym');
});

// ── computeNextFire ─────────────────────────────────────────────────────────
test('computeNextFire: one-shot today vs tomorrow', () => {
    // Monday 2024-01-01 10:00 local.
    const base = new Date(2024, 0, 1, 10, 0, 0, 0).getTime();
    const later = computeNextFire(11, 0, [], base); // 11:00 same day
    assert.equal(new Date(later).getHours(), 11);
    assert.equal(new Date(later).getDate(), 1);
    const nextDay = computeNextFire(9, 0, [], base); // 09:00 already passed → tomorrow
    assert.equal(new Date(nextDay).getDate(), 2);
});

test('computeNextFire: recurring picks the right weekday', () => {
    const base = new Date(2024, 0, 1, 10, 0, 0, 0).getTime(); // Monday
    const wed = computeNextFire(8, 0, [3], base); // next Wednesday 08:00
    assert.equal(new Date(wed).getDay(), 3);
    assert.equal(new Date(wed).getDate(), 3);
});

// ── AlarmManager ────────────────────────────────────────────────────────────
function makeManager(nowRef) {
    const fired = [];
    const changes = [];
    const mgr = new AlarmManager({
        now: () => nowRef.t,
        manualTick: true,
        onFire: a => fired.push(a),
        onChange: list => changes.push(list),
    });
    return { mgr, fired };
}

test('AlarmManager: one-shot fires once and is removed', () => {
    const nowRef = { t: new Date(2024, 0, 1, 10, 0, 0, 0).getTime() };
    const { mgr, fired } = makeManager(nowRef);
    const a = mgr.add({ hour: 10, minute: 30, label: 'wake' });
    assert.equal(mgr.list().length, 1);
    nowRef.t = a.nextFireAt;
    mgr.tick();
    assert.equal(fired.length, 1);
    assert.equal(mgr.list().length, 0); // one-shot removed
});

test('AlarmManager: recurring stays and reschedules', () => {
    const nowRef = { t: new Date(2024, 0, 1, 10, 0, 0, 0).getTime() }; // Monday
    const { mgr, fired } = makeManager(nowRef);
    const a = mgr.add({ hour: 10, minute: 30, weekdays: [1] }); // every Monday
    const firstFire = a.nextFireAt;
    nowRef.t = firstFire;
    mgr.tick();
    assert.equal(fired.length, 1);
    assert.equal(mgr.list().length, 1); // still there
    assert.ok(mgr.list()[0].nextFireAt > firstFire); // rescheduled to next week
});

test('AlarmManager: enable/disable and cancel', () => {
    const nowRef = { t: new Date(2024, 0, 1, 10, 0, 0, 0).getTime() };
    const { mgr } = makeManager(nowRef);
    const a = mgr.add({ hour: 11, minute: 0 });
    assert.ok(a.nextFireAt > 0);
    mgr.setEnabled(a.id, false);
    assert.equal(mgr.get(a.id).enabled, false);
    assert.equal(mgr.get(a.id).nextFireAt, 0);
    mgr.setEnabled(a.id, true);
    assert.ok(mgr.get(a.id).nextFireAt > 0);
    assert.equal(mgr.cancel(a.id), true);
    assert.equal(mgr.list().length, 0);
});

test('AlarmManager: restore keeps disabled, drops missed one-shot', () => {
    const nowRef = { t: 100_000 };
    const { mgr } = makeManager(nowRef);
    const res = mgr.restore([
        { id: 'x', label: 'off', room: '', source: '', hour: 7, minute: 0, weekdays: [], enabled: false, createdAt: 0, nextFireAt: 0 },
        { id: 'y', label: 'missed', room: '', source: '', hour: 7, minute: 0, weekdays: [], enabled: true, createdAt: 0, nextFireAt: 50_000 },
        { id: 'z', label: 'weekly', room: '', source: '', hour: 7, minute: 0, weekdays: [1], enabled: true, createdAt: 0, nextFireAt: 0 },
    ]);
    assert.equal(res.restored, 2); // disabled kept + recurring rescheduled
    assert.equal(res.dropped, 1); // missed one-shot
    assert.ok(mgr.get('z').nextFireAt > nowRef.t);
});

// ── formatters ──────────────────────────────────────────────────────────────
test('formatClock / formatWeekdays', () => {
    assert.equal(formatClock(7, 5), '07:05');
    assert.equal(formatWeekdays([], 'de'), '');
    assert.equal(formatWeekdays([0, 1, 2, 3, 4, 5, 6], 'de'), 'täglich');
    assert.equal(formatWeekdays([1, 2, 3, 4, 5], 'en'), 'on weekdays');
    assert.equal(formatWeekdays([0, 6], 'de'), 'am Wochenende');
    assert.equal(formatWeekdays([1], 'de'), 'Montag');
});

test('formatSpokenTime: German without a doubled "Uhr"', () => {
    assert.equal(formatSpokenTime(20, 28, 'de'), '20 Uhr 28');
    assert.equal(formatSpokenTime(7, 5, 'de'), '7 Uhr 5');
    assert.equal(formatSpokenTime(8, 0, 'de'), '8 Uhr');
    assert.equal(formatSpokenTime(7, 5, 'en'), '07:05');
    assert.equal(formatSpokenTime(20, 28, 'ru'), '20:28');
});
