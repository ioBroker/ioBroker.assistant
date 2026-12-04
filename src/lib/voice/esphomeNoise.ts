/**
 * ESPHome native-API wire codec with Noise encryption — the transport for devices that have an
 * `api: encryption: key:` (e.g. the TECHO5 firmware). The plain-text twin is `esphomeProto.ts`; both share
 * its message registry, and unknown ids are skipped by their length here too.
 *
 * Protocol (checked against aioesphomeapi `_frame_helper/noise.py` and ESPHome `api_frame_helper_noise.cpp`):
 * `Noise_NNpsk0_25519_ChaChaPoly_SHA256`, prologue `"NoiseAPIInit\0\0"`, PSK = the base64-decoded key.
 *
 *   outer frame          `0x01 | uint16 BE length | data`
 *   client               empty frame (ClientHello), then `0x00 | Noise message 1` (psk, e)
 *   device               ServerHello: `0x01` (chosen protocol), then name and MAC, both null-terminated
 *   device               `0x00 | Noise message 2` (e, ee) — or a non-zero byte and an error text
 *   afterwards, encrypted `uint16 BE message id | uint16 BE payload length | protobuf`
 *
 * Everything runs on `node:crypto` (X25519, ChaCha20-Poly1305, HMAC-SHA256). The `noise-c.wasm` that
 * `@2colors/esphome-native-api` brings along is not used: it is an asynchronously loaded WASM module for the
 * package's own `FrameHelper`, which this adapter avoids for the reasons given in `esphomeProto.ts`.
 */
import * as crypto from 'node:crypto';
import { decodeMessage, messageIdOf, type DecodedFrame, type PbMessage } from './esphomeProto';

const PROTOCOL_NAME = 'Noise_NNpsk0_25519_ChaChaPoly_SHA256';
const PROLOGUE = Buffer.from('NoiseAPIInit\x00\x00', 'latin1');
const KEY_LENGTH = 32;
const TAG_LENGTH = 16;
const EMPTY = Buffer.alloc(0);

/**
 * Decode the key as ESPHome shows it (base64 of 32 bytes, 44 characters). Throws a message meant for the log
 * on anything else.
 */
export function parseNoiseKey(key: string): Buffer {
    const text = key.trim();
    const psk = /^[A-Za-z0-9+/]+={0,2}$/.test(text) ? Buffer.from(text, 'base64') : EMPTY;
    if (psk.length !== KEY_LENGTH) {
        throw new Error(
            'the encryption key must be the base64 key of the device (44 characters, as in its YAML `api: encryption: key:`)',
        );
    }
    return psk;
}

// ── primitives ──────────────────────────────────────────────────────────────────────────────────────

/** What `createCipheriv`/`createDecipheriv` return for ChaCha20-Poly1305 — older `@types/node` lack that overload. */
interface Aead {
    setAAD(ad: Uint8Array, options: { plaintextLength: number }): unknown;
    setAuthTag(tag: Uint8Array): unknown;
    getAuthTag(): Buffer;
    update(data: Uint8Array): Buffer;
    final(): Buffer;
}
type AeadFactory = (algorithm: string, key: Uint8Array, iv: Uint8Array, options: { authTagLength: number }) => Aead;
const createCipher = crypto.createCipheriv as unknown as AeadFactory;
const createDecipher = crypto.createDecipheriv as unknown as AeadFactory;

function sha256(...parts: Uint8Array[]): Buffer {
    const hash = crypto.createHash('sha256');
    parts.forEach(p => hash.update(p));
    return hash.digest();
}

function hmac(key: Uint8Array, ...parts: Uint8Array[]): Buffer {
    const mac = crypto.createHmac('sha256', key);
    parts.forEach(p => mac.update(p));
    return mac.digest();
}

/** Noise `HKDF(chaining_key, input_key_material, num_outputs)`. */
function hkdf(ck: Uint8Array, ikm: Uint8Array, outputs: number): Buffer[] {
    const temp = hmac(ck, ikm);
    const out: Buffer[] = [];
    let previous: Buffer = EMPTY;
    for (let i = 1; i <= outputs; i++) {
        previous = hmac(temp, previous, Buffer.from([i]));
        out.push(previous);
    }
    return out;
}

/** ChaChaPoly nonce: 4 zero bytes, then the 64-bit counter little-endian. */
function nonce(n: number): Buffer {
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64LE(BigInt(n), 4);
    return iv;
}

