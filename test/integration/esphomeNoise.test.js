'use strict';
// Integration test: the encrypted (Noise) ESPHome API — key parsing, framing, and the handshake against a
// device simulated with plain node:crypto (HKDF from `crypto.hkdfSync`, not the adapter's own helper).
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const crypto = require('node:crypto');
const { pb } = require('../../build/lib/voice/esphomeProto.js');
const { NoiseClient, parseNoiseKey } = require('../../build/lib/voice/esphomeNoise.js');
const { EsphomeSatellites } = require('../../build/lib/voice/esphome.js');
const { MediaServer } = require('../../build/lib/voice/mediaServer.js');

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

const PSK = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 1) & 0xff));
const KEY = PSK.toString('base64');
const OTHER_PSK = Buffer.alloc(32, 0x42);

// ── a minimal device: the responder side of Noise_NNpsk0_25519_ChaChaPoly_SHA256 ───────────────

const sha256 = (...parts) => parts.reduce((h, p) => h.update(p), crypto.createHash('sha256')).digest();

/** Noise HKDF is RFC 5869 with the chaining key as salt and an empty info. */
function hkdf(ck, ikm, outputs) {
    const out = Buffer.from(crypto.hkdfSync('sha256', ikm, ck, Buffer.alloc(0), 32 * outputs));
    return Array.from({ length: outputs }, (_, i) => out.subarray(32 * i, 32 * (i + 1)));
}

function nonce(n) {
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64LE(BigInt(n), 4);
    return iv;
}

function seal(key, n, ad, plaintext) {
    const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonce(n), { authTagLength: 16 });
    cipher.setAAD(ad, { plaintextLength: plaintext.length });
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function open(key, n, ad, ciphertext) {
    const body = ciphertext.subarray(0, ciphertext.length - 16);
    const decipher = crypto.createDecipheriv('chacha20-poly1305', key, nonce(n), { authTagLength: 16 });
    decipher.setAAD(ad, { plaintextLength: body.length });
    decipher.setAuthTag(ciphertext.subarray(body.length));
    return Buffer.concat([decipher.update(body), decipher.final()]);
}

const rawPublic = keyPair => Buffer.from(keyPair.publicKey.export({ format: 'jwk' }).x, 'base64url');

function frame(data) {
    return Buffer.concat([Buffer.from([1, data.length >> 8, data.length & 0xff]), data]);
}

/** Split complete outer frames off `buffer`. */
function frames(buffer) {
    const out = [];
    let offset = 0;
    while (offset + 3 <= buffer.length) {
        const end = offset + 3 + buffer.readUInt16BE(offset + 1);
        if (end > buffer.length) {
            break;
        }
        out.push(buffer.subarray(offset + 3, end));
        offset = end;
    }
    return { out, rest: buffer.subarray(offset) };
}

/**
 * Answer the client's handshake message like the ESPHome firmware: ServerHello, then message 2 (`e, ee`) — or the
 * error frame the firmware sends when message 1 does not decrypt with its key.
 */
