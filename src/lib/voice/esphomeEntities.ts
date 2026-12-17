/**
 * The ESPHome entity layer: everything a voice satellite exposes *besides* the voice pipeline.
 *
 * A device announces its entities once, in response to `ListEntitiesRequest`, and then pushes a state
 * message whenever one changes. Each entity kind has its own pair of messages plus a command message to
 * write it back — `SwitchCommandRequest`, `NumberCommandRequest` and so on, all addressed by the
 * `fixed32 key` from the announcement.
 *
 * This is deliberately driven by {@link KINDS} rather than by the object ids of any one product: a
 * ThirdReality speaker offers microphone gain, noise suppression and two wake-word sensitivities, a Home
 * Assistant Voice PE offers a different set, and both work without a change here. Only entity kinds a
 * voice satellite can plausibly carry are handled — lights for its LED ring or screen backlight, buttons
 * for one-shot actions; covers, fans, climate and the rest of the ESPHome zoo are ignored, because this
 * adapter drives speakers, not a general ESPHome bridge.
 */
import { pb, type PbMessage } from './esphomeProto';
import type { MediaFormat } from './replyFormat';

/** Entity kinds we understand. */
export type EntityKind =
    | 'switch'
    | 'number'
    | 'select'
    | 'text'
    | 'event'
    | 'update'
    | 'mediaPlayer'
    | 'light'
    | 'button'
    | 'sensor'
    | 'binarySensor'
    | 'textSensor';

/** `EntityCategory` in api.proto — config/diagnostic entities are settings, not primary controls. */
export type EntityCategory = 'none' | 'config' | 'diagnostic';
const CATEGORIES: EntityCategory[] = ['none', 'config', 'diagnostic'];

/** One entity as announced by the device, plus its last known value. */
export interface EsphomeEntity {
    kind: EntityKind;
    /** Stable id within the device (`mic_volume`), used as the ioBroker state name. */
    objectId: string;
    /** Wire handle the command messages address. */
    key: number;
    /** Human-readable name as the device labels it. */
    name: string;
    category: EntityCategory;
    icon?: string;
    /** Whether a value can be written back (false for `event`, which is read-only). */
    writable: boolean;
    /** number: range and unit. */
    min?: number;
    max?: number;
    step?: number;
    unit?: string;
    /** sensor: how many decimals the device considers meaningful. */
    decimals?: number;
    /** select: allowed values. */
    options?: string[];
    /** text: length limits in bytes of UTF-8 (the firmware counts bytes), and a pattern for its frontend. */
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    /** text: `mode: password` — the value is a secret. */
    password?: boolean;
    /** event: the types the device can fire. */
    eventTypes?: string[];
    /** mediaPlayer: whether it accepts a pause command. */
    supportsPause?: boolean;
    /** mediaPlayer: the audio formats it plays (empty on devices that do not say). */
    formats?: MediaFormat[];
    /** light: whether it dims (a screen backlight does, a plain status LED may not). */
    supportsBrightness?: boolean;
    /** light: whether it takes a colour (an RGB LED ring). */
    supportsColor?: boolean;
    /** light: the effects it knows besides {@link NO_EFFECT} (may be empty). */
    effects?: string[];
    /** Last value the device reported; undefined until the first state message (a button never has one). */
    value?: EntityValue;
}

/** A value as it travels to and from ioBroker. `update`, `mediaPlayer` and `light` report an object, the rest scalars. */
export type EntityValue = boolean | number | string | UpdateInfo | MediaPlayerValue | LightValue;

export interface LightValue {
    on: boolean;
    /** 0–100 %. The device keeps it while the light is off — it is what the light comes back on with. */
    brightness: number;
    /**
     * `#rrggbb` as written: the colour with its own brightness (`color_brightness`), before the light's dimming
     * ({@link brightness}) — so `#804000` reads back as `#804000`, not as the `#ff8000` the device normalises it to.
     * `#ffffff` for a light without colour.
     */
    color: string;
    /** The running effect, {@link NO_EFFECT} for none. */
    effect: string;
}

/** What ESPHome calls "no effect" — it is not in a light's effect list, but switches a running effect off. */
export const NO_EFFECT = 'None';

/** `ColorCapability` bits inside a `ColorMode` value (esphome/components/light/color_mode.h). */
const CAPABILITY_BRIGHTNESS = 2;
const CAPABILITY_RGB = 32;

