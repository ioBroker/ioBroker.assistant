/**
 * A small FLAC encoder for the spoken replies of ESPHome satellites.
 *
 * Since ESPHome 2026.10 the media player of a satellite is built only with the decoders its own pipelines use —
 * typically FLAC (what Home Assistant transcodes to) and MP3 (the wake sound). A WAV reply then does not play at
 * all. FLAC can be written without a codec library. Each subframe takes the smallest of CONSTANT, VERBATIM, the
 * FIXED predictors of order 0–4 and LPC up to order {@link MAX_LPC_ORDER} (Tukey window, Levinson-Durbin, like
 * libFLAC), all with a partitioned Rice residual; stereo also tries left/side. Speech — above all speech resampled
 * up to 48 kHz, which leaves the top half of the spectrum empty — shrinks to a third or less of the WAV. That matters: a satellite downloads a reply while it plays it, and over a weak Wi-Fi link an
 * uncompressed 48 kHz reply (96 kB per second) arrives slower than it plays, so it stalls or breaks off.
 *
 * Layout (https://www.rfc-editor.org/rfc/rfc9639): `fLaC`, one STREAMINFO block, then frames of up to
 * {@link BLOCK_SIZE} samples per channel, each with header + CRC-8, one subframe per channel, and a CRC-16.
 */
import { createHash } from 'node:crypto';

/** Samples per channel in one frame — the common libFLAC default. */
const BLOCK_SIZE = 4096;
/** FLAC forbids blocks below 16 samples (except as the last one); a shorter clip is padded with silence. */
const MIN_BLOCK = 16;
/** The highest order of the FIXED predictors FLAC defines. */
const MAX_FIXED_ORDER = 4;
/** Partitions of a Rice residual: 2^order of them, at least 16 samples each in a full block. */
const MAX_PARTITION_ORDER = 8;
/** LPC orders tried: speech resampled to 48 kHz gains up to about this order, beyond it only time is lost. */
const MAX_LPC_ORDER = 12;
const LPC_ORDERS = [2, 4, 6, 8, 10, 12];
/**
 * Bits per quantized LPC coefficient. libFLAC's rule bps + precision + log2(order) ≤ 32 keeps the decoder's dot
 * product in 32 bits (micro-flac on the ESP checks that and takes 64 bits otherwise).
 */
const LPC_PRECISION = 12;
/** Rice parameters fit in 4 bits; 15 is the escape code, not used here. */
const MAX_RICE_PARAMETER = 14;

/** Frame-header sample-rate codes (RFC 9639 9.1.2). Others are written out after the header. */
const RATE_CODES: Record<number, number> = {
    88200: 1,
    176400: 2,
    192000: 3,
    8000: 4,
    16000: 5,
    22050: 6,
    24000: 7,
    32000: 8,
    44100: 9,
    48000: 10,
    96000: 11,
};

const CRC8 = new Uint8Array(256);
const CRC16 = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
    let c8 = i;
    let c16 = i << 8;
    for (let b = 0; b < 8; b++) {
        c8 = c8 & 0x80 ? ((c8 << 1) ^ 0x07) & 0xff : (c8 << 1) & 0xff;
        c16 = c16 & 0x8000 ? ((c16 << 1) ^ 0x8005) & 0xffff : (c16 << 1) & 0xffff;
    }
    CRC8[i] = c8;
    CRC16[i] = c16;
}

function crc8(buf: Uint8Array, end: number): number {
    let crc = 0;
    for (let i = 0; i < end; i++) {
        crc = CRC8[crc ^ buf[i]];
    }
    return crc;
}

function crc16(buf: Uint8Array, end: number): number {
    let crc = 0;
    for (let i = 0; i < end; i++) {
        crc = ((crc << 8) & 0xffff) ^ CRC16[(crc >> 8) ^ buf[i]];
    }
    return crc;
}

/** The frame number in FLAC's UTF-8-like coding (up to 31 bits). */
function codedNumber(n: number): number[] {
    if (n < 0x80) {
        return [n];
    }
    const bytes: number[] = [];
    let rest = n;
    // Continuation bytes carry 6 bits each; the lead byte has room for (6 - count) bits.
    while (rest >= 1 << (6 - bytes.length)) {
        bytes.unshift(0x80 | (rest & 0x3f));
        rest = Math.floor(rest / 64);
    }
    const count = bytes.length + 1;
    const lead = (0xff << (8 - count)) & 0xff;
    return [lead | rest, ...bytes];
}

