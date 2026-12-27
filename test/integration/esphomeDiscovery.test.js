'use strict';
// Finding ESPHome satellites: the mDNS search (fake multicast-dns fed with the records real devices send — the
// ThirdReality and an ESP32 answered like this in the LAN), asking a device what it is (fake device on a socket),
// and following a satellite to a new address by its MAC.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const {
    browseEsphome,
    discoverSatellites,
    movedDevices,
    parseTxt,
    probeEsphome,
    rowOf,
    voiceFeatures,
} = require('../../build/lib/voice/esphomeDiscovery');
const {
    encryptEsphomeRows,
    esphomeDeviceEnabled,
    normalizeMac,
    readEsphomeRows,
    withEnabledColumn,
} = require('../../build/lib/voice/esphome');
const { pb, encode, decode } = require('../../build/lib/voice/esphomeProto');

const SERVICE = '_esphomelib._tcp.local';
const txt = entries => entries.map(e => Buffer.from(e));

/** Announcement of the ThirdReality as it came from 192.168.1.195. */
const THIRD_REALITY = {
    ptr: { name: SERVICE, type: 'PTR', data: `3RSPK-A8E29151F889.${SERVICE}` },
    srv: {
        name: `3RSPK-A8E29151F889.${SERVICE}`,
        type: 'SRV',
        data: { target: '3RSPK-A8E29151F889.local', port: 6053 },
    },
    txt: {
        name: `3RSPK-A8E29151F889.${SERVICE}`,
        type: 'TXT',
        data: txt([
            'network=wifi',
            'platform=ThirdReality',
            'board=aarch64',
            'version=2025.9.0',
            'mac=a8:e2:91:51:f8:89',
        ]),
    },
    a: { name: '3RSPK-A8E29151F889.local', type: 'A', data: '192.168.1.195' },
};

/**
 * A fake multicast-dns: records every query; `answer(question)` decides what the network sends back for it.
 * `onQuery` runs after each query, e.g. to answer with a delay.
 */
function fakeMdns(answer) {
    const queries = [];
    let destroyed = false;
    const mdns = new EventEmitter();
    mdns.query = q => {
        queries.push(...q.questions.map(x => `${x.type} ${x.name}`));
        for (const question of q.questions) {
            for (const [response, from] of answer(question) || []) {
                setImmediate(() => !destroyed && mdns.emit('response', response, { address: from }));
            }
        }
    };
    mdns.destroy = () => {
        destroyed = true;
    };
    return { factory: () => mdns, queries, mdns, isDestroyed: () => destroyed };
}

test('parseTxt: key=value buffers, keys in lower case, values may hold = and commas', () => {
    assert.deepEqual(parseTxt(txt(['Friendly_Name=Küche, oben', 'x=a=b', 'flag', 'mac=a8e29151f889'])), {
        friendly_name: 'Küche, oben',
        x: 'a=b',
        mac: 'a8e29151f889',
    });
    assert.deepEqual(parseTxt('version=1'), { version: '1' });
    assert.deepEqual(parseTxt(undefined), {});
});

test('normalizeMac: with or without colons, any case; anything else is none', () => {
    assert.equal(normalizeMac('A8:E2:91:51:F8:89'), 'a8e29151f889');
    assert.equal(normalizeMac('a8e29151f889'), 'a8e29151f889');
    assert.equal(normalizeMac('a8-e2-91-51-f8-89'), 'a8e29151f889');
    assert.equal(normalizeMac('a8e291'), '');
    assert.equal(normalizeMac(undefined), '');
});

test('voiceFeatures: the flags of the ThirdReality (61)', () => {
    assert.deepEqual(voiceFeatures(61), ['voice', 'apiAudio', 'timers', 'announce', 'startConversation']);
    assert.deepEqual(voiceFeatures(0), []);
});