export interface UpdateInfo {
    currentVersion: string;
    latestVersion: string;
    title: string;
    inProgress: boolean;
    progress: number;
    releaseUrl: string;
}

export interface MediaPlayerValue {
    state: 'none' | 'idle' | 'playing' | 'paused' | 'announcing' | 'off' | 'on';
    volume: number;
    muted: boolean;
}

const MEDIA_STATES = ['none', 'idle', 'playing', 'paused', 'announcing', 'off', 'on'] as const;

/** `MediaPlayerCommand` in api.proto, by the name we accept from ioBroker. */
export const MEDIA_COMMANDS: Record<string, number> = {
    play: 0,
    pause: 1,
    stop: 2,
    mute: 3,
    unmute: 4,
    toggle: 5,
    volume_up: 6,
    volume_down: 7,
    turn_on: 12,
    turn_off: 13,
};

/** `UpdateCommand` in api.proto. */
export const UPDATE_COMMANDS: Record<string, number> = { none: 0, install: 1, check: 2 };

/**
 * Minimal structural typing over the generated announcement classes. Every `ListEntities*Response`
 * shares the first four fields, which is what makes the table-driven approach below possible.
 */
interface ListEntityMsg {
    getObjectId(): string;
    getKey(): number;
    getName(): string;
    getEntityCategory(): number;
    getIcon?(): string;
    getDisabledByDefault?(): boolean;
}

/** How one entity kind is announced, reported and written. */
interface KindSpec {
    kind: EntityKind;
    /** `ListEntities…Response` message name. */
    listMessage: string;
    /** `…StateResponse` message name (`EventResponse` for `event`; absent for `button`, which has no state). */
    stateMessage?: string;
    writable: boolean;
    /** Pull the kind-specific announcement fields out. */
    describe?: (msg: unknown) => Partial<EsphomeEntity>;
    /** Read the value out of a state message. */
    readState?: (msg: unknown) => EntityValue | undefined;
    /** Build the command message that writes `value`, or null when the value makes no sense. */
    command: (entity: EsphomeEntity, value: unknown) => PbMessage | null;
}

/**
 * A `float` field of the ESPHome API as the number the device meant. The protobuf floats are 32 bit, so 0.5 from
 * the device arrives as 0.5000000237487257 and a step of 0.001 as 0.0010000000474974513 — shown as is in ioBroker
 * and in the settings dialog. float32 carries about 7 significant digits; everything after that is noise.
 */
export function float32(value: number): number {
    return Number.isFinite(value) ? Number(value.toPrecision(7)) : value;
}

/**
 * Whether `text` matches a text entity's pattern, the way an HTML `pattern` attribute does (the whole value). A pattern
 * JavaScript cannot compile is not held against the value — the device does not check it either.
 */
export function matchesPattern(text: string, pattern: string): boolean {
    try {
        return new RegExp(`^(?:${pattern})$`, 'u').test(text);
    } catch {
        return true;
    }
}

/** Clamp to the device's own range — it ignores anything outside and we would never notice. */
function clamp(entity: EsphomeEntity, value: number): number {
    const lo = entity.min ?? Number.NEGATIVE_INFINITY;
    const hi = entity.max ?? Number.POSITIVE_INFINITY;
    return Math.min(hi, Math.max(lo, value));
}