/** Rate code for the frame header, plus the bytes that follow the header when the rate is not one of the codes. */
function rateField(sampleRate: number): { code: number; extra: number[] } {
    const code = RATE_CODES[sampleRate];
    if (code !== undefined) {
        return { code, extra: [] };
    }
    if (sampleRate <= 0xffff) {
        return { code: 13, extra: [sampleRate >> 8, sampleRate & 0xff] }; // 16-bit Hz
    }
    if (sampleRate % 10 === 0 && sampleRate / 10 <= 0xffff) {
        const tens = sampleRate / 10;
        return { code: 14, extra: [tens >> 8, tens & 0xff] }; // 16-bit tens of Hz
    }
    return { code: 0, extra: [] }; // see STREAMINFO
}

/** Writes bits MSB first into a growing buffer. */
class BitWriter {
    private buf: Uint8Array;
    private pos = 0;
    private acc = 0;
    private bits = 0;

    constructor(size: number) {
        this.buf = new Uint8Array(Math.max(64, size));
    }

    /** Append the low `n` bits of `value` (n ≤ 24; negative values in two's complement). */
    write(value: number, n: number): void {
        if (n === 0) {
            return;
        }
        this.acc = (this.acc << n) | (value & ((1 << n) - 1));
        this.bits += n;
        while (this.bits >= 8) {
            this.bits -= 8;
            this.byte((this.acc >>> this.bits) & 0xff);
        }
        this.acc &= (1 << this.bits) - 1;
    }

    /** `q` zero bits and a one: the unary part of a Rice code. */
    unary(q: number): void {
        let rest = q;
        while (rest >= 16) {
            this.write(0, 16);
            rest -= 16;
        }
        this.write(1, rest + 1);
    }

    /** Pad with zero bits to the next byte. */
    align(): void {
        if (this.bits) {
            this.write(0, 8 - this.bits);
        }
    }

    bytes(): Uint8Array {
        return this.buf.subarray(0, this.pos);
    }

    get length(): number {
        return this.pos;
    }

    private byte(b: number): void {
        if (this.pos === this.buf.length) {
            const bigger = new Uint8Array(this.buf.length * 2);
            bigger.set(this.buf);
            this.buf = bigger;
        }
        this.buf[this.pos++] = b;
    }
}

/** Residual of the FIXED predictor of `order` (RFC 9639 9.2.6.2) for samples `order`…n−1. */
function fixedResidual(x: Int32Array, order: number, out: Int32Array): void {
    const n = x.length;
    for (let i = order; i < n; i++) {
        switch (order) {
            case 0:
                out[i] = x[i];
                break;
            case 1:
                out[i] = x[i] - x[i - 1];
                break;
            case 2:
                out[i] = x[i] - 2 * x[i - 1] + x[i - 2];
                break;
            case 3:
                out[i] = x[i] - 3 * x[i - 1] + 3 * x[i - 2] - x[i - 3];
                break;
            default:
                out[i] = x[i] - 4 * x[i - 1] + 6 * x[i - 2] - 4 * x[i - 3] + x[i - 4];
        }
    }
}

/** Zigzag: 0, −1, 1, −2 … → 0, 1, 2, 3 … */
function folded(r: number): number {
    return r >= 0 ? 2 * r : -2 * r - 1;
}

interface RicePlan {
    bits: number;
    partitionOrder: number;
    parameters: number[];
}

/** 2^−k for every Rice parameter: `**` with a variable exponent is a slow path in V8. */
const INV_POW2 = Array.from({ length: MAX_RICE_PARAMETER + 2 }, (_, k) => 1 / 2 ** k);

/** Bits of a Rice code with parameter `k` for `count` values whose folded sum is `sum` (Σ(u >> k) ≈ sum / 2^k). */
function riceBits(sum: number, count: number, k: number): number {
    return count * (k + 1) + Math.floor(sum * INV_POW2[k]);
}

/** The Rice parameter with the fewest bits for `count` values summing (folded) to `sum`. */
function bestParameter(sum: number, count: number): number {
    if (count <= 0 || sum <= count) {
        return 0;
    }
    // The optimum sits at about log2 of the mean; the cost is convex in k, so its neighbours settle it.
    let k = Math.min(MAX_RICE_PARAMETER, Math.max(0, Math.floor(Math.log2(sum / count))));
    while (k > 0 && riceBits(sum, count, k - 1) <= riceBits(sum, count, k)) {
        k--;
    }
    while (k < MAX_RICE_PARAMETER && riceBits(sum, count, k + 1) < riceBits(sum, count, k)) {
        k++;
    }
    return k;
}