function respond(psk, handshake, name = 'techo5-dot', mac = 'AA:BB:CC:DD:EE:FF') {
    assert.equal(handshake[0], 0, 'the handshake frame starts with 0x00');
    const message = handshake.subarray(1);
    let h = sha256(Buffer.from('Noise_NNpsk0_25519_ChaChaPoly_SHA256'));
    let ck = h;
    let k;
    const mixHash = data => (h = sha256(h, data));
    const mixKey = ikm => ([ck, k] = hkdf(ck, ikm, 2));
    mixHash(Buffer.from('NoiseAPIInit\0\0', 'latin1'));
    const [ck1, temp, k1] = hkdf(ck, psk, 3);
    ck = ck1;
    mixHash(temp);
    k = k1;

    const hello = frame(Buffer.concat([Buffer.from([1]), Buffer.from(`${name}\0${mac}\0`)]));
    const remote = message.subarray(0, 32);
    mixHash(remote);
    mixKey(remote);
    const tag = message.subarray(32);
    try {
        open(k, 0, h, tag);
    } catch {
        return { reply: Buffer.concat([hello, frame(Buffer.from('\x01Handshake MAC failure'))]) };
    }
    mixHash(tag);

    const e = crypto.generateKeyPairSync('x25519');
    const ePub = rawPublic(e);
    mixHash(ePub);
    mixKey(ePub);
    const peer = crypto.createPublicKey({
        key: { kty: 'OKP', crv: 'X25519', x: remote.toString('base64url') },
        format: 'jwk',
    });
    mixKey(crypto.diffieHellman({ privateKey: e.privateKey, publicKey: peer }));
    const reply2 = seal(k, 0, h, Buffer.alloc(0));
    mixHash(reply2);
    const [toServer, toClient] = hkdf(ck, Buffer.alloc(0), 2);

    let rxN = 0;
    let txN = 0;
    return {
        reply: Buffer.concat([hello, frame(Buffer.concat([Buffer.from([0]), ePub, reply2]))]),
        /** One encrypted frame (without the outer header) → { id, payload } */
        read: data => {
            const plain = open(toServer, rxN++, Buffer.alloc(0), data);
            return { id: plain.readUInt16BE(0), payload: plain.subarray(4, 4 + plain.readUInt16BE(2)) };
        },
        write: (id, payload) => {
            const plain = Buffer.alloc(4 + payload.length);
            plain.writeUInt16BE(id, 0);
            plain.writeUInt16BE(payload.length, 2);
            Buffer.from(payload).copy(plain, 4);
            return frame(seal(toClient, txN++, Buffer.alloc(0), plain));
        },
    };
}

/** The client's opening bytes, split into ClientHello and handshake frame. */
function opening(client) {
    const { out, rest } = frames(client.start());
    assert.equal(rest.length, 0);
    assert.equal(out.length, 2);
    assert.equal(out[0].length, 0, 'ClientHello is an empty frame');
    return out[1];
}

// ── key parsing ─────────────────────────────────────────────────────────────

test('the key is the 32-byte base64 key from the device YAML', () => {
    assert.deepEqual(parseNoiseKey(` ${KEY} `), PSK);
    assert.throws(() => parseNoiseKey(Buffer.alloc(16).toString('base64')), /44 characters/);
    assert.throws(() => parseNoiseKey(Buffer.alloc(33).toString('base64')), /44 characters/);
    assert.throws(() => parseNoiseKey('not a key at all, just some words'), /44 characters/);
    assert.throws(() => new NoiseClient(Buffer.alloc(31)), /32 bytes/);
});

// ── handshake and framing ───────────────────────────────────────────────────

test('handshake with the right key, then messages both ways', () => {
    const client = new NoiseClient(PSK);
    const device = respond(PSK, opening(client));
    assert.throws(() => client.encode(new pb.PingRequest()), /handshake not finished/);

    // Handed over in two pieces: a frame split in the middle waits for the rest.
    const first = client.decode(device.reply.subarray(0, 10));
    assert.equal(first.handshakeDone, false);
    const second = client.decode(Buffer.concat([first.rest, device.reply.subarray(10)]));
    assert.equal(second.handshakeDone, true);
    assert.equal(second.rest.length, 0);
    assert.equal(client.ready, true);
    assert.equal(client.serverName, 'techo5-dot');
    assert.equal(client.serverMac, 'AA:BB:CC:DD:EE:FF');

    const hello = new pb.HelloRequest();
    hello.setClientInfo('ioBroker.assistant');
    for (let i = 0; i < 3; i++) {
        // several frames: each one with the next nonce
        const { out } = frames(client.encode(hello));
        const { id, payload } = device.read(out[0]);
        assert.equal(id, 1, 'HelloRequest has id 1');
        assert.equal(pb.HelloRequest.deserializeBinary(payload).getClientInfo(), 'ioBroker.assistant');
    }

    const info = new pb.DeviceInfoResponse();
    info.setName('techo5-dot');
    const unknown = device.write(250, Buffer.from([1, 2, 3]));
    const known = device.write(10, info.serializeBinary());
    const { frames: decoded, rest } = client.decode(Buffer.concat([unknown, known]));
    assert.equal(rest.length, 0);
    assert.equal(decoded.length, 2);
    assert.equal(decoded[0].name, null, 'an unknown id is skipped, not fatal');
    assert.equal(decoded[1].name, 'DeviceInfoResponse');
    assert.equal(decoded[1].message.getName(), 'techo5-dot');
});