/** `#rrggbb`, `rrggbb` or `#rgb` as 0–255 channels, or null. */
export function parseColor(value: unknown): [number, number, number] | null {
    const hex = typeof value === 'string' ? value.trim().replace(/^#/, '') : '';
    const full = /^[0-9a-f]{3}$/i.test(hex) ? [...hex].map(c => c + c).join('') : hex;
    if (!/^[0-9a-f]{6}$/i.test(full)) {
        return null;
    }
    return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
}

/** A light's colour channels (0…1, the brightest at 1) as `#rrggbb`. */
function toHex(red: number, green: number, blue: number): string {
    const byte = (c: number): string =>
        Math.round(Math.min(1, Math.max(0, Number.isFinite(c) ? c : 0)) * 255)
            .toString(16)
            .padStart(2, '0');
    return `#${byte(red)}${byte(green)}${byte(blue)}`;
}

/** What turns a light on or off: the same values a switch takes. */
function isOn(value: unknown): boolean {
    return value === true || value === 'true' || value === 1 || value === '1' || value === 'on';
}

/**
 * The command for a light. A scalar switches it on or off; an object `{on, brightness, color, effect}` sets any of
 * these at once. Like Home Assistant (and ioBroker's dimmer convention), a brightness above 0, a colour or an effect
 * also turns the light on, brightness 0 and black turn it off; an explicit `on` wins over that. Null for anything the
 * light cannot do (a colour for a light without one), so the caller warns instead of sending a no-op.
 */
function lightCommand(entity: EsphomeEntity, value: unknown): PbMessage | null {
    const wish = (value && typeof value === 'object' ? value : { on: value }) as {
        on?: unknown;
        brightness?: unknown;
        color?: unknown;
        effect?: unknown;
    };
    const message = new pb.LightCommandRequest();
    message.setKey(entity.key);
    let any = false;
    const turn = (on: boolean): void => {
        message.setHasState(true);
        message.setState(on);
        any = true;
    };

    if (wish.brightness !== undefined) {
        const percent = Number(wish.brightness);
        if (!entity.supportsBrightness || wish.brightness === null || !Number.isFinite(percent)) {
            return null;
        }
        const clamped = Math.min(100, Math.max(0, percent));
        turn(clamped > 0);
        if (clamped > 0) {
            // 0 is "off", not a brightness: the light keeps its last one for the next time it comes on
            message.setHasBrightness(true);
            message.setBrightness(clamped / 100);
        }
    }
    if (wish.color !== undefined) {
        const rgb = entity.supportsColor ? parseColor(wish.color) : null;
        if (!rgb) {
            return null;
        }
        const max = Math.max(...rgb);
        if (max === 0) {
            turn(false);
        } else {
            // As Home Assistant sends it: the colour normalised to its brightest channel, how bright the colour
            // itself is apart from that. The device normalises again, so a dark colour does not come out as black.
            turn(true);
            message.setHasRgb(true);
            message.setRed(rgb[0] / max);
            message.setGreen(rgb[1] / max);
            message.setBlue(rgb[2] / max);
            message.setHasColorBrightness(true);
            message.setColorBrightness(max / 255);
        }
    }
    if (wish.effect !== undefined) {
        if (wish.effect !== null && typeof wish.effect !== 'string') {
            return null;
        }
        const wanted = (wish.effect ?? '').trim().toLowerCase();
        // The device only accepts its own spelling; empty means no effect.
        const effect = wanted
            ? [NO_EFFECT, ...(entity.effects || [])].find(e => e.toLowerCase() === wanted)
            : NO_EFFECT;
        if (!effect) {
            return null;
        }
        message.setHasEffect(true);
        message.setEffect(effect);
        if (effect !== NO_EFFECT) {
            turn(true);
        }
        any = true;
    }
    if (wish.on !== undefined) {
        turn(isOn(wish.on));
    }
    return any ? message : null;
}

const KINDS: KindSpec[] = [
    // ── read-only measurements ────────────────────────────────────────────────────────────────────
    // A voice satellite is also a box in a room: it usually reports its own temperature, whether
    // something was detected, or a status text. Read-only, so they only ever produce states.
    {
        kind: 'sensor',
        listMessage: 'ListEntitiesSensorResponse',
        stateMessage: 'SensorStateResponse',
        writable: false,
        describe: m => {
            const sensor = m as { getUnitOfMeasurement(): string; getAccuracyDecimals(): number };
            return {
                unit: sensor.getUnitOfMeasurement() || undefined,
                // The device tells us how many decimals are meaningful; more would be noise.
                decimals: sensor.getAccuracyDecimals(),
            };
        },
        readState: m => {
            const state = m as { getState(): number; getMissingState(): boolean };
            // `missing_state` means the device has no reading yet — not that the value is 0.
            return state.getMissingState() ? undefined : float32(state.getState());
        },
        command: () => null,
    },
    {
        kind: 'binarySensor',
        listMessage: 'ListEntitiesBinarySensorResponse',
        stateMessage: 'BinarySensorStateResponse',
        writable: false,
        readState: m => {
            const state = m as { getState(): boolean; getMissingState(): boolean };
            return state.getMissingState() ? undefined : state.getState();
        },
        command: () => null,
    },
    {
        kind: 'textSensor',
        listMessage: 'ListEntitiesTextSensorResponse',
        stateMessage: 'TextSensorStateResponse',
        writable: false,
        readState: m => {
            const state = m as { getState(): string; getMissingState(): boolean };
            return state.getMissingState() ? undefined : state.getState();
        },
        command: () => null,
    },
    {
        kind: 'switch',
        listMessage: 'ListEntitiesSwitchResponse',
        stateMessage: 'SwitchStateResponse',
        writable: true,
        readState: m => (m as { getState(): boolean }).getState(),
        command: (entity, value) => {
            const message = new pb.SwitchCommandRequest();
            message.setKey(entity.key);
            message.setState(value === true || value === 'true' || value === 1);
            return message;
        },
    },
    {
        kind: 'number',
        listMessage: 'ListEntitiesNumberResponse',
        stateMessage: 'NumberStateResponse',
        writable: true,
        describe: m => {
            const n = m as {
                getMinValue(): number;
                getMaxValue(): number;
                getStep(): number;
                getUnitOfMeasurement(): string;
            };
            return {
                min: float32(n.getMinValue()),
                max: float32(n.getMaxValue()),
                step: float32(n.getStep()),
                unit: n.getUnitOfMeasurement(),
            };
        },
        readState: m => {
            const n = m as { getState(): number; getMissingState(): boolean };
            return n.getMissingState() ? undefined : float32(n.getState());
        },
        command: (entity, value) => {
            const num = Number(value);
            if (!Number.isFinite(num)) {
                return null;
            }
            const message = new pb.NumberCommandRequest();
            message.setKey(entity.key);
            message.setState(clamp(entity, num));
            return message;
        },
    },
    {
        kind: 'select',
        listMessage: 'ListEntitiesSelectResponse',
        stateMessage: 'SelectStateResponse',
        writable: true,
        describe: m => ({ options: (m as { getOptionsList(): string[] }).getOptionsList() }),
        readState: m => {
            const s = m as { getState(): string; getMissingState(): boolean };
            return s.getMissingState() ? undefined : s.getState();
        },
        command: (entity, value) => {
            // Match case-insensitively: the device only accepts one of its own options verbatim.
            const wanted = String(value).trim().toLowerCase();
            const option = entity.options?.find(o => o.toLowerCase() === wanted);
            if (!option) {
                return null;
            }
            const message = new pb.SelectCommandRequest();
            message.setKey(entity.key);
            message.setState(option);
            return message;
        },
    },
    {
        // Free text on the device: labels and units a satellite with a screen shows, so they can be set from
        // ioBroker instead of being fixed when the firmware is built.
        kind: 'text',
        listMessage: 'ListEntitiesTextResponse',
        stateMessage: 'TextStateResponse',
        writable: true,
        describe: m => {
            const t = m as { getMinLength(): number; getMaxLength(): number; getPattern(): string; getMode(): number };
            return {
                minLength: t.getMinLength() || undefined,
                maxLength: t.getMaxLength() || undefined,
                pattern: t.getPattern() || undefined,
                password: t.getMode() === 1, // TEXT_MODE_PASSWORD
            };
        },
        readState: m => {
            const s = m as { getState(): string; getMissingState(): boolean };
            return s.getMissingState() ? undefined : s.getState();
        },
        command: (entity, value) => {
            if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
                return null;
            }
            const text = String(value);
            // The firmware drops a value outside the limits with a log line of its own; we would never notice.
            const bytes = Buffer.byteLength(text, 'utf8');
            if ((entity.minLength && bytes < entity.minLength) || (entity.maxLength && bytes > entity.maxLength)) {
                return null;
            }
            if (entity.pattern && !matchesPattern(text, entity.pattern)) {
                return null;
            }
            const message = new pb.TextCommandRequest();
            message.setKey(entity.key);
            message.setState(text);
            return message;
        },
    },
    {
        kind: 'event',
        listMessage: 'ListEntitiesEventResponse',
        stateMessage: 'EventResponse',
        writable: false,
        describe: m => ({ eventTypes: (m as { getEventTypesList(): string[] }).getEventTypesList() }),
        readState: m => (m as { getEventType(): string }).getEventType(),
        command: () => null,
    },
    {
        kind: 'update',
        listMessage: 'ListEntitiesUpdateResponse',
        stateMessage: 'UpdateStateResponse',
        writable: true,
        readState: m => {
            const u = m as {
                getMissingState(): boolean;
                getCurrentVersion(): string;
                getLatestVersion(): string;
                getTitle(): string;
                getInProgress(): boolean;
                getProgress(): number;
                getReleaseUrl(): string;
            };
            if (u.getMissingState()) {
                return undefined;
            }
            return {
                currentVersion: u.getCurrentVersion(),
                latestVersion: u.getLatestVersion(),
                title: u.getTitle(),
                inProgress: u.getInProgress(),
                progress: float32(u.getProgress()),
                releaseUrl: u.getReleaseUrl(),
            };
        },
        command: (entity, value) => {
            const command = UPDATE_COMMANDS[String(value).trim().toLowerCase()];
            if (command === undefined || command === 0) {
                return null;
            }
            const message = new pb.UpdateCommandRequest();
            message.setKey(entity.key);
            message.setCommand(command);
            return message;
        },
    },
    {
        kind: 'mediaPlayer',
        listMessage: 'ListEntitiesMediaPlayerResponse',
        stateMessage: 'MediaPlayerStateResponse',
        writable: true,
        describe: m => {
            const player = m as {
                getSupportsPause(): boolean;
                getSupportedFormatsList?(): {
                    getFormat(): string;
                    getSampleRate(): number;
                    getNumChannels(): number;
                    getPurpose(): number;
                    getSampleBytes(): number;
                }[];
            };
            return {
                supportsPause: player.getSupportsPause(),
                formats: (player.getSupportedFormatsList?.() ?? []).map(f => ({
                    format: f.getFormat(),
                    sampleRate: f.getSampleRate(),
                    channels: f.getNumChannels(),
                    purpose: f.getPurpose() === 1 ? 'announcement' : 'default',
                    sampleBytes: f.getSampleBytes(),
                })),
            };
        },
        readState: m => {
            const p = m as { getState(): number; getVolume(): number; getMuted(): boolean };
            return { state: MEDIA_STATES[p.getState()] ?? 'none', volume: float32(p.getVolume()), muted: p.getMuted() };
        },
        command: (entity, value) => {
            const message = new pb.MediaPlayerCommandRequest();
            message.setKey(entity.key);
            // `{ url }` plays music: the media pipeline (announcement = false), which replies and announcements only
            // duck, and which play/pause/stop/volume act on. A URL as an announcement would mute everything else.
            const url = (value as { url?: unknown } | null)?.url;
            if (value && typeof value === 'object' && typeof url === 'string' && url.trim()) {
                message.setHasMediaUrl(true);
                message.setMediaUrl(url.trim());
                message.setHasAnnouncement(true);
                message.setAnnouncement(false);
                return message;
            }
            // A number is a volume (0…1), a string is one of the named commands.
            if (typeof value === 'number' || (typeof value === 'string' && /^[\d.]+$/.test(value.trim()))) {
                message.setHasVolume(true);
                message.setVolume(Math.min(1, Math.max(0, Number(value))));
                return message;
            }
            const command = MEDIA_COMMANDS[String(value).trim().toLowerCase()];
            if (command === undefined) {
                return null;
            }
            message.setHasCommand(true);
            message.setCommand(command);
            return message;
        },
    },
    {
        // An LED ring (Echo Dot with TECHO5, Voice PE) or a screen's backlight (Echo Show with TECHO5).
        kind: 'light',
        listMessage: 'ListEntitiesLightResponse',
        stateMessage: 'LightStateResponse',
        writable: true,
        describe: m => {
            const light = m as {
                getSupportedColorModesList(): number[];
                getLegacySupportsBrightness(): boolean;
                getLegacySupportsRgb(): boolean;
                getEffectsList(): string[];
            };
            // Each colour mode is a set of capabilities; the light can do what any of its modes can.
            const modes = light.getSupportedColorModesList();
            return {
                supportsBrightness:
                    modes.some(mode => (mode & CAPABILITY_BRIGHTNESS) !== 0) || light.getLegacySupportsBrightness(),
                supportsColor: modes.some(mode => (mode & CAPABILITY_RGB) !== 0) || light.getLegacySupportsRgb(),
                effects: light.getEffectsList().filter(e => e && e !== NO_EFFECT),
            };
        },
        readState: m => {
            const l = m as {
                getState(): boolean;
                getBrightness(): number;
                getColorBrightness(): number;
                getRed(): number;
                getGreen(): number;
                getBlue(): number;
                getEffect(): string;
            };
            const colorBrightness = l.getColorBrightness();
            return {
                on: l.getState(),
                brightness: Math.round(float32(l.getBrightness()) * 100),
                color: toHex(
                    l.getRed() * colorBrightness,
                    l.getGreen() * colorBrightness,
                    l.getBlue() * colorBrightness,
                ),
                effect: l.getEffect() || NO_EFFECT,
            };
        },
        command: lightCommand,
    },
    {
        // A one-shot action of the device ("Dim screen", "Show screensaver", a restart). It has no state.
        kind: 'button',
        listMessage: 'ListEntitiesButtonResponse',
        writable: true,
        command: (entity, value) => {
            // `true` presses it; so does a script's setControl without a value. A released button is no press.
            if (value === false || value === 0 || value === 'false') {
                return null;
            }
            const message = new pb.ButtonCommandRequest();
            message.setKey(entity.key);
            return message;
        },
    },
];