/** Choose partition order and parameters for the residual samples `order`…n−1. */
function planRice(residual: Int32Array, order: number, n: number): RicePlan {
    // Folded sums of the finest partitions the block allows; coarser orders add neighbours up.
    let maxOrder = 0;
    while (maxOrder < MAX_PARTITION_ORDER && n % (2 << maxOrder) === 0 && n >> (maxOrder + 1) > order) {
        maxOrder++;
    }
    let sums: number[] = [];
    const size = n >> maxOrder;
    for (let p = 0; p < 1 << maxOrder; p++) {
        let sum = 0;
        for (let i = Math.max(p * size, order); i < (p + 1) * size; i++) {
            sum += folded(residual[i]);
        }
        sums.push(sum);
    }
    let best: RicePlan = { bits: Number.MAX_SAFE_INTEGER, partitionOrder: 0, parameters: [] };
    for (let po = maxOrder; po >= 0; po--) {
        const partSize = n >> po;
        let bits = 0;
        const parameters: number[] = [];
        sums.forEach((sum, p) => {
            const count = partSize - (p === 0 ? order : 0);
            const k = bestParameter(sum, count);
            parameters.push(k);
            bits += 4 + riceBits(sum, count, k);
        });
        if (bits < best.bits) {
            best = { bits, partitionOrder: po, parameters };
        }
        if (po > 0) {
            const coarser: number[] = [];
            for (let p = 0; p < sums.length; p += 2) {
                coarser.push(sums[p] + sums[p + 1]);
            }
            sums = coarser;
        }
    }
    best.bits += 2 + 4; // coding method, partition order
    return best;
}

type Subframe =
    | { kind: 'constant'; bits: number }
    | { kind: 'verbatim'; bits: number }
    | { kind: 'fixed'; bits: number; order: number; rice: RicePlan; residual: Int32Array }
    | {
          kind: 'lpc';
          bits: number;
          order: number;
          rice: RicePlan;
          residual: Int32Array;
          coefs: Int32Array;
          shift: number;
      };

/** Autocorrelation of `x` under a Tukey(0.5) window, lags 0…maxLag. */
function autocorrelation(x: Int32Array, maxLag: number): Float64Array {
    const n = x.length;
    const w = new Float64Array(n);
    const taper = Math.max(1, Math.floor(n / 4)); // 0.5 of the block tapered, a quarter at each end
    for (let i = 0; i < n; i++) {
        const edge = Math.min(i, n - 1 - i);
        const g = edge >= taper ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * edge) / taper);
        w[i] = x[i] * g;
    }
    const r = new Float64Array(maxLag + 1);
    for (let lag = 0; lag <= maxLag; lag++) {
        let sum = 0;
        for (let i = lag; i < n; i++) {
            sum += w[i] * w[i - lag];
        }
        r[lag] = sum;
    }
    return r;
}

/** Levinson-Durbin: the predictor of every order 1…maxOrder (coefs[o − 1][j] weighs x[i − 1 − j]). */
function levinson(r: Float64Array, maxOrder: number): Float64Array[] {
    const out: Float64Array[] = [];
    let a = new Float64Array(0);
    let err = r[0];
    for (let o = 1; o <= maxOrder && err > 0; o++) {
        let acc = r[o];
        for (let j = 0; j < o - 1; j++) {
            acc -= a[j] * r[o - 1 - j];
        }
        const k = acc / err;
        const next = new Float64Array(o);
        for (let j = 0; j < o - 1; j++) {
            next[j] = a[j] - k * a[o - 2 - j];
        }
        next[o - 1] = k;
        err *= 1 - k * k;
        a = next;
        out.push(next);
    }
    return out;
}