test('browse: a device that announces everything at once', async () => {
    const { factory, queries, isDestroyed } = fakeMdns(q =>
        q.type === 'PTR'
            ? [
                  [
                      {
                          answers: [THIRD_REALITY.ptr],
                          additionals: [THIRD_REALITY.srv, THIRD_REALITY.txt, THIRD_REALITY.a],
                      },
                      '192.168.1.195',
                  ],
              ]
            : [],
    );
    const devices = await browseEsphome({ mdns: factory, timeoutMs: 300 });
    assert.deepEqual(devices, [
        {
            name: '3RSPK-A8E29151F889',
            host: '3RSPK-A8E29151F889.local',
            address: '192.168.1.195',
            port: 6053,
            mac: 'a8e29151f889',
            friendlyName: '',
            version: '2025.9.0',
            platform: 'ThirdReality',
            board: 'aarch64',
            project: '',
            encryption: '',
        },
    ]);
    assert.deepEqual(queries, [`PTR ${SERVICE}`, `PTR ${SERVICE}`], 'asked twice, nothing was missing');
    assert.ok(isDestroyed(), 'the socket is closed after the search');
});

test('browse: what the first answer leaves out is asked for, once', async () => {
    const instance = `voice-pe.${SERVICE}`;
    const { factory, queries } = fakeMdns(q => {
        if (q.type === 'PTR') {
            return [[{ answers: [{ name: SERVICE, type: 'PTR', data: instance }] }, '10.0.0.7']];
        }
        if (q.type === 'SRV') {
            return [
                [
                    { answers: [{ name: instance, type: 'SRV', data: { target: 'voice-pe.local', port: 6053 } }] },
                    '10.0.0.7',
                ],
            ];
        }
        if (q.type === 'TXT') {
            const data = txt([
                'friendly_name=Voice PE',
                'mac=203233AABBCC',
                'api_encryption=Noise_NNpsk0_25519_ChaChaPoly_SHA256',
                'project_name=esphome.voice-assistant',
            ]);
            return [[{ answers: [{ name: instance, type: 'TXT', data }] }, '10.0.0.7']];
        }
        if (q.type === 'A') {
            return [[{ answers: [{ name: 'voice-pe.local', type: 'A', data: '10.0.0.8' }] }, '10.0.0.7']];
        }
        return [];
    });
    const [device] = await browseEsphome({ mdns: factory, timeoutMs: 300 });
    assert.equal(device.address, '10.0.0.8', 'the A record wins over the sender');
    assert.equal(device.friendlyName, 'Voice PE');
    assert.equal(device.mac, '203233aabbcc');
    assert.equal(device.encryption, 'required');
    assert.equal(device.project, 'esphome.voice-assistant');
    for (const q of [`SRV ${instance}`, `TXT ${instance}`, 'A voice-pe.local']) {
        assert.equal(queries.filter(x => x === q).length, 1, `${q} asked once: ${queries.join(', ')}`);
    }
});

test('browse: without an A record the sender is the address; other services and repeats are ignored', async () => {
    const reterminal = `reterminal.${SERVICE}`;
    const { factory } = fakeMdns(q =>
        q.type === 'PTR'
            ? [
                  [
                      {
                          answers: [{ name: SERVICE, type: 'PTR', data: reterminal }],
                          additionals: [
                              { name: reterminal, type: 'SRV', data: { target: 'reterminal.local', port: 6053 } },
                              {
                                  name: reterminal,
                                  type: 'TXT',
                                  data: txt(['api_encryption_supported=Noise_NNpsk0_25519_ChaChaPoly_SHA256']),
                              },
                          ],
                      },
                      '192.168.1.191',
                  ],
                  [
                      { answers: [{ name: '_http._tcp.local', type: 'PTR', data: 'printer._http._tcp.local' }] },
                      '192.168.1.50',
                  ],
                  [
                      { answers: [THIRD_REALITY.ptr, THIRD_REALITY.srv, THIRD_REALITY.txt, THIRD_REALITY.a] },
                      '192.168.1.195',
                  ],
              ]
            : [],
    );
    const devices = await browseEsphome({ mdns: factory, timeoutMs: 300 });
    assert.deepEqual(
        devices.map(d => [d.name, d.address, d.encryption]),
        [
            ['3RSPK-A8E29151F889', '192.168.1.195', ''],
            ['reterminal', '192.168.1.191', 'supported'],
        ],
    );
});

