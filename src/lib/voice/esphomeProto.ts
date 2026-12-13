/**
 * ESPHome native-API wire codec (plain-text framing) — the transport half of `esphome.ts`.
 *
 * Frame layout: `0x00 | varint(payload length) | varint(message id) | payload (protobuf)`.
 *
 * Only the generated protobuf classes of `@2colors/esphome-native-api` are reused, not its
 * `Connection`/`FrameHelper`: that package's id↔type table stops at the Bluetooth range and omits the
 * whole VoiceAssistant block (89–92, 106, 115, 119–123). Worse, an unknown id makes its frame helper
 * throw *without advancing the read buffer*, so the connection stalls instead of skipping the message.
 * The registry here is derived from the `api.proto` the package ships, which covers every message the
 * device can send, and unknown ids are skipped by their declared length.
 *
 * Most satellites speak plain text — e.g. the firmware's `linux-voice-assistant-cpp` README ("ESPHome
 * native API server (TCP 6053, plain-text framing, protobuf)"). Devices with an `api: encryption: key:`
 * use the Noise transport in `esphomeNoise.ts`, which shares the message registry below
 * ({@link messageIdOf}/{@link decodeMessage}); `decode` points to the missing key if such a device is
 * configured without one.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

// ── minimal structural typing over the generated protobuf classes ───────────────────────────────────

export interface PbMessage {
    serializeBinary(): Uint8Array;
}

/** Messages we build and send (client → device). */
export interface HelloRequest extends PbMessage {
    setClientInfo(value: string): void;
    setApiVersionMajor(value: number): void;
    setApiVersionMinor(value: number): void;
}
export interface AuthenticationRequest extends PbMessage {
    setPassword(value: string): void;
}
export interface SubscribeVoiceAssistantRequest extends PbMessage {
    setSubscribe(value: boolean): void;
    setFlags(value: number): void;
}
export interface VoiceAssistantResponseMsg extends PbMessage {
    setPort(value: number): void;
    setError(value: boolean): void;
}
export interface VoiceAssistantEventData extends PbMessage {
    setName(value: string): void;
    setValue(value: string): void;
}
export interface VoiceAssistantEventResponse extends PbMessage {
    setEventType(value: number): void;
    setDataList(value: VoiceAssistantEventData[]): void;
}
export interface VoiceAssistantAnnounceRequest extends PbMessage {
    setMediaId(value: string): void;
    setText(value: string): void;
    setPreannounceMediaId(value: string): void;
    setStartConversation(value: boolean): void;
}
export interface GetTimeResponse extends PbMessage {
    setEpochSeconds(value: number): void;
}
/** Selects which of the device's wake words are listening; the device persists this itself. */
export interface VoiceAssistantSetConfiguration extends PbMessage {
    setActiveWakeWordsList(value: string[]): void;
}
/** A model the device may download when it is selected (custom wake words). */
export interface VoiceAssistantExternalWakeWord extends PbMessage {
    setId(value: string): void;
    setWakeWord(value: string): void;
    setTrainedLanguagesList(value: string[]): void;
    setModelType(value: string): void;
    setModelSize(value: number): void;
    setModelHash(value: string): void;
    setUrl(value: string): void;
}
/** Asks for the wake-word configuration — and offers the external ones, replacing the last offer. */
export interface VoiceAssistantConfigurationRequest extends PbMessage {
    setExternalWakeWordsList(value: VoiceAssistantExternalWakeWord[]): void;
}