/** Quantize to `precision`-bit integers and a right shift (0…15), carrying the rounding error along as libFLAC. */
function quantize(c: Float64Array, precision: number): { coefs: Int32Array; shift: number } | null {
    let max = 0;
    for (const v of c) {
        max = Math.max(max, Math.abs(v));
    }
    if (!(max > 0) || !Number.isFinite(max)) {
        return null;
    }
    const log2 = Math.floor(Math.log2(max)) + 1; // max < 2^log2
    const shift = Math.min(15, precision - 1 - log2);
    if (shift < 0) {
        return null;
    }
    const qmax = (1 << (precision - 1)) - 1;
    const coefs = new Int32Array(c.length);
    let error = 0;
    for (let j = 0; j < c.length; j++) {
        error += c[j] * 2 ** shift;
        const q = Math.max(-qmax - 1, Math.min(qmax, Math.round(error)));
        coefs[j] = q;
        error -= q;
    }
    return { coefs, shift };
}

/** Residual of a quantized LPC predictor, or null when one does not fit FLAC's 32-bit residual. */
function lpcResidual(x: Int32Array, coefs: Int32Array, shift: number): Int32Array | null {
    const n = x.length;
    const order = coefs.length;
    const out = new Int32Array(n);
    const div = 2 ** shift; // once per subframe
    for (let i = order; i < n; i++) {
        let sum = 0;
        for (let j = 0; j < order; j++) {
            sum += coefs[j] * x[i - 1 - j];
        }
        const r = x[i] - Math.floor(sum / div);
        if (r > 0x3fffffff || r < -0x40000000) {
            return null;
        }
        out[i] = r;
    }
    return out;
}

/** The smallest subframe for the samples `x` at `bps` bits per sample, with its size in bits. */
function planSubframe(x: Int32Array, bps: number): Subframe {
    const n = x.length;
    if (x.every(v => v === x[0])) {
        return { kind: 'constant', bits: 8 + bps };
    }
    let best: Subframe = { kind: 'verbatim', bits: 8 + n * bps };
    for (let order = 0; order <= Math.min(MAX_FIXED_ORDER, n - 1); order++) {
        const residual = new Int32Array(n);
        fixedResidual(x, order, residual);
        const rice = planRice(residual, order, n);
        const bits = 8 + order * bps + rice.bits;
        if (bits < best.bits) {
            best = { kind: 'fixed', bits, order, rice, residual };
        }
    }
    const maxOrder = Math.min(MAX_LPC_ORDER, n - 1);
    if (maxOrder >= 2) {
        const predictors = levinson(autocorrelation(x, maxOrder), maxOrder);
        for (const order of LPC_ORDERS) {
            const c = predictors[order - 1];
            const q = c ? quantize(c, LPC_PRECISION) : null;
            const residual = q ? lpcResidual(x, q.coefs, q.shift) : null;
            if (!q || !residual) {
                continue;
            }
            const rice = planRice(residual, order, n);
            const bits = 8 + order * bps + 4 + 5 + order * LPC_PRECISION + rice.bits;
            if (bits < best.bits) {
                best = { kind: 'lpc', bits, order, rice, residual, coefs: q.coefs, shift: q.shift };
            }
        }
    }
    return best;
}

function writeSubframe(w: BitWriter, x: Int32Array, bps: number, plan: Subframe): void {
    if (plan.kind === 'constant') {
        w.write(0x00, 8);
        w.write(x[0], bps);
        return;
    }
    if (plan.kind === 'verbatim') {
        w.write(0x02, 8);
        for (let i = 0; i < x.length; i++) {
            w.write(x[i], bps);
        }
        return;
    }
    const { order, rice, residual } = plan;
    // FIXED 0b001xxx or LPC 0b1xxxxx (order − 1), no wasted bits
    w.write((plan.kind === 'fixed' ? 0b001000 | order : 0b100000 | (order - 1)) << 1, 8);
    for (let i = 0; i < order; i++) {
        w.write(x[i], bps); // warm-up samples
    }
    if (plan.kind === 'lpc') {
        w.write(LPC_PRECISION - 1, 4);
        w.write(plan.shift, 5);
        for (const c of plan.coefs) {
            w.write(c, LPC_PRECISION);
        }
    }
    w.write(0, 2); // Rice, 4-bit parameters
    w.write(rice.partitionOrder, 4);
    const partSize = x.length >> rice.partitionOrder;
    for (let p = 0; p < rice.parameters.length; p++) {
        const k = rice.parameters[p];
        w.write(k, 4);
        for (let i = Math.max(p * partSize, order); i < (p + 1) * partSize; i++) {
            const u = folded(residual[i]);
            w.unary(u >>> k);
            w.write(u, k);
        }
    }
}