test('browse: mDNS that cannot be used is an error, not an empty list', async () => {
    const { factory, mdns } = fakeMdns(() => []);
    setTimeout(() => mdns.emit('error', new Error('bind EADDRINUSE 0.0.0.0:5353')), 20);
    await assert.rejects(browseEsphome({ mdns: factory, timeoutMs: 300 }), /EADDRINUSE/);
});

/**
 * A device that answers Hello and DeviceInfoRequest like the firmware. Records the names of the messages it gets.
 * `mode`: 'answer' | 'encrypted' (frame of the noise transport) | 'silent'.
 */
async function fakeDevice(t, mode = 'answer') {
    const received = [];
    const server = net.createServer(socket => {
        let rx = Buffer.alloc(0);
        socket.on('error', () => {});
        socket.on('data', data => {
            if (mode === 'encrypted') {
                socket.write(Buffer.from([1, 0, 0x13, 0x01]));
                return;
            }
            rx = Buffer.concat([rx, data]);
            const { frames, rest } = decode(rx);
            rx = rest;
            for (const frame of frames) {
                received.push(frame.name);
                if (mode !== 'answer') {
                    continue;
                }
                if (frame.name === 'HelloRequest') {
                    const hello = new pb.HelloResponse();
                    hello.setApiVersionMajor(1);
                    hello.setApiVersionMinor(10);
                    hello.setName('3RSPK-A8E29151F889');
                    socket.write(encode(hello));
                } else if (frame.name === 'DeviceInfoRequest') {
                    const info = new pb.DeviceInfoResponse();
                    info.setName('3RSPK-A8E29151F889');
                    info.setFriendlyName('Wohnzimmer');
                    info.setModel('Linux Voice Assistant');
                    info.setManufacturer('ThirdReality');
                    info.setMacAddress('A8:E2:91:51:F8:89');
                    info.setEsphomeVersion('2025.9.0');
                    info.setVoiceAssistantFeatureFlags(61);
                    socket.write(encode(info));
                }
            }
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return { port: server.address().port, received };
}

test('probe: the device info, and nothing subscribed', async t => {
    const device = await fakeDevice(t);
    const result = await probeEsphome('127.0.0.1', device.port, 2000);
    assert.deepEqual(result, {
        ok: true,
        info: {
            name: '3RSPK-A8E29151F889',
            friendlyName: 'Wohnzimmer',
            model: 'Linux Voice Assistant',
            manufacturer: 'ThirdReality',
            mac: 'a8e29151f889',
            version: '2025.9.0',
            voiceFlags: 61,
        },
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(device.received, ['HelloRequest', 'DeviceInfoRequest', 'DisconnectRequest']);
});

test('probe: an encrypted device, one that does not answer, and nobody at all', async t => {
    const encrypted = await fakeDevice(t, 'encrypted');
    assert.deepEqual(await probeEsphome('127.0.0.1', encrypted.port, 2000), {
        ok: false,
        error: 'encrypted',
        message: 'the API is encrypted',
    });

    const silent = await fakeDevice(t, 'silent');
    const quiet = await probeEsphome('127.0.0.1', silent.port, 300);
    assert.equal(quiet.error, 'timeout');

    const closed = net.createServer();
    await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
    const port = closed.address().port;
    await new Promise(resolve => closed.close(resolve));
    assert.equal((await probeEsphome('127.0.0.1', port, 2000)).error, 'unreachable');
});

const found = (name, address, extra = {}) => ({
    name,
    host: `${name}.local`,
    address,
    port: 6053,
    mac: '',
    friendlyName: '',
    version: '',
    platform: '',
    board: '',
    project: '',
    encryption: '',
    ...extra,
});

test('rowOf: by address, by host name, by the MAC of a satellite that connected once', () => {
    const device = found('kitchen', '10.0.0.5', { mac: 'aabbccddeeff' });
    assert.equal(rowOf([{ ip: '10.0.0.9' }, { ip: '10.0.0.5' }], device, []), 1);
    assert.equal(rowOf([{ ip: '10.0.0.5', port: 6054 }], device, []), -1, 'another port is another device');
    assert.equal(rowOf([{ ip: 'Kitchen.local' }], device, []), 0);
    assert.equal(rowOf([{ ip: 'kitchen' }], device, []), 0);
    assert.equal(rowOf([{ ip: '10.0.0.2' }], device, [{ address: '10.0.0.2', mac: 'aabbccddeeff' }]), 0);
    assert.equal(rowOf([{ ip: '10.0.0.2' }], device, []), -1);
});

test('discoverSatellites: asks only new, unencrypted devices; voice satellites first, the table last', async () => {
    const asked = [];
    const devices = await discoverSatellites({
        rows: [{ ip: '10.0.0.1' }],
        known: [],
        browse: async () => [
            found('in-table', '10.0.0.1'),
            found('switch', '10.0.0.2'),
            found('locked', '10.0.0.3', { encryption: 'required' }),
            found('speaker', '10.0.0.4'),
            found('gone', '10.0.0.5'),
        ],
        probe: async host => {
            asked.push(host);
            if (host === '10.0.0.5') {
                return { ok: false, error: 'timeout', message: 'no answer' };
            }
            const voice = host === '10.0.0.4';
            return {
                ok: true,
                info: {
                    name: voice ? 'speaker' : 'switch',
                    friendlyName: voice ? 'Speaker' : '',
                    model: 'm',
                    manufacturer: 'Espressif',
                    mac: 'aabbccddee0' + host.slice(-1),
                    version: '2026.11.0',
                    voiceFlags: voice ? 1 + 4 + 16 : 0,
                },
            };
        },
    });
    assert.deepEqual(asked.sort(), ['10.0.0.2', '10.0.0.4', '10.0.0.5']);
    assert.deepEqual(
        devices.map(d => [d.name, d.configured, d.voice, d.problem]),
        [
            ['speaker', false, true, ''],
            ['gone', false, null, 'timeout'],
            ['locked', false, null, 'encrypted'],
            ['switch', false, false, ''],
            ['in-table', true, null, ''],
        ],
    );
    const speaker = devices[0];
    assert.equal(speaker.friendlyName, 'Speaker', 'from the device info when the announcement has none');
    assert.equal(speaker.mac, 'aabbccddee04');
    assert.deepEqual(speaker.features, ['voice', 'apiAudio', 'announce']);
});

test('movedDevices: an offline row follows its MAC to a new address', () => {
    const rows = [{ ip: '192.168.1.195', room: 'Wohnzimmer' }, { ip: '192.168.1.20' }, { ip: 'kitchen.local' }];
    const known = [
        { address: '192.168.1.195', mac: 'a8e29151f889' },
        { address: '192.168.1.20', mac: '111111111111' },
        { address: 'kitchen.local', mac: '222222222222' },
    ];
    const now = [
        found('3RSPK', '192.168.1.207', { mac: 'a8e29151f889' }),
        found('other', '192.168.1.20', { mac: '111111111111' }),
        found('kitchen', '192.168.1.30', { mac: '222222222222' }),
    ];
    const offline = () => true;
    assert.deepEqual(movedDevices(rows, known, now, offline), [
        { index: 0, from: '192.168.1.195', ip: '192.168.1.207', port: 6053 },
    ]);

    assert.deepEqual(
        movedDevices(rows, known, now, a => a !== '192.168.1.195'),
        [],
        'online: nothing to follow',
    );
    assert.deepEqual(movedDevices(rows, [], now, offline), [], 'no MAC known: nothing to look for');
    assert.deepEqual(
        movedDevices([rows[0], { ip: '192.168.1.207' }], known, now, offline),
        [],
        'the new address is another row',
    );
    assert.deepEqual(
        movedDevices(rows, known, [...now, found('twin', '192.168.1.99', { mac: 'a8e29151f889' })], offline),
        [],
        'the MAC answers twice: no guessing',
    );
    assert.deepEqual(
        movedDevices(
            [{ ip: '192.168.1.195', port: '6053' }],
            known,
            [found('3RSPK', '192.168.1.195', { mac: 'a8e29151f889', port: 6054 })],
            offline,
        ),
        [{ index: 0, from: '192.168.1.195', ip: '192.168.1.195', port: 6054 }],
        'another port counts as another address',
    );
    assert.deepEqual(
        movedDevices([{ ...rows[0], enabled: false }, rows[1]], known, now, offline),
        [],
        'a row switched off is offline on purpose',
    );
});

test('esphomeDeviceEnabled: missing = on, only false (also as text) is off', () => {
    assert.equal(esphomeDeviceEnabled({}), true);
    assert.equal(esphomeDeviceEnabled({ enabled: true }), true);
    assert.equal(esphomeDeviceEnabled({ enabled: null }), true);
    assert.equal(esphomeDeviceEnabled({ enabled: false }), false);
    assert.equal(esphomeDeviceEnabled({ enabled: 'false' }), false);
});

test('withEnabledColumn: rows from before the checkbox are switched on, once', () => {
    const rows = [
        { ip: '192.168.1.195', room: 'Salon' },
        { ip: '192.168.1.20', enabled: false },
    ];
    assert.deepEqual(withEnabledColumn(rows), [
        { ip: '192.168.1.195', room: 'Salon', enabled: true },
        { ip: '192.168.1.20', enabled: false },
    ]);
    assert.equal(rows[0].enabled, undefined, 'the config itself is not changed');
    assert.equal(withEnabledColumn(withEnabledColumn(rows)), null, 'nothing left to do: no restart');
    assert.equal(withEnabledColumn([]), null);
    assert.equal(withEnabledColumn(undefined), null);
});

/** Like js-controller with a secret of today: marked values. */
const AES = {
    encrypt: value => `$/aes-192-cbc:00:${Buffer.from(value).toString('hex')}`,
    decrypt: value =>
        value.startsWith('$/aes-192-cbc:') ? Buffer.from(value.split(':')[2], 'hex').toString() : `garbage ${value}`,
};
/** Like js-controller with an old secret: XOR without a mark. */
const xor = value =>
    [...value].map((c, i) => String.fromCharCode('Zgfr56gFe87jJOM'.charCodeAt(i % 15) ^ c.charCodeAt(0))).join('');
const LEGACY = { encrypt: xor, decrypt: xor };
const KEY = Buffer.alloc(32, 7).toString('base64');

for (const [name, codec] of Object.entries({ AES, LEGACY })) {
    test(`secrets of the ESPHome table (${name}): plain text is found, encrypted once and read back`, () => {
        const stored = [{ ip: '192.168.1.195', encryptionKey: KEY, password: '' }, { ip: '192.168.1.20' }, null];
        const first = readEsphomeRows(stored, codec);
        assert.equal(first.plain, true);
        assert.deepEqual(first.rows, stored, 'plain text is taken as it is');

        const encrypted = encryptEsphomeRows(first.rows, codec);
        assert.notEqual(encrypted[0].encryptionKey, KEY);
        assert.equal(encrypted[0].password, '', 'an empty column stays empty');
        assert.equal(stored[0].encryptionKey, KEY, 'the rows given are not changed');

        const second = readEsphomeRows(encrypted, codec);
        assert.equal(second.plain, false, 'nothing left to do: no restart');
        assert.deepEqual(second.rows, stored);
    });
}

test('secrets of the ESPHome table: an old admin adds a plain row to encrypted ones', () => {
    const rows = [
        { ip: 'a', encryptionKey: AES.encrypt(KEY) },
        { ip: 'b', password: 'secret' },
    ];
    assert.deepEqual(readEsphomeRows(rows, AES), {
        rows: [
            { ip: 'a', encryptionKey: KEY },
            { ip: 'b', password: 'secret' },
        ],
        plain: true,
    });
    assert.deepEqual(readEsphomeRows(undefined, AES), { rows: [], plain: false });
});