const BY_LIST_MESSAGE = new Map(KINDS.map(k => [k.listMessage, k]));
const BY_STATE_MESSAGE = new Map(KINDS.flatMap(k => (k.stateMessage ? [[k.stateMessage, k] as const] : [])));
const BY_KIND = new Map(KINDS.map(k => [k.kind, k]));

/**
 * ESPHome's object id for an entity name, as the firmware computes it (`EntityBase::write_object_id_to`): byte by
 * byte, a space becomes `_`, A–Z lower case, anything else outside `[-_0-9a-z]` `_`.
 */
export function esphomeObjectId(name: string): string {
    let out = '';
    for (const byte of Buffer.from(name, 'utf8')) {
        const c = byte === 0x20 ? 0x5f : byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte;
        const keep = c === 0x2d || c === 0x5f || (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x7a);
        out += keep ? String.fromCharCode(c) : '_';
    }
    return out;
}

/**
 * The state name of an entity. ESPHome 2026 (API 1.19) no longer sends `object_id` at all — only `key` and `name` —
 * so it has to be derived again (field report 2026-11-03: every control of a device ended up as
 * `satellites.<id>.controls.`, an invalid id). A Latin name gets exactly the id older firmware sent, so the
 * existing objects stay in use. A name in another script would come out as nothing but underscores under ESPHome's
 * rule, so it keeps its letters (ioBroker ids allow them); without any letter or digit the kind and key are left.
 *
 * @param announced `object_id` from the device ('' on current firmware)
 * @param name the entity's name, or the device's friendly name for an entity without one of its own
 */