// Entity command messages. All address an entity by the `fixed32 key` from its announcement.
export interface SwitchCommandRequest extends PbMessage {
    setKey(value: number): void;
    setState(value: boolean): void;
}
export interface NumberCommandRequest extends PbMessage {
    setKey(value: number): void;
    setState(value: number): void;
}
export interface SelectCommandRequest extends PbMessage {
    setKey(value: number): void;
    setState(value: string): void;
}
export interface TextCommandRequest extends PbMessage {
    setKey(value: number): void;
    setState(value: string): void;
}
export interface UpdateCommandRequest extends PbMessage {
    setKey(value: number): void;
    setCommand(value: number): void;
}
/** Every field has its own `has_…` flag: only what is flagged changes on the device. */
export interface LightCommandRequest extends PbMessage {
    setKey(value: number): void;
    setHasState(value: boolean): void;
    setState(value: boolean): void;
    setHasBrightness(value: boolean): void;
    setBrightness(value: number): void;
    setHasColorBrightness(value: boolean): void;
    setColorBrightness(value: number): void;
    setHasRgb(value: boolean): void;
    setRed(value: number): void;
    setGreen(value: number): void;
    setBlue(value: number): void;
    setHasEffect(value: boolean): void;
    setEffect(value: string): void;
}
export interface ButtonCommandRequest extends PbMessage {
    setKey(value: number): void;
}
export interface MediaPlayerCommandRequest extends PbMessage {
    setKey(value: number): void;
    setHasCommand(value: boolean): void;
    setCommand(value: number): void;
    setHasVolume(value: boolean): void;
    setVolume(value: number): void;
    setHasMediaUrl(value: boolean): void;
    setMediaUrl(value: string): void;
    setHasAnnouncement(value: boolean): void;
    setAnnouncement(value: boolean): void;
}
/** Mirrors an assistant timer onto the device, which drives its own LED ring and gong. */
export interface VoiceAssistantTimerEventResponse extends PbMessage {
    setEventType(value: number): void;
    setTimerId(value: string): void;
    setName(value: string): void;
    setTotalSeconds(value: number): void;
    setSecondsLeft(value: number): void;
    setIsActive(value: boolean): void;
}

/** Messages we receive (device → client). */
export interface HelloResponse {
    getApiVersionMajor(): number;
    getApiVersionMinor(): number;
    getServerInfo(): string;
    getName(): string;
}
export interface AuthenticationResponse {
    getInvalidPassword(): boolean;
}
export interface DeviceInfoResponse {
    getName(): string;
    /** What the device is called in the UI; entities without a name of their own are named after it. */
    getFriendlyName(): string;
    getModel(): string;
    getEsphomeVersion(): string;
    getMacAddress(): string;
    /** "Espressif" for the ESPHome firmware on an ESP32 (`api_connection.cpp`), the only chip with microWakeWord. */
    getManufacturer(): string;
}
export interface VoiceAssistantWakeWord {
    getId(): string;
    getWakeWord(): string;
    /** ISO-639-1 codes the model was trained on — only `okay_nabu` covers more than English. */
    getTrainedLanguagesList(): string[];
}
export interface VoiceAssistantConfigurationResponse {
    getAvailableWakeWordsList(): VoiceAssistantWakeWord[];
    getActiveWakeWordsList(): string[];
    /** How many wake words may listen at once (2 on the ThirdReality speaker). */
    getMaxActiveWakeWords(): number;
}
export interface VoiceAssistantRequestMsg {
    getStart(): boolean;
    getConversationId(): string;
    /** `VoiceAssistantRequestFlag` bits: 1 = USE_VAD, 2 = USE_WAKE_WORD */
    getFlags(): number;
    getWakeWordPhrase(): string;
}
export interface VoiceAssistantAudio {
    getData_asU8(): Uint8Array;
    getEnd(): boolean;
}
export interface VoiceAssistantAnnounceFinished {
    getSuccess(): boolean;
}

type Ctor<T> = new () => T;