test('a wrong key is reported as such', () => {
    const client = new NoiseClient(OTHER_PSK);
    const device = respond(PSK, opening(client));
    assert.throws(() => client.decode(device.reply), /rejected the encryption key \(Handshake MAC failure\)/);
});

test('a device without encryption is reported when a key is configured', () => {
    const client = new NoiseClient(PSK);
    opening(client);
    assert.throws(() => client.decode(Buffer.from('\x00Bad indicator byte', 'latin1')), /plain-text/);
});

test('a tampered frame after the handshake does not pass', () => {
    const client = new NoiseClient(PSK);
    const device = respond(PSK, opening(client));
    client.decode(device.reply);
    const ping = device.write(7, Buffer.alloc(0));
    ping[ping.length - 1] ^= 1;
    assert.throws(() => client.decode(ping), /cannot decrypt/);
});

// ── the satellite connection ────────────────────────────────────────────────

/** An encrypted device on loopback that answers Hello and DeviceInfo and records every message id. */
function noiseDevice(psk) {
    const seen = { ids: [], connections: 0 };
    const server = net.createServer(socket => {
        seen.connections++;
        let buf = Buffer.alloc(0);
        let session = null;
        socket.on('data', data => {
            buf = Buffer.concat([buf, data]);
            const { out, rest } = frames(buf);
            buf = rest;
            for (const data of out) {
                if (!session) {
                    if (data.length === 0) {
                        continue; // ClientHello
                    }
                    session = respond(psk, data);
                    socket.write(session.reply);
                    if (!session.read) {
                        socket.end();
                    }
                    continue;
                }
                const { id } = session.read(data);
                seen.ids.push(id);
                if (id === 1) {
                    const hello = new pb.HelloResponse();
                    hello.setApiVersionMajor(1);
                    hello.setApiVersionMinor(10);
                    socket.write(session.write(2, hello.serializeBinary()));
                } else if (id === 9) {
                    const info = new pb.DeviceInfoResponse();
                    info.setName('techo5-dot');
                    info.setModel('Echo Dot 2');
                    socket.write(session.write(10, info.serializeBinary()));
                }
            }
        });
        socket.on('error', () => {});
    });
    seen.listen = () => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    seen.close = () => new Promise(resolve => server.close(() => resolve()));
    return seen;
}

function satellitesFor(port, key, log, statuses, extra = {}) {
    const media = new MediaServer({ port: 0, log: silentLog });
    const satellites = new EsphomeSatellites({
        devices: [{ ip: '127.0.0.1', port, room: 'Küche', encryptionKey: key, password: extra.password || '' }],
        handshakeTimeoutMs: extra.handshakeTimeoutMs,
        language: 'de',
        stt: { transcribe: async () => '' },
        tts: { synthesize: async () => ({ pcm: Buffer.alloc(3200), sampleRate: 16000 }) },
        answer: async () => 'Ok',
        media,
        silenceMs: 300,
        log,
        onStatus: (_device, _room, status) => statuses.push(status),
        expectsFollowUp: () => false,
    });
    return { media, satellites };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a satellite with an encryption key comes online over the encrypted API', async t => {
    const device = noiseDevice(PSK);
    const port = await device.listen();
    const statuses = [];
    const { media, satellites } = satellitesFor(port, KEY, silentLog, statuses);
    await media.start();
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await sleep(500);

    assert.deepEqual(satellites.devices(), ['techo5-dot']);
    assert.ok(statuses.includes('idle'));
    assert.equal(device.ids[0], 1, 'HelloRequest comes first, after the handshake');
    assert.ok(device.ids.includes(9), 'DeviceInfoRequest was sent');
    assert.ok(!device.ids.includes(3), 'no AuthenticationRequest without a password');
});