export function entityObjectId(announced: string, name: string, kind: EntityKind, key: number): string {
    if (announced) {
        return announced;
    }
    // eslint-disable-next-line no-control-regex
    if (/^[\x00-\x7f]*$/.test(name) && /[a-z0-9]/i.test(name)) {
        return esphomeObjectId(name);
    }
    const unicode = name
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '_')
        .replace(/[^\p{Ll}\p{Lu}\p{Nd}_-]/gu, '_');
    if (/[\p{Ll}\p{Lu}\p{Nd}]/u.test(unicode)) {
        return unicode;
    }
    return `${kind.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)}_${key.toString(16)}`;
}

/** True when this message announces an entity kind we handle. */
export function isListEntityMessage(name: string): boolean {
    return BY_LIST_MESSAGE.has(name);
}

/** True when this message carries a state for an entity kind we handle. */
export function isEntityStateMessage(name: string): boolean {
    return BY_STATE_MESSAGE.has(name);
}

/**
 * What a write to a control state (`controls.<objectId>` or a leaf `controls.<objectId>.<leaf>`) does.
 *
 * - `send`: the value for {@link EntityRegistry.command}; absent when nothing goes to the device.
 * - `ack: 'written'`: the device reports nothing back for it (a command, a button), so the state is confirmed with
 *   the value as written once it was sent — or right away when nothing had to be sent (a released button).
 * - `ack: 'reported'`: the device reports the value it took, and that report confirms the state.
 * - `ack: 'none'`: a read-only leaf, nothing to do.
 *
 * `url` and `transcode` of a media player are no entity writes and are handled by the caller.
 */