/**
 * Encode 16-bit little-endian PCM (interleaved when `channels` is 2) as a FLAC file.
 *
 * @param pcm s16le samples
 * @param sampleRate in Hz (1…655350)
 * @param channels 1 or 2
 */
export function encodeFlac(pcm: Buffer, sampleRate: number, channels = 1): Buffer {
    if (channels < 1 || channels > 8 || !Number.isInteger(channels)) {
        throw new Error(`FLAC: ${channels} channels are not supported`);
    }
    if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 655350) {
        throw new Error(`FLAC: sample rate ${sampleRate} is not supported`);
    }
    const frameBytes = 2 * channels;
    let samples = Math.floor(pcm.length / frameBytes);
    let data = pcm.subarray(0, samples * frameBytes);
    if (samples < MIN_BLOCK) {
        data = Buffer.concat([data, Buffer.alloc((MIN_BLOCK - samples) * frameBytes)]);
        samples = MIN_BLOCK;
    }

    const rate = rateField(sampleRate);
    const frames: Buffer[] = [];
    let minFrame = Number.MAX_SAFE_INTEGER;
    let maxFrame = 0;
    for (let start = 0, index = 0; start < samples; start += BLOCK_SIZE, index++) {
        const count = Math.min(BLOCK_SIZE, samples - start);
        const chans: Int32Array[] = [];
        for (let ch = 0; ch < channels; ch++) {
            const x = new Int32Array(count);
            for (let i = 0; i < count; i++) {
                x[i] = data.readInt16LE(((start + i) * channels + ch) * 2);
            }
            chans.push(x);
        }
        let assignment = channels - 1; // independent channels
        let bps = chans.map(() => 16);
        let plans = chans.map(x => planSubframe(x, 16));
        if (channels === 2) {
            // Left/side: a mono reply duplicated into stereo has a silent side channel — one CONSTANT subframe.
            const side = new Int32Array(count);
            for (let i = 0; i < count; i++) {
                side[i] = chans[0][i] - chans[1][i];
            }
            const sidePlan = planSubframe(side, 17);
            if (sidePlan.bits < plans[1].bits) {
                assignment = 0b1000;
                chans[1] = side;
                bps = [16, 17];
                plans = [plans[0], sidePlan];
            }
        }
        const header = [
            0xff,
            0xf8, // sync code, fixed block size
            (0b0111 << 4) | rate.code, // block size: 16 bit (count − 1) after the coded number
            (assignment << 4) | (0b100 << 1), // channel assignment, 16 bits per sample
            ...codedNumber(index),
            (count - 1) >> 8,
            (count - 1) & 0xff,
            ...rate.extra,
        ];
        const w = new BitWriter(header.length + 3 + channels * count * 3);
        for (const byte of header) {
            w.write(byte, 8);
        }
        w.write(crc8(w.bytes(), w.length), 8);
        for (let ch = 0; ch < channels; ch++) {
            writeSubframe(w, chans[ch], bps[ch], plans[ch]);
        }
        w.align();
        const body = w.bytes();
        const size = body.length + 2;
        const frame = Buffer.alloc(size);
        frame.set(body, 0);
        frame.writeUInt16BE(crc16(frame, body.length), body.length);
        frames.push(frame);
        minFrame = Math.min(minFrame, size);
        maxFrame = Math.max(maxFrame, size);
    }

    const block = Math.min(BLOCK_SIZE, samples);
    const info = Buffer.alloc(4 + 34);
    info[0] = 0x80; // last metadata block, type 0 = STREAMINFO
    info.writeUIntBE(34, 1, 3);
    info.writeUInt16BE(block, 4); // min block size (the last block may be shorter)
    info.writeUInt16BE(block, 6); // max block size
    info.writeUIntBE(minFrame, 8, 3);
    info.writeUIntBE(maxFrame, 11, 3);
    // 20 bits sample rate, 3 bits channels − 1, 5 bits bits-per-sample − 1, 36 bits total samples
    const packed =
        (BigInt(sampleRate) << 44n) | (BigInt(channels - 1) << 41n) | (BigInt(16 - 1) << 36n) | BigInt(samples);
    info.writeBigUInt64BE(packed, 14);
    // MD5 of the decoded audio: the samples as interleaved little-endian 16-bit words — exactly `data`.
    createHash('md5').update(data).digest().copy(info, 22);

    return Buffer.concat([Buffer.from('fLaC', 'latin1'), info, ...frames]);
}