test('a configured password goes over the encrypted API too (ESPHome before 2026.1)', async t => {
    const device = noiseDevice(PSK);
    const port = await device.listen();
    const { media, satellites } = satellitesFor(port, KEY, silentLog, [], { password: 'secret' });
    await media.start();
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await sleep(500);

    assert.deepEqual(satellites.devices(), ['techo5-dot']);
    assert.deepEqual(device.ids.slice(0, 2), [1, 3], 'HelloRequest, then AuthenticationRequest');
});

test('a device that never answers the handshake is dropped, with one warning', async t => {
    const sockets = { opened: 0, closed: 0 };
    const server = net.createServer(socket => {
        sockets.opened++;
        socket.resume(); // read (and drop) the client's hello, or the end of the stream is never noticed
        socket.on('close', () => sockets.closed++);
        socket.on('error', () => {});
    });
    const port = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    const logged = { warn: [], error: [] };
    const log = { ...silentLog, warn: m => logged.warn.push(m), error: m => logged.error.push(m) };
    const statuses = [];
    const { media, satellites } = satellitesFor(port, KEY, log, statuses, { handshakeTimeoutMs: 300 });
    await media.start();
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await new Promise(resolve => server.close(() => resolve()));
    });

    await satellites.start();
    await sleep(150);
    assert.equal(sockets.opened, 1);
    assert.equal(sockets.closed, 0, 'still waiting for the device');
    await sleep(400);

    assert.equal(sockets.closed, 1, 'the silent connection was closed');
    assert.deepEqual(satellites.devices(), []);
    assert.equal(logged.error.length, 0, logged.error.join('\n'));
    assert.equal(logged.warn.length, 1, logged.warn.join('\n'));
    assert.match(logged.warn[0], /no answer to the encrypted handshake/);
});

test('a device that answers in time is not dropped by the handshake timeout', async t => {
    const device = noiseDevice(PSK);
    const port = await device.listen();
    const { media, satellites } = satellitesFor(port, KEY, silentLog, [], { handshakeTimeoutMs: 300 });
    await media.start();
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await sleep(700);

    assert.deepEqual(satellites.devices(), ['techo5-dot']);
    assert.equal(device.connections, 1, 'one connection, no reconnect');
});

test('a wrong key is one clear warning, not an error', async t => {
    const device = noiseDevice(OTHER_PSK);
    const port = await device.listen();
    const logged = { warn: [], error: [] };
    const log = { ...silentLog, warn: m => logged.warn.push(m), error: m => logged.error.push(m) };
    const { media, satellites } = satellitesFor(port, KEY, log, []);
    await media.start();
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await sleep(500);

    assert.deepEqual(satellites.devices(), []);
    assert.equal(logged.error.length, 0, logged.error.join('\n'));
    assert.equal(logged.warn.length, 1, logged.warn.join('\n'));
    assert.match(logged.warn[0], /rejected the encryption key/);
});

test('a key of the wrong length is reported and nothing is dialled', async t => {
    const device = noiseDevice(PSK);
    const port = await device.listen();
    const logged = { error: [] };
    const log = { ...silentLog, error: m => logged.error.push(m) };
    const { media, satellites } = satellitesFor(port, 'c2hvcnQ=', log, []);
    await media.start();
    t.after(async () => {
        await satellites.stop();
        await media.stop();
        await device.close();
    });

    await satellites.start();
    await sleep(200);

    assert.equal(device.connections, 0);
    assert.equal(logged.error.length, 1);
    assert.match(logged.error[0], /44 characters/);
});