export interface ControlWrite {
    send?: unknown;
    ack: 'written' | 'reported' | 'none';
}

/**
 * How a write to a control is carried out and confirmed, see {@link ControlWrite}.
 *
 * @param kind the kind of the entity, undefined when the satellite is not connected
 * @param leaf the leaf of a compound entity (`volume`, `install`, `on` …), '' for a plain one
 * @param value the value written
 */
export function controlWrite(kind: EntityKind | undefined, leaf: string, value: unknown): ControlWrite {
    switch (leaf) {
        case '':
            if (kind === 'button') {
                return value ? { send: true, ack: 'written' } : { ack: 'written' };
            }
            return { send: value, ack: 'reported' };
        case 'on':
        case 'brightness':
        case 'color':
        case 'effect':
            return { send: { [leaf]: value }, ack: 'reported' }; // a light
        case 'install':
        case 'check':
            // UpdateCommandRequest: install = UPDATE, check = CHECK; the device reports versions and progress, not this
            return value ? { send: leaf, ack: 'written' } : { ack: 'written' };
        case 'volume':
            return { send: value, ack: 'reported' }; // comes back in the state of the media player
        case 'command':
            return { send: value, ack: 'written' }; // play, stop …: the player reports its state, not the command
        default:
            return { ack: 'none' }; // read-only leaf of a compound entity
    }
}