function seal(key: Uint8Array, n: number, ad: Uint8Array, plaintext: Uint8Array): Buffer {
    const cipher = createCipher('chacha20-poly1305', key, nonce(n), { authTagLength: TAG_LENGTH });
    cipher.setAAD(ad, { plaintextLength: plaintext.length });
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

/** Throws when the tag does not match: wrong key, or a corrupted frame. */
function open(key: Uint8Array, n: number, ad: Uint8Array, ciphertext: Uint8Array): Buffer {
    if (ciphertext.length < TAG_LENGTH) {
        throw new Error('encrypted data shorter than its tag');
    }
    const body = ciphertext.subarray(0, ciphertext.length - TAG_LENGTH);
    const decipher = createDecipher('chacha20-poly1305', key, nonce(n), { authTagLength: TAG_LENGTH });
    decipher.setAAD(ad, { plaintextLength: body.length });
    decipher.setAuthTag(ciphertext.subarray(body.length));
    return Buffer.concat([decipher.update(body), decipher.final()]);
}

function x25519(privateKey: crypto.KeyObject, peer: Buffer): Buffer {
    const publicKey = crypto.createPublicKey({
        key: { kty: 'OKP', crv: 'X25519', x: peer.toString('base64url') },
        format: 'jwk',
    });
    return crypto.diffieHellman({ privateKey, publicKey });
}

/** Noise `SymmetricState` with its `CipherState` folded in. */
class SymmetricState {
    // The protocol name is longer than the hash, so it starts as its hash.
    h = sha256(Buffer.from(PROTOCOL_NAME, 'latin1'));
    ck = this.h;
    private k: Buffer | null = null;
    private n = 0;

    mixHash(data: Uint8Array): void {
        this.h = sha256(this.h, data);
    }

    mixKey(ikm: Uint8Array): void {
        [this.ck, this.k] = hkdf(this.ck, ikm, 2);
        this.n = 0;
    }

    mixKeyAndHash(ikm: Uint8Array): void {
        const [ck, h, k] = hkdf(this.ck, ikm, 3);
        this.ck = ck;
        this.mixHash(h);
        this.k = k;
        this.n = 0;
    }

    encryptAndHash(plaintext: Uint8Array): Buffer {
        const ciphertext = this.k ? seal(this.k, this.n++, this.h, plaintext) : Buffer.from(plaintext);
        this.mixHash(ciphertext);
        return ciphertext;
    }

    decryptAndHash(ciphertext: Uint8Array): Buffer {
        const plaintext = this.k ? open(this.k, this.n++, this.h, ciphertext) : Buffer.from(ciphertext);
        this.mixHash(ciphertext);
        return plaintext;
    }

    /** The two transport keys: initiator → responder, responder → initiator. */
    split(): Buffer[] {
        return hkdf(this.ck, EMPTY, 2);
    }
}

function frame(data: Uint8Array): Buffer {
    if (data.length > 0xffff) {
        throw new Error(`noise frame too large (${data.length} bytes)`);
    }
    return Buffer.concat([Buffer.from([1, data.length >> 8, data.length & 0xff]), data]);
}

// ── client ──────────────────────────────────────────────────────────────────────────────────────────

/** One encrypted connection, from the handshake on. Make a new one for every TCP connection. */
export class NoiseClient {
    /** Device name and MAC from the ServerHello ('' until it arrived, or if the device sends none). */
    serverName = '';
    serverMac = '';

    private phase: 'start' | 'hello' | 'handshake' | 'ready' = 'start';
    private readonly state = new SymmetricState();
    private readonly ephemeral = crypto.generateKeyPairSync('x25519');
    private sendKey: Buffer = EMPTY;
    private receiveKey: Buffer = EMPTY;
    private sendN = 0;
    private receiveN = 0;

    constructor(private readonly psk: Buffer) {
        if (psk.length !== KEY_LENGTH) {
            throw new Error(`noise key must have ${KEY_LENGTH} bytes, not ${psk.length}`);
        }
        this.state.mixHash(PROLOGUE);
    }

    get ready(): boolean {
        return this.phase === 'ready';
    }

    /** The first bytes to send after connecting: the empty ClientHello and Noise message 1 (`psk, e`). */
    start(): Buffer {
        if (this.phase !== 'start') {
            throw new Error('noise handshake already started');
        }
        const publicKey = Buffer.from(this.ephemeral.publicKey.export({ format: 'jwk' }).x as string, 'base64url');
        this.state.mixKeyAndHash(this.psk);
        this.state.mixHash(publicKey);
        this.state.mixKey(publicKey); // psk patterns mix every `e` into the key as well
        const message = Buffer.concat([publicKey, this.state.encryptAndHash(EMPTY)]);
        this.phase = 'hello';
        return Buffer.concat([frame(EMPTY), frame(Buffer.concat([Buffer.from([0]), message]))]);
    }

    /** Serialise one protobuf message into an encrypted frame. Throws before the handshake is done. */
    encode(message: PbMessage): Buffer {
        if (this.phase !== 'ready') {
            throw new Error('noise handshake not finished');
        }
        const id = messageIdOf(message);
        const payload = message.serializeBinary();
        const plain = Buffer.alloc(4 + payload.length);
        plain.writeUInt16BE(id, 0);
        plain.writeUInt16BE(payload.length, 2);
        plain.set(payload, 4);
        return frame(seal(this.sendKey, this.sendN++, EMPTY, plain));
    }

    /**
     * Pull every complete frame out of `buffer`, like `esphomeProto.decode`. `handshakeDone` is true for the call
     * that finished the handshake: from then on the API messages (Hello, …) may be sent. Throws on a handshake
     * the device rejected, with a message meant for the log.
     */
    decode(buffer: Buffer): { frames: DecodedFrame[]; rest: Buffer; handshakeDone: boolean } {
        const frames: DecodedFrame[] = [];
        let handshakeDone = false;
        let offset = 0;

        while (offset + 3 <= buffer.length) {
            if (buffer[offset] !== 1) {
                throw new Error(
                    buffer[offset] === 0
                        ? 'device uses the plain-text ESPHome API; remove the encryption key from the ESPHome device table'
                        : `bad frame preamble 0x${buffer[offset].toString(16)}`,
                );
            }
            const end = offset + 3 + buffer.readUInt16BE(offset + 1);
            if (end > buffer.length) {
                break; // frame not fully received yet
            }
            const data = buffer.subarray(offset + 3, end);
            offset = end;

            if (this.phase === 'hello') {
                this.onServerHello(data);
            } else if (this.phase === 'handshake') {
                this.onHandshake(data);
                handshakeDone = true;
            } else if (this.phase === 'ready') {
                frames.push(this.decrypt(data));
            } else {
                throw new Error('data from the device before the noise handshake started');
            }
        }

        return { frames, rest: buffer.subarray(offset), handshakeDone };
    }

    private onServerHello(data: Buffer): void {
        if (data[0] !== 1) {
            throw new Error(`device chose an unknown noise protocol 0x${(data[0] ?? 0).toString(16)}`);
        }
        const [name = '', mac = ''] = data.subarray(1).toString('utf8').split('\0');
        this.serverName = name;
        this.serverMac = mac;
        this.phase = 'handshake';
    }

    private onHandshake(data: Buffer): void {
        if (data[0] !== 0) {
            const reason = data.subarray(1).toString('utf8').replace(/\0+$/, '') || 'no reason given';
            throw new Error(
                /MAC failure/i.test(reason)
                    ? `the device rejected the encryption key (${reason}) — check the key in the ESPHome device table`
                    : `noise handshake failed: ${reason}`,
            );
        }
        const message = data.subarray(1);
        if (message.length < KEY_LENGTH + TAG_LENGTH) {
            throw new Error('noise handshake reply is too short');
        }
        const remoteEphemeral = message.subarray(0, KEY_LENGTH);
        try {
            this.state.mixHash(remoteEphemeral);
            this.state.mixKey(remoteEphemeral);
            this.state.mixKey(x25519(this.ephemeral.privateKey, remoteEphemeral));
            this.state.decryptAndHash(message.subarray(KEY_LENGTH));
        } catch {
            throw new Error('the encryption key does not match the device — check the key in the ESPHome device table');
        }
        [this.sendKey, this.receiveKey] = this.state.split();
        this.phase = 'ready';
    }

    private decrypt(data: Buffer): DecodedFrame {
        let plain: Buffer;
        try {
            plain = open(this.receiveKey, this.receiveN++, EMPTY, data);
        } catch {
            throw new Error('cannot decrypt a frame from the device');
        }
        if (plain.length < 4) {
            throw new Error('encrypted frame too short');
        }
        const length = plain.readUInt16BE(2);
        return decodeMessage(plain.readUInt16BE(0), plain.subarray(4, 4 + length));
    }
}