interface ApiPb {
    HelloRequest: Ctor<HelloRequest>;
    AuthenticationRequest: Ctor<AuthenticationRequest>;
    DeviceInfoRequest: Ctor<PbMessage>;
    ListEntitiesRequest: Ctor<PbMessage>;
    SubscribeStatesRequest: Ctor<PbMessage>;
    SubscribeVoiceAssistantRequest: Ctor<SubscribeVoiceAssistantRequest>;
    VoiceAssistantConfigurationRequest: Ctor<VoiceAssistantConfigurationRequest>;
    VoiceAssistantExternalWakeWord: Ctor<VoiceAssistantExternalWakeWord>;
    VoiceAssistantSetConfiguration: Ctor<VoiceAssistantSetConfiguration>;
    VoiceAssistantTimerEventResponse: Ctor<VoiceAssistantTimerEventResponse>;
    SwitchCommandRequest: Ctor<SwitchCommandRequest>;
    NumberCommandRequest: Ctor<NumberCommandRequest>;
    SelectCommandRequest: Ctor<SelectCommandRequest>;
    TextCommandRequest: Ctor<TextCommandRequest>;
    UpdateCommandRequest: Ctor<UpdateCommandRequest>;
    LightCommandRequest: Ctor<LightCommandRequest>;
    ButtonCommandRequest: Ctor<ButtonCommandRequest>;
    MediaPlayerCommandRequest: Ctor<MediaPlayerCommandRequest>;
    VoiceAssistantResponse: Ctor<VoiceAssistantResponseMsg>;
    VoiceAssistantEventResponse: Ctor<VoiceAssistantEventResponse>;
    VoiceAssistantEventData: Ctor<VoiceAssistantEventData>;
    VoiceAssistantAnnounceRequest: Ctor<VoiceAssistantAnnounceRequest>;
    PingRequest: Ctor<PbMessage>;
    PingResponse: Ctor<PbMessage>;
    GetTimeResponse: Ctor<GetTimeResponse>;
    DisconnectRequest: Ctor<PbMessage>;
    DisconnectResponse: Ctor<PbMessage>;
    [name: string]: Ctor<unknown> | undefined;
}

const API_PB_MODULE = '@2colors/esphome-native-api/lib/protoc/api_pb';

export const pb = require(API_PB_MODULE) as ApiPb;

/**
 * The generated `api_pb.js` reads a packed repeated field with `reader.readPackedEnum()` and its siblings, which
 * google-protobuf 4 (the version `@2colors/esphome-native-api` asks for) replaced by `readPackable…Into(list)`. Every
 * message with such a field failed to decode ("reader.readPackedEnum is not a function") and was skipped — the
 * colour modes of a light, the modes of a climate entity. The old names are put back on the reader the generated code
 * uses, built on the new ones (which read a packed and an unpacked field alike).
 */
function restorePackedReaders(): void {
    const jspbPath = require.resolve('google-protobuf', { paths: [path.dirname(require.resolve(API_PB_MODULE))] });
    const reader = (require(jspbPath) as { BinaryReader?: { prototype: Record<string, unknown> } }).BinaryReader
        ?.prototype;
    if (!reader) {
        return;
    }
    for (const name of Object.getOwnPropertyNames(reader)) {
        const into = /^readPackable(\w+)Into$/.exec(name);
        const read = reader[name];
        if (!into || typeof read !== 'function' || typeof reader[`readPacked${into[1]}`] === 'function') {
            continue;
        }
        reader[`readPacked${into[1]}`] = function (this: unknown): unknown[] {
            const list: unknown[] = [];
            (read as (this: unknown, list: unknown[]) => void).call(this, list);
            return list;
        };
    }
}
restorePackedReaders();

// ── message registry, built from the shipped api.proto ──────────────────────────────────────────────

/** Deserialiser for one message id. */
interface Deserialiser {
    deserializeBinary(bytes: Uint8Array): unknown;
}

const idToName = new Map<number, string>();
const classById = new Map<number, Deserialiser>();
/** Message class → its wire id, so `encode` can find the id from an instance. */
const idByCtor = new Map<unknown, number>();