/**
 * The entities of one device. Announcements arrive once after `ListEntitiesRequest`; state messages
 * arrive continuously and are matched back by `key`.
 */
export class EntityRegistry {
    private readonly byKey = new Map<number, EsphomeEntity>();
    private readonly byObjectId = new Map<string, EsphomeEntity>();

    /** Every entity the device announced, in announcement order. */
    list(): EsphomeEntity[] {
        return [...this.byKey.values()];
    }

    get(objectId: string): EsphomeEntity | undefined {
        return this.byObjectId.get(objectId);
    }

    /** Forget everything — the device re-announces after every reconnect. */
    clear(): void {
        this.byKey.clear();
        this.byObjectId.clear();
    }

    /**
     * Take a `ListEntities…Response`. Returns the entity, or null for a kind we ignore.
     *
     * @param name message name
     * @param message the announcement
     * @param deviceName the device's friendly name: an entity without a name of its own (the media player of a
     *        Voice PE) is named after the device — current firmware sends such a name empty.
     */
    addFromAnnouncement(name: string, message: unknown, deviceName = ''): EsphomeEntity | null {
        const spec = BY_LIST_MESSAGE.get(name);
        if (!spec) {
            return null;
        }
        const base = message as ListEntityMsg;
        const key = base.getKey();
        const label = base.getName() || deviceName;
        let objectId = entityObjectId(base.getObjectId(), label, spec.kind, key);
        const taken = this.byObjectId.get(objectId);
        if (taken && taken.key !== key) {
            // Two entities with the same name (on different sub-devices): keep both apart.
            objectId = `${objectId}_${key.toString(16)}`;
        }
        const entity: EsphomeEntity = {
            kind: spec.kind,
            objectId,
            key,
            name: label,
            category: CATEGORIES[base.getEntityCategory()] ?? 'none',
            icon: base.getIcon?.() || undefined,
            writable: spec.writable,
            ...spec.describe?.(message),
        };
        this.byKey.set(entity.key, entity);
        this.byObjectId.set(entity.objectId, entity);
        return entity;
    }

    /**
     * Take a `…StateResponse`. Returns the updated entity, or null when it belongs to an entity the
     * device never announced — which happens legitimately, because the device pushes the current state
     * of everything as soon as we subscribe, possibly before its announcements have arrived.
     */
    applyState(name: string, message: unknown): EsphomeEntity | null {
        const spec = BY_STATE_MESSAGE.get(name);
        if (!spec) {
            return null;
        }
        const entity = this.byKey.get((message as { getKey(): number }).getKey());
        if (!entity) {
            return null;
        }
        const value = spec.readState?.(message);
        if (value === undefined) {
            return null;
        }
        entity.value = value;
        return entity;
    }

    /**
     * Build the command message that writes `value` to `objectId`, or null when the entity is unknown,
     * read-only, or the value is not one it accepts.
     */
    command(objectId: string, value: unknown): PbMessage | null {
        const entity = this.byObjectId.get(objectId);
        if (!entity?.writable) {
            return null;
        }
        return BY_KIND.get(entity.kind)?.command(entity, value) ?? null;
    }
}
