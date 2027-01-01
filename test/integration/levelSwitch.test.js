'use strict';
// The on/off switch of a dimmer after its level was set (levelSwitch.ts).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { switchAfterLevel } = require('../../build/lib/levelSwitch');

/**
 * A dimmer that reports "on" `onAfter` ms after its level was set (Infinity = never by itself) and goes to full
 * brightness when it is switched on, like a KNX actuator.
 */
function dimmer(on, onAfter) {
    const device = { on, level: 30, writes: [], now: 0 };
    device.io = {
        read: async () => device.on || device.now >= onAfter,
        write: async (id, value) => {
            device.writes.push(`${id}=${value}`);
            if (id === 'switch') {
                device.on = value;
                device.level = value ? 100 : 0;
            } else {
                device.level = value;
            }
        },
        delay: async ms => {
            device.now += ms;
        },
    };
    return device;
}
const LEVEL = { stateId: 'level', value: 30 };

test('a lamp that is on already is not switched on again', async () => {
    const lamp = dimmer(true, Infinity);
    assert.equal(await switchAfterLevel(lamp.io, LEVEL, { stateId: 'switch', value: true }), false);
    assert.deepEqual(lamp.writes, []);
    assert.equal(lamp.now, 0, 'no waiting');
});

test('a lamp that switches on with the level is not switched on again', async () => {
    const lamp = dimmer(false, 300);
    assert.equal(await switchAfterLevel(lamp.io, LEVEL, { stateId: 'switch', value: true }), false);
    assert.deepEqual(lamp.writes, []);
});

test('a lamp that stays off is switched on, and keeps the level', async () => {
    const lamp = dimmer(false, Infinity);
    assert.equal(await switchAfterLevel(lamp.io, LEVEL, { stateId: 'switch', value: true }), true);
    assert.deepEqual(lamp.writes, ['switch=true', 'level=30']);
    assert.equal(lamp.level, 30);
});

test('0 %: the switch goes off, the level is not written again', async () => {
    const lamp = dimmer(true, Infinity);
    await switchAfterLevel(lamp.io, { stateId: 'level', value: 0 }, { stateId: 'switch', value: false });
    assert.deepEqual(lamp.writes, ['switch=false']);
});