function buildRegistry(): void {
    const protoFile = path.join(path.dirname(require.resolve(API_PB_MODULE)), 'api.proto');
    const source = fs.readFileSync(protoFile, 'utf8');
    let current: string | null = null;

    for (const raw of source.split(/\r?\n/)) {
        const line = raw.trim();
        const message = /^message\s+(\w+)\s*\{/.exec(line);
        if (message) {
            current = message[1];
            continue;
        }
        if (line === '}') {
            current = null;
            continue;
        }
        const option = /^option\s*\(\s*id\s*\)\s*=\s*(\d+)\s*;/.exec(line);
        if (!option || !current) {
            continue;
        }
        const ctor = pb[current];
        if (!ctor) {
            continue; // in the .proto but not in the generated JS — nothing we can do with it
        }
        const id = Number(option[1]);
        idToName.set(id, current);
        classById.set(id, ctor as unknown as Deserialiser);
        idByCtor.set(ctor, id);
    }
}
buildRegistry();

/** Number of messages the registry knows (130 with the shipped api.proto) — used by the unit test. */
export const registrySize = idToName.size;

// ── varint helpers ──────────────────────────────────────────────────────────────────────────────────

function encodeVarint(value: number): number[] {
    const out: number[] = [];
    let rest = value >>> 0;
    do {
        let byte = rest & 0x7f;
        rest >>>= 7;
        if (rest) {
            byte |= 0x80;
        }
        out.push(byte);
    } while (rest);
    return out;
}

/** Read a varint at `offset`; null when the buffer holds only part of it (wait for more data). */
function readVarint(buf: Buffer, offset: number): { value: number; offset: number } | null {
    let result = 0;
    let shift = 0;
    let pos = offset;
    while (pos < buf.length) {
        const byte = buf[pos++];
        result |= (byte & 0x7f) << shift;
        if (!(byte & 0x80)) {
            return { value: result >>> 0, offset: pos };
        }
        shift += 7;
        if (shift > 28) {
            throw new Error('malformed varint');
        }
    }
    return null;
}

// ── framing ─────────────────────────────────────────────────────────────────────────────────────────

/** Wire id of a message instance; throws for a class the registry doesn't know. */
export function messageIdOf(message: PbMessage): number {
    const id = idByCtor.get((message as object).constructor);
    if (id === undefined) {
        throw new Error('message class is not registered in the ESPHome id table');
    }
    return id;
}

/** Serialise one protobuf message into a complete frame. */
export function encode(message: PbMessage): Buffer {
    const id = messageIdOf(message);
    const payload = Buffer.from(message.serializeBinary());
    return Buffer.concat([Buffer.from([0, ...encodeVarint(payload.length), ...encodeVarint(id)]), payload]);
}

export interface DecodedFrame {
    id: number;
    /** null for a message id the registry doesn't know — the frame was skipped by its declared length. */
    name: string | null;
    /** The decoded message, or null when the id is unknown or the payload didn't parse. */
    message: unknown;
    /** Set when a known message failed to deserialise. */
    error: Error | null;
}

/** Deserialise the payload of one message by its wire id (unknown id → `name`/`message` null). */
export function decodeMessage(id: number, payload: Uint8Array): DecodedFrame {
    const name = idToName.get(id) ?? null;
    const ctor = classById.get(id);
    let message: unknown = null;
    let error: Error | null = null;
    if (ctor) {
        try {
            message = ctor.deserializeBinary(payload);
        } catch (e) {
            error = e as Error;
        }
    }
    return { id, name, message, error };
}

/**
 * Pull every complete frame out of `buffer`. Returns the frames plus the unconsumed tail; the input is
 * never mutated, so the caller just keeps assigning `rest` back to its receive buffer.
 */
export function decode(buffer: Buffer): { frames: DecodedFrame[]; rest: Buffer } {
    const frames: DecodedFrame[] = [];
    let offset = 0;

    while (offset < buffer.length) {
        if (buffer[offset] !== 0) {
            throw new Error(
                buffer[offset] === 1
                    ? 'device uses the encrypted (noise) ESPHome API; enter its encryption key in the ESPHome device table'
                    : `bad frame preamble 0x${buffer[offset].toString(16)}`,
            );
        }
        const length = readVarint(buffer, offset + 1);
        if (!length) {
            break;
        }
        const id = readVarint(buffer, length.offset);
        if (!id) {
            break;
        }
        const end = id.offset + length.value;
        if (end > buffer.length) {
            break; // frame not fully received yet
        }

        frames.push(decodeMessage(id.value, buffer.subarray(id.offset, end)));
        offset = end;
    }

    return { frames, rest: buffer.subarray(offset) };
}
