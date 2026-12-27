/**
 * ESPHome voice satellites — the fourth transport, next to the UDP server (`voiceServer.ts`) and the
 * Wyoming endpoint (`wyoming.ts`).
 *
 * Unlike those two, this one is a **client**: an ESPHome voice satellite is a *server* that waits on
 * TCP 6053 for the home-automation controller to connect and drive it. We therefore dial out to each
 * configured device and play the role Home Assistant normally plays. That covers the ThirdReality
 * Voice & Music Assistant (Dev Edition), the Home Assistant Voice PE and any box running
 * OHF-Voice/linux-voice-assistant.
 *
 * Flow for one utterance (verified against the firmware's `src/satellite/Satellite.cpp`):
 *
 *   device  →  VoiceAssistantRequest{start, wake_word_phrase}   wake word fired on the device
 *   we      →  VoiceAssistantResponse{port:0}                   0 = audio over the API, no UDP
 *   we      →  RUN_START, WAKE_WORD_END, STT_START, STT_VAD_START
 *   device  →  VoiceAssistantAudio …                            16 kHz mono s16le, *until told to stop*
 *   we      →  STT_VAD_END                                      ← the device has no VAD of its own
 *   we      →  STT_END{text}, INTENT_START, INTENT_END, TTS_START{text}, TTS_END{url}, RUN_END
 *   device  →  fetches the URL over HTTP, plays it, VoiceAssistantAnnounceFinished
 *
 * Two consequences shape this file: end-of-speech detection is ours (`vad.ts`), and the spoken reply
 * has to be reachable over HTTP (`mediaServer.ts`) rather than streamed down the socket.
 *
 * A satellite may ask for a **second check of its wake word** (a satellite app, against false wakes by the TV):
 *
 *   device  →  VoiceAssistantRequest{start, flags: USE_WAKE_WORD, wake_word_phrase}
 *   we      →  VoiceAssistantResponse{port:0}, RUN_START, WAKE_WORD_START
 *   device  →  VoiceAssistantAudio …   from ~1.5 s *before* its detection, so the wake word is in it; no sound yet
 *   we      →  the start goes through the speech recognition (`wakeCheck.ts`), then either
 *              WAKE_WORD_END, STT_START, STT_VAD_START — now the device acknowledges the wake word — and on as above,
 *              or ERROR{wake-word-timeout}, RUN_END — dropped without a sound
 *
 * The first one also makes the **dialog mode** possible ({@link EsphomeConnection.setDialog}): the device streams as
 * long as we do not end the utterance, so while nobody speaks the detector just starts over, and every reply asks the
 * device to open its microphone again (`continue_conversation`). Talking goes on without a wake word until the mode
 * is switched off, the device is stopped, or nobody said anything for {@link DIALOG_IDLE_MS}.
 */
import * as net from 'node:net';
import {
    pb,
    encode,
    decode,
    type PbMessage,
    type AuthenticationResponse,
    type DeviceInfoResponse,
    type HelloResponse,
    type VoiceAssistantAnnounceFinished,
    type VoiceAssistantAudio,
    type VoiceAssistantConfigurationResponse,
    type VoiceAssistantEventData,
    type VoiceAssistantRequestMsg,
} from './esphomeProto';
import { NoiseClient, parseNoiseKey } from './esphomeNoise';
import { EntityRegistry, isEntityStateMessage, isListEntityMessage, type EsphomeEntity } from './esphomeEntities';
import { SpeechDetector, type CaptureEnd, type Bytes, type VadReport } from './vad';
import { prepareForStt } from './speechAudio';
import { chooseReplyFormat, encodeReply, type ExternalEncoder, type ReplyFormat } from './replyFormat';
import { levelProfile, type DiscardedCapture, type DiscardReason } from './captures';
import type { SttEngine } from './stt';
import type { SpokenInfo, TtsEngine } from './tts';
import type { SatelliteState } from './protocol';
import { confirmationTone } from './tone';
import type { WakeWordPurpose } from './wakeWordLanguage';
import { afterWakePhrase } from './wakeCheck';

/** `VoiceAssistantEvent` (api.proto) — the subset we emit. */
const EVENT = {
    ERROR: 0,
    RUN_START: 1,
    RUN_END: 2,
    STT_START: 3,
    STT_END: 4,
    INTENT_START: 5,
    INTENT_END: 6,
    TTS_START: 7,
    TTS_END: 8,
    WAKE_WORD_START: 9,
    WAKE_WORD_END: 10,
    STT_VAD_START: 11,
    STT_VAD_END: 12,
} as const;

/** `SubscribeVoiceAssistantRequest.flags`: audio over the API socket instead of a UDP side channel. */
const SUBSCRIBE_API_AUDIO = 1;
/** `VoiceAssistantRequest.flags` (`VoiceAssistantRequestFlag`): the server is to detect — here: check — the wake word. */
const REQUEST_USE_WAKE_WORD = 2;
/**
 * How much of the recording the second check of a wake word hears. The device sends ~1.5 s from before its detection
 * first, all at once; the rest is live, for a wake word the detection fired on before it was over. A recording that
 * ends earlier (the speech ended) is checked at once.
 */
const WAKE_CHECK_MS = 2000;
/** Ends a run whose wake word the check did not confirm. ESPHome takes this code silently: no error sound. */
const WAKE_REJECTED_ERROR = { code: 'wake-word-timeout', message: 'The wake word was not confirmed' };
/** ESPHome voice satellites always capture at 16 kHz mono 16-bit. */
const MIC_SAMPLE_RATE = 16000;
/**
 * Leading audio to keep out of the end-of-speech analysis. These devices acknowledge the wake word
 * with a chirp through their own speaker and hear it back on their own microphone, far louder than
 * the speech that follows. Without this the chirp alone satisfies the detector's speech test — so
 * `sawSpeech` stops meaning "somebody said something" and a false wake is billed to STT — and it
 * drags the noise floor up with it.
 *
 * Measured over four captures from a ThirdReality Voice & Music Assistant (RMS per 50 ms, remarkably
 * repeatable across all four):
 *
 *     ms    0    50   100   150   200   250   300   350   400   450   500   550   600
 *     rms  ~20 ~900 ~11k  ~19k  ~14k  ~1.3k ~990  ~780  ~610  ~370  ~330  ~165  ~180
 *
 * so the chirp is still above the gate at 500 ms and only clears it around 550–600. 600 ms is the
 * smallest value that rejects a chirp-only wake while still detecting the speech in every one of the
 * four captures, with no change to when the utterance closes. Only the analysis skips it: STT gets the audio
 * from 400 ms before the detected speech (`speechAudio.ts`), so a speaker who starts inside this window loses
 * nothing but a late gate open.
 */
const WAKE_CHIRP_MS = 600;
/** Default API port of an ESPHome device. */
export const DEFAULT_PORT = 6053;
/** Keepalive interval; two missed replies count as a dead link. */
const PING_INTERVAL_MS = 20_000;
/** Wait between reconnect attempts. Devices reboot, and a Wi-Fi speaker drops off now and then. */
const RECONNECT_MS = 10_000;
/**
 * Longest wait for the encrypted handshake. The keepalive starts only after it, so a device that took the TCP
 * connection and then went silent (switched off mid-handshake) would otherwise keep it open forever.
 */
const NOISE_HANDSHAKE_MS = 15_000;
/** Give up on a pipeline that produced no audio at all (device wedged mid-stream). */
const PIPELINE_TIMEOUT_MS = 30_000;
/** How long we wait for the device to report that it finished playing before forcing it back to idle. */
const PLAYBACK_TIMEOUT_MS = 60_000;
/**
 * Default lowest RMS that counts as speech (the noise floor can only raise the gate above it). Fits the
 * ThirdReality speaker; quieter microphones get their own value per device ({@link EsphomeDevice.speechLevel}).
 */
export const DEFAULT_SPEECH_LEVEL = 250;
/**
 * Close the microphone when nobody has started speaking this long after the wake word. Without it a false wake
 * kept the stream open for the full 12 s cap: on a ThirdReality speaker with a custom wake word that was ten
 * times in one night, each 12.6 s of an open mic (and of music ducked, if any played).
 */
const NO_SPEECH_MS = 5000;
/** The same after a follow-up question re-opened the mic: the user may need a moment to think. */
const NO_SPEECH_FOLLOW_UP_MS = 8000;
/** Silence that ends an utterance when the configuration leaves it empty. */
const DEFAULT_SILENCE_MS = 900;
/**
 * After this much speech a pause may be {@link LONG_PAUSE_FACTOR} times as long before the utterance ends: whoever
 * talks that long is dictating a request and pauses to think, while "Licht an" should still close quickly. Field
 * report 2026-11-03: "Я хочу, чтоб ты создал задачу, чтобы утром говорить мне…" was cut off right there.
 */
const LONG_REQUEST_MS = 2500;
const LONG_PAUSE_FACTOR = 1.5;
/**
 * Sound needed before a loud moment counts as speech. On vitanova (2026-11-03) a single 100 ms sound at RMS 197
 * after a false wake opened the gate (threshold 150), and Whisper made "и все просят." of the amplified silence
 * around it. The shortest real answer, "да", lasts about 250 ms.
 */
const MIN_SPEECH_MS = 200;
/**
 * Close the utterance when the device stops sending audio without ending the stream. Seen on a ThirdReality
 * speaker: the audio stopped after 2.7 s, and the satellite showed "listening" for the 30 s of
 * {@link PIPELINE_TIMEOUT_MS}. A device streams every few tens of ms while the mic is open.
 */
const STREAM_STALL_MS = 2000;
/** The same before the first audio arrives: a device needs a moment to open the microphone. */
const STREAM_START_MS = 5000;
/** How often a running capture checks for a stalled stream. */
const STALL_CHECK_MS = 250;
/** Silence threshold as a share of the speech threshold — keeps the default pair 250/150. */
const SILENCE_SHARE = 0.6;
/**
 * The firmware answers an ERROR event with a stop request of its own (`signal_stop_`). One arriving this soon after
 * our error belongs to it and needs no reply — the run is already over.
 */
const ERROR_ECHO_MS = 2000;
/**
 * What ends a run that produced no request. Home Assistant sends the same code when the speech recognition finds no
 * text, and the Voice PE firmware deliberately plays no error sound for it.
 */
const NO_TEXT_ERROR = { code: 'stt-no-text-recognized', message: 'No text recognized' };
/**
 * A dropped utterance whose loudest frame reached this share of the speech threshold was probably a voice
 * that was too quiet, not an empty room — worth telling the user where to lower the threshold.
 */
const QUIET_VOICE_SHARE = 0.4;
/**
 * Event entity of a satellite with a screen: the user answered the open question by touch, event type `yes` or `no`.
 * Pressing it is the same as saying "yes"/"no" into the open microphone — no speech recognition to get it wrong
 * (a German "Ja" came back as "Я" once).
 */
const CONFIRM_ENTITY = 'confirm_answer';
/** Select entity of a satellite with a screen: the language of the date and the hints it shows. */
const DISPLAY_LANGUAGE_ENTITY = 'display_language';
/**
 * After a reply that asks something: how long, beyond the reply's own length, the question stays open — the next
 * pipeline the device starts answers it, and so does a yes/no button press. Answering it (by voice or button) closes
 * it earlier. The wake word phrase cannot tell a follow-up from a new request: ESPHome sends the phrase of the last
 * wake word with every request, the follow-up microphone included (field report 2026-11-05).
 */
const QUESTION_OPEN_MS = 30_000;
/**
 * A button press still answers the question this long after the follow-up microphone closed: the firmware may stop
 * the microphone on the press before it reports which button it was.
 */
const CONFIRM_GRACE_MS = 3000;
/**
 * After a button answer: a follow-up microphone the device opens this soon was asked for by the question the button
 * already answered, and is closed at once (unless our reply asked something again).
 */
const IGNORE_FOLLOW_UP_MS = 15_000;
/**
 * Dialog mode: nobody spoke for this much audio — the detector starts over on the audio that keeps coming (no new pipeline,
 * the device does not notice), so its noise floor, its limits and the memory of the recording stay those of a request.
 */
const DIALOG_WINDOW_MS = 10_000;
/** Dialog mode: the longest request. */
const DIALOG_MAX_SPEECH_MS = 20_000;
/** Dialog mode ends by itself when nothing was said for this long. */
export const DIALOG_IDLE_MS = 5 * 60_000;
/** How often the dialog mode checks whether it ran idle. */
const DIALOG_CHECK_MS = 5000;
/**
 * Dialog mode, nothing recognised (a cough, the TV): a reply of this much silence ends the run and makes the device
 * open its microphone again — an ESPHome device does that only after a reply has played.
 */
const DIALOG_PAUSE_MS = 250;
/**
 * Dialog mode: once its reply has played, the device opens the microphone again by itself (ThirdReality after its
 * "continue conversation delay", 0.5 s by default). Nothing within this time: it does not listen, and the mode goes off
 * — its stop word or a tap ended the reply, or it lost the flag.
 */
const DIALOG_REOPEN_MS = 6000;
/** A reply that ended this much earlier than its length was cut on the device. */
const REPLY_CUT_MS = 500;

/** "Yes" and "no" as a button answer is passed on: the words of the satellite's language, which pi-agent also takes. */
const YES_NO: Record<string, [yes: string, no: string]> = {
    en: ['Yes', 'No'],
    de: ['Ja', 'Nein'],
    ru: ['Да', 'Нет'],
    pt: ['Sim', 'Não'],
    nl: ['Ja', 'Nee'],
    fr: ['Oui', 'Non'],
    it: ['Sì', 'No'],
    es: ['Sí', 'No'],
    pl: ['Tak', 'Nie'],
    uk: ['Так', 'Ні'],
    zh: ['是', '不'],
};

/** The word a yes/no button stands for in `language` (ISO 639-1, `zh-cn` too); English for an unknown one. */
export function yesNoWord(language: string, yes: boolean): string {
    const base = (language || 'en').trim().toLowerCase().split(/[-_]/)[0];
    return (YES_NO[base] ?? YES_NO.en)[yes ? 0 : 1];
}

/** The event type of a {@link CONFIRM_ENTITY} as yes (true) or no (false); null for anything else. */
export function confirmAnswerOf(eventType: unknown): boolean | null {
    const type = typeof eventType === 'string' ? eventType.trim().toLowerCase() : '';
    if (type === 'yes' || type === 'confirm') {
        return true;
    }
    if (type === 'no' || type === 'cancel') {
        return false;
    }
    return null;
}

/**
 * Names of the adapter's languages in that language, for a display-language select. `Intl.DisplayNames` covers the
 * rest, but a Node.js built with only English ICU data knows no "Deutsch" or "Русский".
 */
const NATIVE_LANGUAGE_NAMES: Record<string, string> = {
    en: 'english',
    de: 'deutsch',
    ru: 'русский',
    pt: 'português',
    nl: 'nederlands',
    fr: 'français',
    it: 'italiano',
    es: 'español',
    pl: 'polski',
    uk: 'українська',
    zh: '中文',
};

/**
 * The option of a display-language select that means `language`: its name in that language ("Deutsch"), in English
 * ("German") or its code ("de", "de-DE"), case ignored. Null when the device offers none of them.
 */
export function displayLanguageOption(options: string[], language: string): string | null {
    const code = (language || '').trim().toLowerCase();
    const base = code.split(/[-_]/)[0];
    if (!base) {
        return null;
    }
    const names = new Set<string>([code, base]);
    if (NATIVE_LANGUAGE_NAMES[base]) {
        names.add(NATIVE_LANGUAGE_NAMES[base]);
    }
    for (const locale of [base, 'en']) {
        try {
            const name = new Intl.DisplayNames([locale], { type: 'language' }).of(base);
            if (name) {
                names.add(name.toLocaleLowerCase(locale));
            }
        } catch {
            /* not a language code Intl knows */
        }
    }
    const norm = (option: string): string => option.trim().toLocaleLowerCase();
    return (
        options.find(o => names.has(norm(o))) ??
        options.find(o => norm(o).split(/[-_]/)[0] === base && /^[a-z]{2,3}([-_][a-z0-9]+)?$/.test(norm(o))) ??
        null
    );
}

/** The configured speech threshold of a device, or 0 for the default. Table cells may arrive as strings. */
export function speechLevelOf(device: EsphomeDevice): number {
    const level = Math.round(Number(device.speechLevel));
    return Number.isFinite(level) && level > 0 ? level : 0;
}

/** How a configured device is identified: `ip`, or `ip:port` when it does not use the default port. */
export function esphomeAddress(device: Pick<EsphomeDevice, 'ip' | 'port'>): string {
    const ip = (device.ip || '').trim().toLowerCase();
    const port = Number(device.port) || DEFAULT_PORT;
    return port === DEFAULT_PORT ? ip : `${ip}:${port}`;
}

/**
 * A MAC address as twelve lower-case hex digits, '' if it is none. ESPHome writes it with colons in the device info
 * (`A8:E2:91:51:F8:89`) and without in its mDNS announcement (`a8e29151f889`); the ThirdReality announces it with colons.
 */
export function normalizeMac(mac: unknown): string {
    const hex = (typeof mac === 'string' ? mac : '').toLowerCase().replace(/[^0-9a-f]/g, '');
    return hex.length === 12 ? hex : '';
}

/**
 * Whether a row of the table is switched on. Rows from before the column have no `enabled` and are on; a table cell
 * may arrive as a string.
 */
export function esphomeDeviceEnabled(device: Pick<EsphomeDevice, 'enabled'>): boolean {
    const enabled = device.enabled as unknown;
    return enabled !== false && enabled !== 'false' && enabled !== 0;
}

/**
 * The rows with `enabled: true` added where it is missing, so the checkbox of the table shows them as on; null if
 * every row has it already.
 */
export function withEnabledColumn<T extends Pick<EsphomeDevice, 'enabled'>>(rows: T[] | null | undefined): T[] | null {
    if (!Array.isArray(rows) || rows.every(row => !row || typeof row !== 'object' || 'enabled' in row)) {
        return null;
    }
    return rows.map(row => (row && typeof row === 'object' && !('enabled' in row) ? { ...row, enabled: true } : row));
}

/** The columns of the table that are stored encrypted (`encryptedNative` in io-package.json). */
const SECRET_COLUMNS = ['password', 'encryptionKey'] as const;

/** Mark of a value encrypted with the system secret of today; the XOR of old installations leaves none. */
const ENCRYPTED_PREFIX = '$/aes-192-cbc:';

/** `encrypt` and `decrypt` of the adapter. */
export interface SecretCodec {
    encrypt: (value: string) => string;
    decrypt: (value: string) => string;
}

/** Whether a stored value is still plain text: from before the columns were encrypted, or saved by an old admin. */
function isPlainSecret(value: string, codec: SecretCodec): boolean {
    if (value.startsWith(ENCRYPTED_PREFIX)) {
        return false;
    }
    if (codec.encrypt('x').startsWith(ENCRYPTED_PREFIX)) {
        return true;
    }
    // An old installation without the mark: "decrypting" plain text gives unprintable characters
    // eslint-disable-next-line no-control-regex
    return /[\x00-\x1f\x7f]/.test(codec.decrypt(value));
}

function mapSecrets<T>(rows: T[], change: (value: string) => string): T[] {
    return rows.map(row => {
        if (!row || typeof row !== 'object') {
            return row;
        }
        const next = { ...row } as Record<string, unknown>;
        for (const column of SECRET_COLUMNS) {
            const value = next[column];
            if (typeof value === 'string' && value) {
                next[column] = change(value);
            }
        }
        return next as T;
    });
}

/**
 * The rows of the table as they are stored, with password and key readable, whether they are stored encrypted or
 * still as plain text. `plain`: at least one is still plain text and has to be written again.
 */
export function readEsphomeRows<T extends Pick<EsphomeDevice, 'password' | 'encryptionKey'>>(
    stored: T[] | null | undefined,
    codec: SecretCodec,
): { rows: T[]; plain: boolean } {
    let plain = false;
    const rows = mapSecrets(Array.isArray(stored) ? stored : [], value => {
        if (isPlainSecret(value, codec)) {
            plain = true;
            return value;
        }
        return codec.decrypt(value);
    });
    return { rows, plain };
}

/** The rows as they have to be stored: password and key encrypted. */
export function encryptEsphomeRows<T extends Pick<EsphomeDevice, 'password' | 'encryptionKey'>>(
    rows: T[],
    codec: Pick<SecretCodec, 'encrypt'>,
): T[] {
    return mapSecrets(rows, value => codec.encrypt(value));
}

export interface EsphomeDevice {
    /** false = switched off in the table: not connected, its satellite objects stay. Missing = on. */
    enabled?: boolean;
    /** Host name or IP of the satellite. */
    ip: string;
    /** API port; empty/0 → 6053. */
    port?: number | string;
    /** API password, if one is configured on the device. */
    password?: string;
    /** Base64 key of the encrypted (Noise) API, as in the device's `api: encryption: key:`; empty = plain text. */
    encryptionKey?: string;
    /** Room this satellite belongs to (drives `satellites.<room>.*` and the answer context). */
    room?: string;
    /**
     * Lowest RMS that counts as speech on this device (empty/0 → {@link DEFAULT_SPEECH_LEVEL}). Microphone
     * levels differ a lot: a ThirdReality speaker hears normal speech at RMS 350–470, a phone running a
     * satellite app at under 200, so one fixed floor cannot fit both.
     */
    speechLevel?: number | string | null;
}

export interface EsphomeSatellitesOptions {
    devices: EsphomeDevice[];
    /** ISO-639-1 language hint for STT/TTS ('' = auto/provider default). */
    language: string;
    stt: SttEngine;
    tts: TtsEngine;
    /**
     * Produce the assistant reply for a transcribed utterance. `audioMs` is the length of the recording,
     * `vad` what the voice activity detection made of it (both for the request journal). An answer given with the
     * device's yes/no button ({@link CONFIRM_ENTITY}) comes as the yes or no word, with `button` and no recording.
     */
    answer: (
        question: string,
        ctx: {
            device: string;
            room: string;
            /** Wake word of the recording; '' = the mic was re-opened for a follow-up; absent for a button. */
            wakeWord?: string;
            /** Language the speech was recognised in: the one of the wake word ({@link wakeWordLanguage}), else `language`. */
            language?: string;
            /** Purpose of the wake word of the conversation ({@link wakeWordPurpose}); `home` without one. */
            purpose?: WakeWordPurpose;
            sttMs?: number;
            audioMs?: number;
            vad?: VadReport;
            button?: 'yes' | 'no';
        },
    ) => Promise<string>;
    /** The reply was synthesised: how long that took and how long it plays (for the request journal). */
    onSpoken?: (device: string, info: SpokenInfo) => void;
    /**
     * Language of a wake word ('' = not set, `language` applies). A wake word starts a conversation in its language:
     * speech recognition, the yes/no word of the button and the reply voice use it, and so do the follow-ups of that
     * conversation (their microphone opens without a wake word).
     */
    wakeWordLanguage?: (phrase: string, config: WakeWordConfig | null) => string;
    /**
     * Purpose of a wake word (`home` = not set). Like the language it holds for the whole conversation: a wake word
     * for free questions (`chat`) keeps its follow-ups and dialog mode free questions too.
     */
    wakeWordPurpose?: (phrase: string, config: WakeWordConfig | null) => WakeWordPurpose;
    /** Optional STT vocabulary hints (device/room names) to bias recognition; re-read per utterance. */
    /** `language`: the one the recognition listens in (the wake word's), for the names in it */
    getHints?: (language: string) => string[] | Promise<string[]>;
    /** Where spoken replies are published for the device to fetch. */
    media: MediaHost;
    /**
     * Host the device should call back on. Empty → the local address of our socket to that device,
     * which is automatically the right interface on a multi-homed host.
     */
    mediaHost?: string;
    /** Silence that ends an utterance, in ms ('' / 0 → the detector default). */
    silenceMs?: number;
    /** Longest wait for the encrypted handshake, in ms (0 / absent → {@link NOISE_HANDSHAKE_MS}); tests shorten it. */
    handshakeTimeoutMs?: number;
    log: ioBroker.Logger;
    /**
     * Notified on every satellite state transition (idle/listening/processing/speaking/offline). `host` is the
     * configured address (`ip`, or `ip:port` for another port than 6053), so the adapter can tell which table row
     * a satellite belongs to.
     */
    onStatus?: (device: string, room: string, state: SatelliteState | 'offline', host: string) => void;
    /**
     * Writes replies as MP3 or Opus, for a media player that takes nothing else (ffmpeg in the adapter). Without it
     * such a device gets FLAC or WAV if it lists one of them, and a warning otherwise.
     */
    encodeAudio?: ExternalEncoder;
    /** Notified with the device's wake-word configuration, on connect and after every change. */
    onWakeWords?: (device: string, room: string, config: WakeWordConfig) => void;
    /** Notified once per connect with everything the device exposes besides the voice pipeline. */
    onEntities?: (device: string, room: string, entities: EsphomeEntity[]) => void;
    /** Notified whenever one of those entities changes (and once per entity right after connecting). */
    onEntityState?: (device: string, room: string, entity: EsphomeEntity) => void;
    /** True when the reply asks something back, so the device should re-open its mic without a wake word. */
    expectsFollowUp?: (answer: string, device: string) => boolean;
    /**
     * A recording that never became a request: dropped as silence, or returned empty by the speech recognition.
     * For diagnosis (the adapter stores it when asked to); absent → nothing is kept.
     */
    onDiscarded?: (capture: DiscardedCapture) => void;
    /**
     * The dialog mode of a satellite changed — also by itself: the device was stopped, went offline, nothing was said
     * for {@link DIALOG_IDLE_MS}, or its pipeline failed.
     */
    onDialog?: (device: string, room: string, on: boolean, reason: DialogChange) => void;
    /**
     * Custom wake words to offer the devices, re-read for every configuration request. The device lists
     * them next to its own and downloads one (from the media server) only when it is selected.
     */
    externalWakeWords?: () => ExternalWakeWordOffer[];
}

/** Why the dialog mode of a satellite changed. */
export type DialogChange = 'command' | 'idle' | 'stop' | 'no-listen' | 'offline' | 'error';

/** A custom wake word as offered to the devices; the files are on the media server under `path`. */
export interface ExternalWakeWordOffer {
    id: string;
    phrase: string;
    languages: string[];
    /** Size of the `.tflite` in bytes. */
    size: number;
    /** SHA-256 of the `.tflite`, lower-case hex. */
    sha256: string;
    /** URL path of the JSON config, e.g. `/wakeword/hey_hannah_1a2b3c4d.json`; the model sits next to it. */
    path: string;
}

/** How many wake words an ESPHome device with microWakeWord listens for at once, although it reports 1. */
export const ESPHOME_ACTIVE_WAKE_WORDS = 2;

/** `manufacturer` of the device info of the ESPHome firmware on an ESP32, the only chip microWakeWord runs on. */
export const ESPHOME_ESP32 = 'Espressif';

/**
 * The number of wake words that may be active at once. The ESPHome firmware on an ESP32 (`voice_assistant.cpp`,
 * 2026.10) reports `max_active_wake_words = 1` for microWakeWord, but its `on_set_configuration` enables every id it
 * is sent, and microWakeWord runs all enabled models side by side (like the Home Assistant Voice PE). Two wake words
 * are what a household needs that gives each of its two languages its own one (`wakeWordLanguages`). Every other
 * device keeps what it reports (linux-voice-assistant, ThirdReality and others may really mean 1).
 *
 * @param reported - `max_active_wake_words` of the device
 * @param manufacturer - `manufacturer` of its device info ('' = not known yet)
 */
export function activeWakeWordLimit(reported: number, manufacturer: string): number {
    return reported === 1 && manufacturer === ESPHOME_ESP32 ? ESPHOME_ACTIVE_WAKE_WORDS : reported;
}

/** What a device reports about its wake words: what the firmware ships plus the custom ones we offered. */
export interface WakeWordConfig {
    /** Ids currently listening, e.g. `['okay_nabu']`. */
    active: string[];
    /** Every wake word the device can use, with the spoken phrase and the languages it was trained on. */
    available: { id: string; phrase: string; languages: string[] }[];
    /** How many may listen at once — 2 on the ThirdReality speaker, which has a sensitivity per slot. */
    max: number;
    /**
     * Whether the device takes the wake words offered from ioBroker: true = it lists offered ones, false = it was
     * offered some and listed none of them (its firmware has no external wake words, like the Android app),
     * undefined = nothing was offered yet.
     */
    ownWords?: boolean;
}

/** One configuration request in flight, see {@link EsphomeConnection.configChecks}. */
interface ConfigCheck {
    /** Ids a preceding `SetConfiguration` asked for — warned about if the answer lacks them; null = just a read. */
    check: string[] | null;
    /** Ids of the wake words this request offered. */
    offered: string[];
    /** Called with the answer, or with null when the connection went away before it came. */
    done?: (config: WakeWordConfig | null) => void;
}

/** `VoiceAssistantTimerEvent` in api.proto. */
export const TIMER_EVENT = { started: 0, updated: 1, cancelled: 2, finished: 3 } as const;

/** One assistant timer, as the device wants to hear about it. */
export interface TimerEvent {
    type: keyof typeof TIMER_EVENT;
    id: string;
    name: string;
    totalSeconds: number;
    secondsLeft: number;
    /** False once it has finished or been cancelled — the device clears its ring on that. */
    active: boolean;
}

/** The slice of `MediaServer` this module needs (kept narrow so tests can pass a stub). */
export interface MediaHost {
    port: number;
    publish(body: Buffer, contentType?: string, ttlMs?: number): string;
}

/**
 * All configured ESPHome satellites. Owns one connection per device and offers the same surface the
 * adapter already uses for the UDP server: `devices()` and `announce()`.
 */
export class EsphomeSatellites {
    private readonly connections: EsphomeConnection[] = [];

    constructor(private readonly opts: EsphomeSatellitesOptions) {}

    async start(): Promise<void> {
        for (const device of this.opts.devices) {
            if (!device.ip?.trim()) {
                continue;
            }
            const connection = new EsphomeConnection(device, this.opts);
            this.connections.push(connection);
            connection.start();
        }
        if (!this.connections.length) {
            this.opts.log.warn('ESPHome satellites enabled, but no device addresses are configured.');
        }
        return Promise.resolve();
    }

    async stop(): Promise<void> {
        await Promise.all(this.connections.map(c => c.stop()));
        this.connections.length = 0;
    }

    /** Device names of the satellites currently connected. */
    devices(): string[] {
        return this.connections.filter(c => c.online).map(c => c.deviceName);
    }

    /** MAC address of the device of a table row (`esphomeAddress`), once it connected; '' before. */
    macOf(address: string): string {
        return this.connections.find(c => c.address === address)?.mac || '';
    }

    /** Wake-word configuration of one connected satellite, or null if it is unknown/offline. */
    wakeWords(device: string): WakeWordConfig | null {
        return this.connections.find(c => c.online && c.deviceName === device)?.wakeWordConfig ?? null;
    }

    /**
     * Choose which wake words listen on one satellite. Ids come from {@link WakeWordConfig.available};
     * the device stores the selection itself, so it survives a restart of the adapter.
     *
     * @param device device name
     * @param ids wake-word ids to listen for
     * @param onAnswer gets the configuration the device answers with (null: the connection dropped before)
     * @returns false when the satellite is not connected
     */
    setWakeWords(device: string, ids: string[], onAnswer?: (config: WakeWordConfig | null) => void): boolean {
        const target = this.connections.find(c => c.online && c.deviceName === device);
        if (!target) {
            return false;
        }
        target.setWakeWords(ids, onAnswer);
        return true;
    }

    /**
     * Offer the current custom wake words to every connected satellite again — after one was uploaded
     * or deleted. Each device answers with its new configuration (→ `onWakeWords`).
     */
    refreshWakeWords(): number {
        const online = this.connections.filter(c => c.online);
        online.forEach(c => c.requestWakeWordConfig());
        return online.length;
    }

    /** Everything one satellite exposes besides the voice pipeline (gain, noise suppression, …). */
    entities(device: string): EsphomeEntity[] {
        return this.connections.find(c => c.online && c.deviceName === device)?.entities.list() ?? [];
    }

    /**
     * Write one of those entities. Returns false when the satellite is offline, the entity is unknown
     * or read-only, or the value is not one the device accepts.
     */
    setEntity(device: string, objectId: string, value: unknown): boolean {
        const target = this.connections.find(c => c.online && c.deviceName === device);
        return target ? target.setEntity(objectId, value) : false;
    }

    /**
     * Absolute URL of a path on our media server (a live stream) with a host `device` can reach — the local end of
     * its connection unless a media host is configured. null when it is offline.
     */
    mediaUrl(device: string, path: string): string | null {
        const target = this.connections.find(c => c.online && c.deviceName === device);
        return target ? target.mediaUrl(path) : null;
    }

    /**
     * Switch the dialog mode of one satellite: after every reply it listens again without a wake word. Switched on
     * while the satellite is idle, `open` is played and the microphone opens after it (a request in progress re-opens
     * it with its reply). False when the satellite is not connected.
     */
    setDialog(device: string, on: boolean, open?: { pcm: Buffer; sampleRate: number }): boolean {
        const target = this.connections.find(c => c.online && c.deviceName === device);
        if (!target) {
            return false;
        }
        target.setDialog(on, 'command', open);
        return true;
    }

    /** Whether a satellite is in dialog mode. */
    dialog(device: string): boolean {
        return !!this.connections.find(c => c.online && c.deviceName === device)?.dialog;
    }

    /**
     * Mirror an assistant timer onto the satellites so they can show it on their own LED ring and ring
     * it themselves. `device` null broadcasts. Returns how many devices were told.
     */
    timerEvent(device: string | null, event: TimerEvent): number {
        const targets = this.connections.filter(c => c.online && (!device || c.deviceName === device));
        targets.forEach(c => c.sendTimerEvent(event));
        return targets.length;
    }

    /**
     * Play a ready PCM buffer on one satellite (by device name) or all of them. Returns how many
     * devices it was handed to.
     *
     * With `startConversation` the device opens its microphone as soon as the clip has played, without
     * a wake word — that is how a question gets its answer (see `PendingQuestions`).
     */
    async announce(device: string | null, pcm: Buffer, sampleRate: number, startConversation = false): Promise<number> {
        const targets = this.connections.filter(c => c.online && (!device || c.deviceName === device));
        if (!targets.length) {
            return 0;
        }
        await Promise.all(
            targets.map(c =>
                c
                    .announce(pcm, sampleRate, startConversation, '', true, true)
                    .catch(e => this.opts.log.warn(`announce to ${c.deviceName} failed: ${(e as Error).message}`)),
            ),
        );
        return targets.length;
    }
}

/** State of the utterance currently being captured. */
interface Capture {
    chunks: Buffer[];
    detector: SpeechDetector;
    conversationId: string;
    /** Wake word that opened this capture; '' when the mic was re-opened for a follow-up/question. */
    wakeWord: string;
    /** The mic was re-opened for a reply that asked something: a yes/no button press answers it too. */
    answersQuestion: boolean;
    timer: NodeJS.Timeout;
    /** Watches for a device that stops sending audio without ending the stream. */
    stallCheck: NodeJS.Timeout;
    startedAt: number;
    /** When the last audio arrived; 0 = none yet. */
    lastAudioAt: number;
    closed: boolean;
    /** Opened in dialog mode: while nobody speaks, the detector starts over instead of ending the run. */
    dialog: boolean;
    /**
     * Second check of the wake word ({@link REQUEST_USE_WAKE_WORD}): `none` = not asked for, `pending` = collecting
     * the start of the recording, `running` = the speech recognition hears it, `passed` = confirmed.
     */
    wakeCheck: 'none' | 'pending' | 'running' | 'passed';
    /** How the recording ended while its wake word was not confirmed yet — acted on once it is. */
    pendingEnd?: CaptureEnd;
    /** The recording starts with the wake word (said in one breath with the request): it is cut from the text. */
    stripWake: boolean;
    /** What the check heard, for the trace and the diagnosis recording. */
    wakeCheckReport?: VadReport['wakeCheck'];
}

/** One satellite: socket lifecycle, handshake, and the voice pipeline. */
class EsphomeConnection {
    /** Device name as reported by the device; falls back to its address until the handshake answers. */
    deviceName: string;
    online = false;
    /** Last wake-word configuration the device reported; null until the handshake answers. */
    wakeWordConfig: WakeWordConfig | null = null;
    /**
     * Language of the conversation going on ({@link EsphomeSatellitesOptions.wakeWordLanguage}); '' = `language`.
     * Set by the wake word that starts a conversation; its follow-ups (a question asked, dialog mode) keep it.
     * Back to '' for a microphone without a wake word outside a conversation, when dialog mode ends, and for a
     * question or dialog mode started from ioBroker: those are spoken in the voice language.
     */
    private conversationLanguage = '';
    /**
     * Purpose of the conversation going on ({@link EsphomeSatellitesOptions.wakeWordPurpose}): set and kept like
     * {@link conversationLanguage}. `chat` = a wake word for free questions only.
     */
    private conversationPurpose: WakeWordPurpose = 'home';
    /** `manufacturer` of the device info: "Espressif" = the ESPHome firmware on an ESP32 ({@link activeWakeWordLimit}) */
    private manufacturer = '';
    /** The raised wake word limit was logged (once per device) */
    private limitLogged = false;
    /**
     * Phrase of the last pipeline start. ESPHome never clears it: a follow-up carries the phrase of the wake word
     * before it. A different phrase is therefore a wake word just said.
     */
    private lastWakePhrase = '';
    /**
     * One entry per configuration request in flight, in send order (the device answers each one, in
     * order). The read-back is the only failure signal the device gives.
     */
    private configChecks: ConfigCheck[] = [];
    /** {@link WakeWordConfig.ownWords} of the last answer — kept for answers to requests without offers. */
    private previousOwnWords: boolean | undefined;
    /** Everything else the device exposes — rebuilt from scratch on every reconnect. */
    readonly entities = new EntityRegistry();

    private readonly host: string;
    private readonly port: number;
    private readonly room: string;

    private socket: net.Socket | null = null;
    private rx: Bytes = Buffer.alloc(0);
    private pingTimer: NodeJS.Timeout | null = null;
    private handshakeTimer: NodeJS.Timeout | null = null;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private missedPings = 0;
    private stopping = false;
    private capture: Capture | null = null;
    private playbackTimer: NodeJS.Timeout | null = null;
    private readonly password: string;
    /** The configured encryption key ('' = plain text) and, once checked in {@link start}, its bytes. */
    private readonly encryptionKey: string;
    private psk: Buffer | null = null;
    /** Noise session of the current connection; null = plain text. */
    private noise: NoiseClient | null = null;
    /** Last error of the encrypted transport: a wrong key is logged as a warning once, not on every reconnect. */
    private lastNoiseError = '';
    /** Configured speech threshold, 0 = {@link DEFAULT_SPEECH_LEVEL}. */
    private readonly speechLevel: number;
    /** `ip`, or `ip:port` for another port than the default — how the adapter recognises the table row. */
    readonly address: string;
    /** MAC address from the device info ({@link normalizeMac}), '' until the device answered once. */
    mac = '';
    /** The device's friendly name, for entities without a name of their own. */
    private friendlyName = '';
    /**
     * Number of the current pipeline run. A run whose number is no longer current was ended — the device asked to
     * stop, started over, or went away — and whatever STT, answer or TTS is still in flight for it stays silent.
     */
    private run = 0;
    /** From RUN_START until we sent RUN_END: the device waits for that RUN_END. */
    private runOpen = false;
    /** When we last sent an ERROR event (see {@link ERROR_ECHO_MS}). */
    private errorSentAt = 0;
    /** The reply format last reported in the log, to log it again only when it changes. */
    private loggedFormat = '';
    /**
     * The last reply asked something (`continue_conversation`, or an announcement with `start_conversation`): until
     * when the next request of the device, or a yes/no button press, answers it. 0 = no open question.
     */
    private questionUntil = 0;
    /** After a button answer: until when a follow-up microphone is the stale one of the answered question. */
    private ignoreFollowUpUntil = 0;
    /** When a yes/no button press last answered a question. */
    private buttonAt = 0;
    /** When the device last asked to stop (`VoiceAssistantRequest{start:false}`). */
    private stoppedAt = 0;
    /** The display language was compared with ours since the last connect. */
    private displayLanguageChecked = false;
    /** Dialog mode: every reply opens the microphone again, see {@link setDialog}. */
    private dialogOn = false;
    /** Dialog mode: when something was last recognised (or the mode was switched on). */
    private dialogHeardAt = 0;
    private dialogTimer: NodeJS.Timeout | null = null;
    /** Dialog mode: when the last reply went out (0 = none pending) and how long it is. */
    private dialogReplyAt = 0;
    private dialogReplyMs = 0;
    /** Dialog mode: waits for the device to listen again after its reply, see {@link onReplyPlayed}. */
    private dialogReopenTimer: NodeJS.Timeout | null = null;

    constructor(
        device: EsphomeDevice,
        private readonly opts: EsphomeSatellitesOptions,
    ) {
        this.host = device.ip.trim();
        this.port = Number(device.port) || DEFAULT_PORT;
        this.room = (device.room || '').trim();
        this.password = device.password || '';
        this.encryptionKey = (device.encryptionKey || '').trim();
        this.speechLevel = speechLevelOf(device);
        this.address = esphomeAddress(device);
        this.deviceName = this.host;
    }

    // ── lifecycle ───────────────────────────────────────────────────────────────────────────────────

    start(): void {
        if (this.encryptionKey) {
            try {
                this.psk = parseNoiseKey(this.encryptionKey);
            } catch (e) {
                this.opts.log.error(`ESPHome ${this.host}: ${(e as Error).message}`);
                return;
            }
        }
        this.connect();
    }

    async stop(): Promise<void> {
        this.stopping = true;
        this.clearTimers();
        this.abortCapture();
        const socket = this.socket;
        this.socket = null;
        if (socket) {
            try {
                socket.write(this.frame(new pb.DisconnectRequest()));
            } catch {
                /* socket already gone (or the noise handshake unfinished) — nothing to say goodbye on */
            }
            socket.destroy();
        }
        this.setOffline();
        return Promise.resolve();
    }

    private connect(): void {
        if (this.stopping) {
            return;
        }
        this.rx = Buffer.alloc(0);
        this.missedPings = 0;
        // The device re-announces everything after a reconnect, and the keys are not stable across
        // reboots, so starting from a clean slate is the only safe option.
        this.entities.clear();
        this.dropConfigChecks();
        this.displayLanguageChecked = false;
        const noise = this.psk ? new NoiseClient(this.psk) : null;
        this.noise = noise;

        const socket = net.createConnection({ host: this.host, port: this.port }, () => {
            this.opts.log.debug(`ESPHome ${this.host}:${this.port} connected${noise ? ' (encrypted)' : ''}`);
            if (noise) {
                socket.write(noise.start()); // the API handshake follows in onData, once the device answered
                const ms = this.opts.handshakeTimeoutMs || NOISE_HANDSHAKE_MS;
                this.handshakeTimer = setTimeout(() => {
                    this.handshakeTimer = null;
                    if (this.socket === socket && !noise.ready) {
                        this.noiseProblem(`no answer to the encrypted handshake within ${ms / 1000} s`);
                        socket.destroy();
                    }
                }, ms);
                this.handshakeTimer.unref();
            } else {
                this.handshake();
            }
        });
        this.socket = socket;
        socket.setNoDelay(true);

        socket.on('data', data => this.onData(data));
        socket.on('error', e => {
            // A satellite that is switched off is normal, so this is not an error-level event.
            this.opts.log.debug(`ESPHome ${this.host}: ${e.message}`);
        });
        socket.on('close', () => {
            if (this.socket === socket) {
                this.socket = null;
                this.onDisconnected();
            }
        });
    }

    private onDisconnected(): void {
        this.clearTimers();
        this.abortCapture();
        // A reply still being worked out must not land on the next connection, in the middle of another run.
        this.run++;
        this.runOpen = false;
        this.questionUntil = 0;
        this.ignoreFollowUpUntil = 0;
        this.setDialog(false, 'offline');
        if (this.online) {
            this.opts.log.info(`ESPHome satellite offline: ${this.deviceName}`);
        }
        this.setOffline();
        this.scheduleReconnect();
    }

    private scheduleReconnect(): void {
        if (this.stopping || this.reconnectTimer) {
            return;
        }
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, RECONNECT_MS);
        this.reconnectTimer.unref();
    }

    private clearTimers(): void {
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
        this.clearHandshakeTimer();
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.playbackTimer) {
            clearTimeout(this.playbackTimer);
            this.playbackTimer = null;
        }
        if (this.dialogTimer) {
            clearInterval(this.dialogTimer);
            this.dialogTimer = null;
        }
        this.cancelDialogReopen();
    }

    private clearHandshakeTimer(): void {
        if (this.handshakeTimer) {
            clearTimeout(this.handshakeTimer);
            this.handshakeTimer = null;
        }
    }

    /** A problem of the encrypted transport: a warning the first time, then debug — the reconnect would repeat it forever. */
    private noiseProblem(error: string): void {
        if (error !== this.lastNoiseError) {
            this.lastNoiseError = error;
            this.opts.log.warn(`ESPHome ${this.host}: ${error}`);
        } else {
            this.opts.log.debug(`ESPHome ${this.host}: ${error}`);
        }
    }

    private setOffline(): void {
        this.dropConfigChecks();
        if (this.online) {
            this.online = false;
            this.opts.onStatus?.(this.deviceName, this.room, 'offline', this.address);
        }
    }

    /** Forget the configuration requests in flight: their answers will not come over this connection. */
    private dropConfigChecks(): void {
        const pending = this.configChecks;
        this.configChecks = [];
        pending.forEach(c => c.done?.(null));
    }

    private status(state: SatelliteState): void {
        this.opts.onStatus?.(this.deviceName, this.room, state, this.address);
    }

    // ── protocol plumbing ───────────────────────────────────────────────────────────────────────────

    private send(message: PbMessage): void {
        const socket = this.socket;
        if (!socket || socket.destroyed) {
            return;
        }
        try {
            socket.write(this.frame(message));
        } catch (e) {
            this.opts.log.debug(`ESPHome ${this.deviceName}: send failed — ${(e as Error).message}`);
        }
    }

    /** One message as a frame of the transport in use. */
    private frame(message: PbMessage): Buffer {
        return this.noise ? this.noise.encode(message) : encode(message);
    }

    private onData(data: Buffer): void {
        this.rx = this.rx.length ? Buffer.concat([this.rx, data]) : data;
        let frames;
        let handshakeDone = false;
        try {
            if (this.noise) {
                ({ frames, rest: this.rx, handshakeDone } = this.noise.decode(this.rx));
            } else {
                ({ frames, rest: this.rx } = decode(this.rx));
            }
        } catch (e) {
            const error = (e as Error).message;
            if (this.noise) {
                this.noiseProblem(error);
            } else {
                this.opts.log.error(`ESPHome ${this.deviceName}: ${error}`);
            }
            this.socket?.destroy();
            return;
        }
        if (handshakeDone && this.noise) {
            this.clearHandshakeTimer();
            this.lastNoiseError = '';
            const name = this.noise.serverName;
            this.opts.log.debug(`ESPHome ${this.host}: encrypted session with ${name || 'the device'}`);
            if (name && this.deviceName !== this.host && name !== this.deviceName) {
                this.opts.log.debug(`ESPHome ${this.host}: the device calls itself ${name}, not ${this.deviceName}`);
            }
            this.handshake();
        }
        for (const frame of frames) {
            if (frame.error) {
                this.opts.log.debug(`ESPHome ${this.deviceName}: cannot parse ${frame.name}`);
                continue;
            }
            if (!frame.name || !frame.message) {
                continue; // unknown id — already skipped by its declared length
            }
            try {
                this.onMessage(frame.name, frame.message);
            } catch (e) {
                this.opts.log.warn(
                    `ESPHome ${this.deviceName}: ${frame.name} handler failed — ${(e as Error).message}`,
                );
            }
        }
    }

    private handshake(): void {
        const hello = new pb.HelloRequest();
        hello.setClientInfo('ioBroker.assistant');
        hello.setApiVersionMajor(1);
        hello.setApiVersionMinor(10);
        this.send(hello);

        // ESPHome 2026.1 removed the API password (it authenticates on Hello), but older firmware checks a configured
        // one over the encrypted API too. Plain text sends it always, as it did before; encrypted only when there is
        // one, so a device without a password gets nothing it does not expect.
        if (!this.noise || this.password) {
            const auth = new pb.AuthenticationRequest();
            auth.setPassword(this.password);
            this.send(auth);
        }

        this.send(new pb.DeviceInfoRequest());
        // Ask for the entity announcements *before* subscribing to their states: a state message whose
        // entity we have not seen yet has nothing to attach to and is dropped.
        this.send(new pb.ListEntitiesRequest());
        this.send(new pb.SubscribeStatesRequest());

        const subscribe = new pb.SubscribeVoiceAssistantRequest();
        subscribe.setSubscribe(true);
        subscribe.setFlags(SUBSCRIBE_API_AUDIO);
        this.send(subscribe);

        this.requestWakeWordConfig();

        this.pingTimer = setInterval(() => {
            if (++this.missedPings > 2) {
                this.opts.log.info(`ESPHome ${this.deviceName}: no reply to keepalive — reconnecting`);
                this.socket?.destroy();
                return;
            }
            this.send(new pb.PingRequest());
        }, PING_INTERVAL_MS);
        this.pingTimer.unref();
    }

    private onMessage(name: string, message: unknown): void {
        switch (name) {
            case 'HelloResponse': {
                const hello = message as HelloResponse;
                this.opts.log.debug(
                    `ESPHome ${this.host}: ${hello.getServerInfo()} (API ${hello.getApiVersionMajor()}.${hello.getApiVersionMinor()})`,
                );
                return;
            }

            case 'AuthenticationResponse':
                if ((message as AuthenticationResponse).getInvalidPassword()) {
                    this.opts.log.error(
                        `ESPHome ${this.host}: API password rejected — check the device's password in the settings.`,
                    );
                    this.socket?.destroy();
                }
                return;

            case 'DeviceInfoResponse': {
                const info = message as DeviceInfoResponse;
                this.deviceName = info.getName() || this.host;
                this.friendlyName = info.getFriendlyName?.() || info.getName() || '';
                this.manufacturer = info.getManufacturer?.() || '';
                this.mac = normalizeMac(info.getMacAddress?.()) || this.mac;
                this.online = true;
                this.opts.log.info(
                    `ESPHome satellite online: ${this.deviceName} (${info.getModel()}) @ ${this.host}${this.room ? `, room ${this.room}` : ''}`,
                );
                this.status('idle');
                return;
            }

            case 'VoiceAssistantConfigurationResponse': {
                const config = message as VoiceAssistantConfigurationResponse;
                // A custom wake word the device already downloaded is listed twice: once from its own
                // model folder and once from our offer.
                const seen = new Set<string>();
                const requested = this.configChecks.shift();
                this.wakeWordConfig = {
                    active: config.getActiveWakeWordsList(),
                    available: config
                        .getAvailableWakeWordsList()
                        .map(w => ({
                            id: w.getId(),
                            phrase: w.getWakeWord(),
                            languages: w.getTrainedLanguagesList(),
                        }))
                        .filter(w => !seen.has(w.id) && !!seen.add(w.id)),
                    max: activeWakeWordLimit(config.getMaxActiveWakeWords(), this.manufacturer),
                };
                // The device replaces its offered list with every request and lists what it took; one that lists
                // none of the offered words cannot take them. A request without offers says nothing about that.
                const offered = requested?.offered ?? [];
                const ownWords = offered.length
                    ? offered.some(id => this.wakeWordConfig?.available.some(w => w.id === id))
                    : this.previousOwnWords;
                this.wakeWordConfig.ownWords = ownWords;
                if (ownWords === false && this.previousOwnWords !== false) {
                    this.opts.log.info(
                        `ESPHome ${this.deviceName}: does not take wake words from ioBroker — it lists none of the ` +
                            `offered ones (${offered.join(', ')}), only its own`,
                    );
                }
                this.previousOwnWords = ownWords;
                if (this.wakeWordConfig.max !== config.getMaxActiveWakeWords() && !this.limitLogged) {
                    this.limitLogged = true;
                    this.opts.log.info(
                        `ESPHome ${this.deviceName}: allowing ${this.wakeWordConfig.max} active wake words — the firmware ` +
                            `reports ${config.getMaxActiveWakeWords()}, but microWakeWord on an ESP32 runs every one it is sent`,
                    );
                }
                const active = this.wakeWordConfig.active.join(', ') || '(none active)';
                const available = this.wakeWordConfig.available.map(w => w.id);
                this.opts.log.info(
                    `ESPHome ${this.deviceName}: wake words ${active}${available.length ? ` (available: ${available.join(', ')})` : ''}`,
                );
                const missing = requested?.check?.filter(id => !this.wakeWordConfig?.active.includes(id)) ?? [];
                if (missing.length) {
                    // The device answers a model it cannot fetch or load with silence, not an error.
                    const why =
                        ownWords === false
                            ? 'The device does not take wake words from ioBroker, only its own.'
                            : `For an uploaded wake word the device must reach ${this.mediaUrl('/')} and the model ` +
                              `must be a microWakeWord .tflite.`;
                    this.opts.log.warn(
                        `ESPHome ${this.deviceName}: could not activate wake word(s) ${missing.join(', ')}. ${why}`,
                    );
                }
                this.opts.onWakeWords?.(this.deviceName, this.room, this.wakeWordConfig);
                requested?.done?.(this.wakeWordConfig);
                return;
            }

            case 'VoiceAssistantRequest':
                this.onPipelineRequest(message as VoiceAssistantRequestMsg);
                return;

            case 'VoiceAssistantAudio':
                this.onAudio(message as VoiceAssistantAudio);
                return;

            case 'VoiceAssistantAnnounceFinished':
                if (this.playbackTimer) {
                    clearTimeout(this.playbackTimer);
                    this.playbackTimer = null;
                }
                this.opts.log.debug(
                    `ESPHome ${this.deviceName}: playback finished (success=${(message as VoiceAssistantAnnounceFinished).getSuccess()})`,
                );
                this.status('idle');
                this.onReplyPlayed();
                return;

            case 'PingRequest':
                this.send(new pb.PingResponse());
                return;

            case 'PingResponse':
                this.missedPings = 0;
                return;

            case 'GetTimeRequest': {
                // The device has no RTC and syncs its clock from us — its timer ring depends on it.
                const time = new pb.GetTimeResponse();
                time.setEpochSeconds(Math.floor(Date.now() / 1000));
                this.send(time);
                return;
            }

            case 'DisconnectRequest':
                this.send(new pb.DisconnectResponse());
                this.socket?.destroy();
                return;

            case 'ListEntitiesDoneResponse': {
                const list = this.entities.list();
                if (list.length) {
                    this.opts.log.debug(
                        `ESPHome ${this.deviceName}: ${list.length} entities — ${list.map(e => e.objectId).join(', ')}`,
                    );
                }
                this.opts.onEntities?.(this.deviceName, this.room, list);
                return;
            }

            default:
                if (isListEntityMessage(name)) {
                    this.entities.addFromAnnouncement(name, message, this.friendlyName);
                } else if (isEntityStateMessage(name)) {
                    const entity = this.entities.applyState(name, message);
                    if (entity) {
                        this.opts.onEntityState?.(this.deviceName, this.room, entity);
                        this.onEntityChange(entity);
                    }
                }
                return;
        }
    }

    /** Entities of a satellite with a screen that take part in the conversation (see {@link CONFIRM_ENTITY}). */
    private onEntityChange(entity: EsphomeEntity): void {
        if (entity.objectId === CONFIRM_ENTITY && entity.kind === 'event') {
            this.onConfirmButton(entity.value);
        } else if (entity.objectId === DISPLAY_LANGUAGE_ENTITY && entity.kind === 'select') {
            // Once per connect, with the state the device reports on subscribing: a language the user picks on the
            // device afterwards stays until the next connect (a change of the voice language restarts the adapter).
            if (!this.displayLanguageChecked) {
                this.displayLanguageChecked = true;
                this.syncDisplayLanguage(entity);
            }
        }
    }

    /** Show the device's screen in the voice language, if it offers that language. */
    private syncDisplayLanguage(entity: EsphomeEntity): void {
        const language = this.opts.language;
        if (!language) {
            return;
        }
        const option = displayLanguageOption(entity.options ?? [], language);
        if (!option) {
            this.opts.log.debug(
                `ESPHome ${this.deviceName}: ${DISPLAY_LANGUAGE_ENTITY} has no option for "${language}" ` +
                    `(${(entity.options ?? []).join(', ')})`,
            );
            return;
        }
        if (entity.value === option) {
            return;
        }
        const shown = typeof entity.value === 'string' ? entity.value : '?';
        this.opts.log.info(`ESPHome ${this.deviceName}: display language ${shown} → ${option}`);
        this.setEntity(DISPLAY_LANGUAGE_ENTITY, option);
    }

    /** Whether a yes/no button press now answers a question the last reply asked. */
    private questionOpen(): boolean {
        return !!this.capture?.answersQuestion || Date.now() < this.questionUntil;
    }

    /**
     * The user pressed yes or no on the device's screen. While a reply waits for an answer that is the answer: the
     * microphone opened for it is closed, the yes or no word goes on as the user's reply (pi-agent decides its
     * confirmation on it like on a spoken one), and the reply to that is announced on this device.
     */
    private onConfirmButton(eventType: unknown): void {
        const yes = confirmAnswerOf(eventType);
        if (yes === null) {
            this.opts.log.debug(
                `ESPHome ${this.deviceName}: ${CONFIRM_ENTITY} "${String(eventType)}" — not yes/no, ignored`,
            );
            return;
        }
        if (!this.questionOpen()) {
            this.opts.log.debug(
                `ESPHome ${this.deviceName}: ${CONFIRM_ENTITY} "${yes ? 'yes' : 'no'}" without an open question — ignored`,
            );
            return;
        }
        this.questionUntil = 0;
        // Pressed while the question still played: the device may open the microphone for it afterwards. Not if the
        // microphone is open already (our RUN_END closes it for good), and not if the device just stopped its
        // conversation itself — the firmware does that on the press, which also drops its continue flag.
        const micStillComes = !this.capture && Date.now() - this.stoppedAt >= CONFIRM_GRACE_MS;
        if (this.capture) {
            // A RUN_END while the microphone streams stops it and puts the device back to idle — without the error
            // display an empty recognition would end with.
            this.abortCapture();
            this.event(EVENT.RUN_END);
        }
        // Whatever is still in flight for the question stays silent; so does the follow-up microphone the device may
        // still open for it.
        const run = ++this.run;
        this.buttonAt = Date.now();
        this.ignoreFollowUpUntil = micStillComes ? Date.now() + IGNORE_FOLLOW_UP_MS : 0;
        void this.answerButton(yes, run);
    }

    /** Pass a button answer on and announce the reply (see {@link onConfirmButton}). */
    private async answerButton(yes: boolean, run: number): Promise<void> {
        const text = yesNoWord(this.speechLanguage(), yes);
        this.opts.log.info(`ESPHome ${this.deviceName}: answered "${text}" with the button`);
        this.status('processing');
        try {
            const answer = (
                await this.opts.answer(text, {
                    device: this.deviceName,
                    room: this.room,
                    language: this.speechLanguage(),
                    purpose: this.conversationPurpose,
                    button: yes ? 'yes' : 'no',
                })
            ).trim();
            if (run !== this.run) {
                return;
            }
            if (!answer) {
                this.status('idle');
                return;
            }
            const followUp = this.opts.expectsFollowUp?.(answer, this.deviceName) === true;
            const ttsStart = Date.now();
            const { pcm, sampleRate, spokenBy } = await this.opts.tts.synthesize(answer, this.speechLanguage());
            if (run !== this.run) {
                return;
            }
            this.opts.onSpoken?.(this.deviceName, {
                ms: Date.now() - ttsStart,
                audioMs: (pcm.length / 2 / sampleRate) * 1000,
                by: spokenBy,
            });
            await this.announce(pcm, sampleRate, followUp, answer);
        } catch (e) {
            this.opts.log.warn(`ESPHome ${this.deviceName}: answer to the button failed — ${(e as Error).message}`);
            if (run === this.run) {
                this.status('idle');
            }
        }
    }

    /** Write one of the device's entities. See {@link EsphomeSatellites.setEntity}. */
    setEntity(objectId: string, value: unknown): boolean {
        const message = this.entities.command(objectId, value);
        if (!message) {
            const entity = this.entities.get(objectId);
            const known = this.entities
                .list()
                .map(e => e.objectId)
                .join(', ');
            const options = entity?.options
                ? ` (one of: ${entity.options.join(', ')})`
                : entity?.kind === 'text'
                  ? ` (${entity.minLength || 0}–${entity.maxLength ?? '∞'} bytes${entity.pattern ? `, pattern ${entity.pattern}` : ''})`
                  : entity?.kind === 'light'
                    ? ` (on/off${entity.supportsBrightness ? ', brightness 0–100' : ''}${
                          entity.supportsColor ? ', color #rrggbb' : ''
                      }${entity.effects?.length ? `, effect: None, ${entity.effects.join(', ')}` : ''})`
                    : '';
            this.opts.log.warn(
                entity
                    ? `ESPHome ${this.deviceName}: ${JSON.stringify(value)} is not a value "${objectId}" accepts${options}`
                    : `ESPHome ${this.deviceName}: no entity "${objectId}" (have: ${known})`,
            );
            return false;
        }
        this.send(message);
        this.opts.log.debug(`ESPHome ${this.deviceName}: ${objectId} := ${JSON.stringify(value)}`);
        return true;
    }

    /** Push one assistant timer to the device so it can show and ring it itself. */
    sendTimerEvent(event: TimerEvent): void {
        const message = new pb.VoiceAssistantTimerEventResponse();
        message.setEventType(TIMER_EVENT[event.type]);
        message.setTimerId(event.id);
        message.setName(event.name);
        message.setTotalSeconds(Math.max(0, Math.round(event.totalSeconds)));
        message.setSecondsLeft(Math.max(0, Math.round(event.secondsLeft)));
        message.setIsActive(event.active);
        this.send(message);
    }

    // ── voice pipeline ──────────────────────────────────────────────────────────────────────────────

    /** The conversation is over: the next one gets the language and the purpose of its own wake word. */
    private endConversation(): void {
        this.conversationLanguage = '';
        this.conversationPurpose = 'home';
    }

    /** Language of the current conversation: the one of its wake word, else the voice language. */
    private speechLanguage(): string {
        return this.conversationLanguage || this.opts.language;
    }

    private onPipelineRequest(request: VoiceAssistantRequestMsg): void {
        if (!request.getStart()) {
            this.onStopRequest();
            return;
        }
        if (this.capture) {
            this.opts.log.debug(`ESPHome ${this.deviceName}: pipeline already running — ignoring wake`);
            return;
        }
        this.cancelDialogReopen();
        const phrase = request.getWakeWordPhrase();
        if (Date.now() < this.ignoreFollowUpUntil) {
            // The microphone for the question a button already answered: close it at once. In this state the device
            // takes a RUN_END as "stop the microphone" and goes back to idle.
            this.ignoreFollowUpUntil = 0;
            this.opts.log.debug(`ESPHome ${this.deviceName}: follow-up of a question answered by button — closing it`);
            this.event(EVENT.RUN_END);
            return;
        }
        if (this.runOpen) {
            // The device started over while the last request was still being answered: that answer is not
            // wanted any more, and its events would land in the middle of the new run.
            this.opts.log.debug(`ESPHome ${this.deviceName}: new wake while answering — dropping the old reply`);
        }
        this.run++;
        // While a question is open the next request answers it. The phrase says nothing here: the follow-up
        // microphone carries the last wake word too. Should the user really have said the wake word, the utterance
        // is still the next one after the question — which is what pi-agent and askUser take as the answer anyway.
        const answersQuestion = Date.now() < this.questionUntil;
        // In dialog mode every microphone is the next turn: the phrase is the stale one of the last wake word.
        const dialog = this.dialogOn;
        const followUp = answersQuestion || !phrase || dialog;
        // Another phrase than last time was just said (a follow-up repeats the last one): its language counts, also
        // while a question is open or in dialog mode. Unknown after a restart of the adapter: then only a new
        // conversation sets the language, or the answer to a question from ioBroker would get the old wake word's.
        const newWakeWord = !!phrase && !!this.lastWakePhrase && phrase !== this.lastWakePhrase;
        if (phrase) {
            this.lastWakePhrase = phrase;
        }
        if (!followUp || newWakeWord) {
            // a new conversation: the language of its wake word; the follow-ups keep it
            this.conversationLanguage = this.opts.wakeWordLanguage?.(phrase, this.wakeWordConfig) || '';
            this.conversationPurpose = this.opts.wakeWordPurpose?.(phrase, this.wakeWordConfig) || 'home';
        } else if (!answersQuestion && !dialog) {
            // a conversation that starts without a wake word: the voice language, not the one of an old conversation
            this.endConversation();
        }
        // The device detected the wake word and asks us to check it: its recording starts shortly before the
        // detection, with the wake word in it. Only a new wake has one to check.
        const checkWake = !followUp && (request.getFlags() & REQUEST_USE_WAKE_WORD) !== 0;

        this.opts.log.debug(
            `ESPHome ${this.deviceName}: ${
                answersQuestion
                    ? 'answer to the question'
                    : dialog
                      ? 'dialog'
                      : followUp
                        ? 'follow-up'
                        : `wake "${phrase}"${checkWake ? ' — checking it' : ''}`
            }`,
        );

        const response = new pb.VoiceAssistantResponse();
        response.setPort(0); // 0 = stream the audio over this socket
        response.setError(false);
        this.send(response);

        const stallCheck = setInterval(() => this.checkStall(), STALL_CHECK_MS);
        stallCheck.unref();

        this.capture = {
            chunks: [],
            // A checked wake word has no chirp at the start: the device acknowledges it only once it is confirmed.
            detector: this.speechDetector(followUp, dialog, checkWake ? 0 : WAKE_CHIRP_MS),
            conversationId: request.getConversationId(),
            wakeWord: followUp ? '' : phrase,
            answersQuestion,
            timer: this.pipelineTimer(dialog),
            stallCheck,
            startedAt: Date.now(),
            lastAudioAt: 0,
            closed: false,
            dialog,
            wakeCheck: checkWake ? 'pending' : 'none',
            stripWake: false,
        };

        if (checkWake) {
            // Nothing to hear or see before the check: the device waits for WAKE_WORD_END (see checkWakeWord).
            this.event(EVENT.RUN_START);
            this.event(EVENT.WAKE_WORD_START);
            return;
        }
        this.status('listening');
        this.event(EVENT.RUN_START);
        if (!followUp) {
            this.event(EVENT.WAKE_WORD_END, { wake_word_phrase: phrase });
        }
        this.event(EVENT.STT_START);
        this.event(EVENT.STT_VAD_START);
    }

    /**
     * End-of-speech detection for one recording. `skipMs`: the wake chirp at its start.
     *
     * Microphone gain differs wildly between these devices, so fixed RMS levels do not travel: the levels are derived
     * from the room, once the chirp is out of the way. In dialog mode nobody may speak for a while — there the window
     * starts over (see {@link onAudio}) instead of the run ending, and a request may take longer.
     */
    private speechDetector(followUp: boolean, dialog: boolean, skipMs: number): SpeechDetector {
        const silenceMs = this.opts.silenceMs || DEFAULT_SILENCE_MS;
        return new SpeechDetector({
            sampleRate: MIC_SAMPLE_RATE,
            silenceMs,
            longSilenceMs: Math.round(silenceMs * LONG_PAUSE_FACTOR),
            longAfterMs: LONG_REQUEST_MS,
            skipMs,
            adaptive: true,
            startTimeoutMs: dialog ? 0 : followUp ? NO_SPEECH_FOLLOW_UP_MS : NO_SPEECH_MS,
            maxMs: dialog ? DIALOG_WINDOW_MS + DIALOG_MAX_SPEECH_MS : undefined,
            minStartLevel: this.speechLevel || DEFAULT_SPEECH_LEVEL,
            minEndLevel: Math.round((this.speechLevel || DEFAULT_SPEECH_LEVEL) * SILENCE_SHARE),
            minSpeechMs: MIN_SPEECH_MS,
        });
    }

    /** Last resort for a recording that never ends; in dialog mode per window. */
    private pipelineTimer(dialog: boolean): NodeJS.Timeout {
        const ms = dialog ? DIALOG_WINDOW_MS + DIALOG_MAX_SPEECH_MS + 5000 : PIPELINE_TIMEOUT_MS;
        const timer = setTimeout(() => {
            this.opts.log.warn(`ESPHome ${this.deviceName}: no end of speech within ${ms} ms`);
            void this.finishCapture('pipeline-timeout');
        }, ms);
        timer.unref();
        return timer;
    }

    /**
     * Dialog mode on or off. On: every reply asks the device to open its microphone again (`continue_conversation`),
     * and while nobody speaks the recording just goes on. Switched on while nothing runs, `open` is played as an
     * announcement that opens the microphone. Off: a microphone that hears nothing is closed now; a request being
     * answered closes it with its reply.
     */
    setDialog(on: boolean, reason: DialogChange, open?: { pcm: Buffer; sampleRate: number }): void {
        if (this.dialogOn === on) {
            return;
        }
        this.dialogOn = on;
        if (!on) {
            // the dialog was the conversation: the next one starts in the language of its own wake word
            this.endConversation();
        }
        this.dialogHeardAt = Date.now();
        this.dialogReplyAt = 0;
        this.cancelDialogReopen();
        if (this.dialogTimer) {
            clearInterval(this.dialogTimer);
            this.dialogTimer = null;
        }
        const why =
            reason === 'idle'
                ? ` (nothing said for ${DIALOG_IDLE_MS / 60_000} min)`
                : reason === 'stop'
                  ? ' (the device was stopped)'
                  : reason === 'no-listen'
                    ? ' (the device did not listen again after the reply)'
                    : reason === 'offline'
                      ? ' (offline)'
                      : reason === 'error'
                        ? ' (the voice pipeline failed)'
                        : '';
        this.opts.log.info(`ESPHome ${this.deviceName}: dialog mode ${on ? 'on' : 'off'}${why}`);
        this.opts.onDialog?.(this.deviceName, this.room, on, reason);
        if (on) {
            this.dialogTimer = setInterval(() => this.checkDialogIdle(), DIALOG_CHECK_MS);
            this.dialogTimer.unref();
            if (open && this.online && !this.capture && !this.runOpen) {
                // switched on from ioBroker, not by a request: no wake word, the voice language
                this.endConversation();
                this.noteDialogReply((open.pcm.length / 2 / open.sampleRate) * 1000);
                void this.announce(open.pcm, open.sampleRate, true, '', false).catch(e =>
                    this.opts.log.warn(
                        `ESPHome ${this.deviceName}: opening the microphone failed — ${(e as Error).message}`,
                    ),
                );
            }
            return;
        }
        const capture = this.capture;
        if (capture?.dialog && !capture.detector.hearing) {
            void this.finishCapture('no-speech'); // nobody talks: close the microphone now
        }
    }

    get dialog(): boolean {
        return this.dialogOn;
    }

    /** Dialog mode: switch it off when nothing was said for a long time — but not while somebody speaks or is answered. */
    private checkDialogIdle(): void {
        if (!this.dialogOn || Date.now() - this.dialogHeardAt < DIALOG_IDLE_MS) {
            return;
        }
        const capture = this.capture;
        if (capture ? capture.detector.hearing : this.runOpen) {
            return;
        }
        this.setDialog(false, 'idle');
    }

    /** Dialog mode: a reply went out after which the device should listen again. */
    private noteDialogReply(ms: number): void {
        if (this.dialogOn) {
            this.dialogReplyAt = Date.now();
            this.dialogReplyMs = ms;
        }
    }

    /**
     * Dialog mode: the device reports that its reply has played (or was stopped). It should open the microphone again
     * now; one that does not — its stop word or a tap ended the reply, or it dropped the conversation flag — would
     * leave the mode on while nobody listens. A wake word during the reply starts a new run in time and keeps it.
     */
    private onReplyPlayed(): void {
        if (!this.dialogOn || !this.dialogReplyAt || this.capture) {
            return;
        }
        const playedMs = Date.now() - this.dialogReplyAt;
        const replyMs = this.dialogReplyMs;
        this.dialogReplyAt = 0;
        this.cancelDialogReopen();
        this.dialogReopenTimer = setTimeout(() => {
            this.dialogReopenTimer = null;
            if (!this.dialogOn || this.capture || this.runOpen) {
                return;
            }
            const s = (ms: number): string => (ms / 1000).toFixed(1);
            this.opts.log.info(
                playedMs + REPLY_CUT_MS < replyMs
                    ? `ESPHome ${this.deviceName}: the device stopped the reply after ${s(playedMs)} of ${s(replyMs)} s ` +
                          `(its stop word, a tap or its wake word) and does not listen again`
                    : `ESPHome ${this.deviceName}: the device played the reply but did not open its microphone again`,
            );
            this.setDialog(false, 'no-listen');
        }, DIALOG_REOPEN_MS);
        this.dialogReopenTimer.unref();
    }

    private cancelDialogReopen(): void {
        if (this.dialogReopenTimer) {
            clearTimeout(this.dialogReopenTimer);
            this.dialogReopenTimer = null;
        }
    }

    /**
     * The device asks to end the conversation (`VoiceAssistantRequest{start:false}`): a button, or the wake word
     * said again while a request is running — that is how ESPHome's voice_assistant stops. While it waits for an
     * answer, the firmware leaves that state only on our RUN_END; without one it stays "in the conversation", and
     * every further wake word just sends another stop (field report 2026-11-03).
     */
    private onStopRequest(): void {
        this.stoppedAt = Date.now();
        const running = !!this.capture || this.runOpen;
        if (!running && Date.now() - this.buttonAt < CONFIRM_GRACE_MS) {
            // A device with yes/no buttons reports the press and then stops its conversation itself: the button
            // answer ended our run already, and its reply is on the way — nothing to end, nothing to drop. With the
            // stop the device dropped its continue flag too, so no microphone opens for the answered question.
            this.ignoreFollowUpUntil = 0;
            this.opts.log.debug(`ESPHome ${this.deviceName}: the device ended the conversation after the button`);
            return;
        }
        // A device with yes/no buttons may also stop the microphone on the press before it reports which button it
        // was (state messages can be batched): the question stays open a moment longer for that report.
        this.questionUntil = this.questionOpen() ? Math.max(this.questionUntil, Date.now() + CONFIRM_GRACE_MS) : 0;
        this.abortCapture();
        if (Date.now() - this.errorSentAt >= ERROR_ECHO_MS) {
            // Stopping the device ends the dialog, too (a reply in progress is dropped below, so it re-opens nothing)
            this.setDialog(false, 'stop');
        }
        if (running) {
            this.run++; // whatever is still being answered stays silent
            this.opts.log.debug(`ESPHome ${this.deviceName}: the device ended the conversation`);
            this.event(EVENT.RUN_END);
            this.status('idle');
            return;
        }
        if (Date.now() - this.errorSentAt < ERROR_ECHO_MS) {
            return; // the device's own reaction to our ERROR event
        }
        // Nothing is open on our side, but the device still thinks so (it missed a RUN_END): end it there too.
        this.opts.log.debug(`ESPHome ${this.deviceName}: stop outside a conversation — ending it on the device`);
        this.event(EVENT.RUN_END);
    }

    private onAudio(audio: VoiceAssistantAudio): void {
        const capture = this.capture;
        if (!capture || capture.closed) {
            return;
        }
        const chunk = Buffer.from(audio.getData_asU8());
        if (chunk.length && (capture.wakeCheck === 'pending' || capture.wakeCheck === 'running')) {
            // The wake word is not confirmed yet: keep listening, but act on an end only once the check said yes.
            capture.lastAudioAt = Date.now();
            capture.chunks.push(chunk);
            if (!capture.pendingEnd) {
                capture.pendingEnd = capture.detector.push(chunk) || undefined;
            }
            const bytes = capture.chunks.reduce((sum, c) => sum + c.length, 0);
            if (
                capture.wakeCheck === 'pending' &&
                (capture.pendingEnd || bytes >= ((WAKE_CHECK_MS * MIC_SAMPLE_RATE) / 1000) * 2)
            ) {
                void this.checkWakeWord(capture);
            }
        } else if (chunk.length) {
            capture.lastAudioAt = Date.now();
            capture.chunks.push(chunk);
            const end = capture.detector.push(chunk);
            if (end) {
                void this.finishCapture(end);
                return;
            }
            if (capture.dialog && !capture.detector.hearing && capture.detector.analysedMs >= DIALOG_WINDOW_MS) {
                this.nextDialogWindow(capture);
            }
        }
        if (audio.getEnd()) {
            void this.finishCapture('stream');
        }
    }

    /**
     * Dialog mode, nobody spoke during a window: forget it and start a new one on the audio that keeps coming. Only
     * while nothing is heard, so a word that just began is not cut.
     */
    private nextDialogWindow(capture: Capture): void {
        capture.chunks = [];
        capture.detector = this.speechDetector(true, true, 0);
        clearTimeout(capture.timer);
        capture.timer = this.pipelineTimer(true);
    }

    /** End a capture whose device stopped sending audio without ending the stream. */
    private checkStall(): void {
        const capture = this.capture;
        // An end already noted waits for the check of the wake word — no need to note it every 250 ms.
        if (!capture || capture.closed || capture.pendingEnd) {
            return;
        }
        const now = Date.now();
        const quietMs = capture.lastAudioAt ? now - capture.lastAudioAt : now - capture.startedAt;
        if (quietMs < (capture.lastAudioAt ? STREAM_STALL_MS : STREAM_START_MS)) {
            return;
        }
        const audioMs = Math.round(capture.chunks.reduce((sum, c) => sum + c.length, 0) / 2 / (MIC_SAMPLE_RATE / 1000));
        this.opts.log.info(
            `ESPHome ${this.deviceName}: the device ${
                capture.lastAudioAt ? `stopped sending audio after ${(audioMs / 1000).toFixed(2)} s` : 'sent no audio'
            } without ending the stream — closing the utterance after ${(quietMs / 1000).toFixed(1)} s of nothing`,
        );
        void this.finishCapture('stall');
    }

    /**
     * Second check of a wake word the device detected: the start of the recording — which carries the wake word —
     * goes through the speech recognition, and the phrase has to be in its text. Confirmed: the device hears
     * WAKE_WORD_END and acknowledges the wake word only now. Not confirmed: the run ends without a sound.
     *
     * A request said in one breath ("Alisa, turn on the light") is in the recording already and stays; when only the
     * wake word was said, the request comes after the acknowledgement, and the recording starts over there.
     */
    private async checkWakeWord(capture: Capture): Promise<void> {
        capture.wakeCheck = 'running';
        const phrase = capture.wakeWord;
        const pcm = Buffer.concat(capture.chunks);
        const window = pcm.subarray(0, Math.min(pcm.length, ((WAKE_CHECK_MS * MIC_SAMPLE_RATE) / 1000) * 2));
        const started = Date.now();
        let heard = '';
        let error: string | undefined;
        try {
            if (window.length) {
                const speech = prepareForStt(window, MIC_SAMPLE_RATE, {
                    startMs: 0,
                    endLevel: capture.detector.endLevel,
                });
                // No hints: Whisper writes a word it was given into noise, and the phrase is exactly what must not be
                // made up.
                heard = (await this.opts.stt.transcribe(speech.pcm, MIC_SAMPLE_RATE, this.speechLanguage())).trim();
            }
        } catch (e) {
            error = (e as Error).message;
        }
        if (capture !== this.capture || capture.closed) {
            return; // stopped meanwhile
        }
        // A failing recognition would fail the request too; it is no reason to stay deaf.
        const rest = error ? '' : afterWakePhrase(heard, phrase);
        const confirmed = rest !== null;
        capture.wakeCheckReport = { heard, ms: Date.now() - started, confirmed, ...(error ? { error } : {}) };
        if (!confirmed) {
            this.rejectWake(capture);
            return;
        }
        if (error) {
            this.opts.log.warn(
                `ESPHome ${this.deviceName}: checking the wake word failed (${error}) — taking it as said`,
            );
        } else {
            this.opts.log.debug(
                `ESPHome ${this.deviceName}: wake word "${phrase}" confirmed in ${capture.wakeCheckReport.ms} ms ("${heard}")`,
            );
        }
        capture.wakeCheck = 'passed';
        if (rest || error) {
            capture.stripWake = true;
        } else {
            capture.chunks = [];
            // now with the chirp: the device acknowledges the wake word right after WAKE_WORD_END
            capture.detector = this.speechDetector(false, false, WAKE_CHIRP_MS);
            // what the old detector said was about the wake word; the end of the stream still counts
            if (capture.pendingEnd !== 'stream' && capture.pendingEnd !== 'stall') {
                capture.pendingEnd = undefined;
            }
            clearTimeout(capture.timer);
            capture.timer = this.pipelineTimer(false);
        }
        this.status('listening');
        this.event(EVENT.WAKE_WORD_END, { wake_word_phrase: phrase });
        this.event(EVENT.STT_START);
        this.event(EVENT.STT_VAD_START);
        if (capture.pendingEnd) {
            void this.finishCapture(capture.pendingEnd);
        }
    }

    /** End a run whose wake word the check did not confirm — without a sound, and without asking anybody. */
    private rejectWake(capture: Capture): void {
        capture.closed = true;
        this.capture = null;
        clearTimeout(capture.timer);
        clearInterval(capture.stallCheck);
        const report = capture.wakeCheckReport;
        this.opts.log.info(
            `ESPHome ${this.deviceName}: wake word "${capture.wakeWord}" not confirmed — the speech recognition heard ` +
                `${report?.heard ? `"${report.heard}"` : 'nothing'}; no answer`,
        );
        this.discard(capture, Buffer.concat(capture.chunks), 'wake-rejected', {
            ...capture.detector.report(),
            end: capture.pendingEnd,
            wakeCheck: report,
        });
        this.event(EVENT.ERROR, WAKE_REJECTED_ERROR);
        this.event(EVENT.RUN_END);
        this.status('idle');
    }

    /** Hand a recording that never became a request to {@link EsphomeSatellitesOptions.onDiscarded}. */
    private discard(capture: Capture, pcm: Bytes, reason: DiscardReason, vad: VadReport): void {
        if (!this.opts.onDiscarded || !pcm.length) {
            return;
        }
        try {
            this.opts.onDiscarded({
                device: this.deviceName,
                room: this.room,
                wakeWord: capture.wakeWord,
                reason,
                pcm,
                sampleRate: MIC_SAMPLE_RATE,
                // The store writes its own level profile next to it.
                vad: { ...vad, levels: undefined },
            });
        } catch (e) {
            this.opts.log.debug(`ESPHome ${this.deviceName}: keeping the recording failed — ${(e as Error).message}`);
        }
    }

    /** Stop the mic stream and run STT → answer → TTS for what was captured. */
    private async finishCapture(end: CaptureEnd): Promise<void> {
        const capture = this.capture;
        if (!capture || capture.closed) {
            return;
        }
        if (capture.wakeCheck === 'pending' || capture.wakeCheck === 'running') {
            // The wake word is not confirmed yet: the check decides, and ends the recording then.
            capture.pendingEnd ??= end;
            if (capture.wakeCheck === 'pending') {
                void this.checkWakeWord(capture);
            }
            return;
        }
        capture.closed = true;
        this.capture = null;
        clearTimeout(capture.timer);
        clearInterval(capture.stallCheck);
        const run = this.run;
        /** False once the run was ended elsewhere — then nothing more may be sent for it. */
        const current = (): boolean => {
            if (run === this.run) {
                return true;
            }
            this.opts.log.debug(`ESPHome ${this.deviceName}: conversation ended meanwhile — dropping the reply`);
            return false;
        };

        // Send this first: the device streams until it sees it.
        this.event(EVENT.STT_VAD_END);

        const pcm = Buffer.concat(capture.chunks);
        const seconds = pcm.length / 2 / MIC_SAMPLE_RATE;
        const vad: VadReport = { ...capture.detector.report(), end, wakeCheck: capture.wakeCheckReport };
        const startedAt =
            vad.speechStartMs !== undefined ? `, speech from ${(vad.speechStartMs / 1000).toFixed(2)} s` : '';
        const endedBy = vad.end === 'speech-end' ? `ended after ${vad.silenceMs} ms of silence` : `ended by ${vad.end}`;
        this.opts.log.debug(
            `ESPHome ${this.deviceName}: captured ${seconds.toFixed(2)} s ` +
                `(peak RMS ${vad.peak}, noise floor ${vad.noiseFloor}, speech/silence gate ${vad.startLevel}/${vad.endLevel}` +
                `${startedAt}, ${endedBy})`,
        );

        if (capture.answersQuestion) {
            // Spoken: that is the answer, a button press now would be a second one. Silent: the buttons still answer
            // for a moment, as the screen may still show them.
            this.questionUntil = capture.detector.sawSpeech
                ? 0
                : Math.max(this.questionUntil, Date.now() + CONFIRM_GRACE_MS);
        }

        if (!pcm.length || !capture.detector.sawSpeech) {
            const loudest = Math.round(capture.detector.analysedPeak);
            const gate = Math.round(capture.detector.startLevel);
            if (capture.detector.longestSoundMs > 0) {
                // Something crossed the gate, but too briefly for a word: a click, a knock, a cough.
                this.opts.log.debug(
                    `ESPHome ${this.deviceName}: only a short sound (${capture.detector.longestSoundMs} ms, ` +
                        `RMS ${loudest}) — too short for speech (${MIN_SPEECH_MS} ms), dropping the utterance`,
                );
            } else if (pcm.length && loudest >= gate * QUIET_VOICE_SHARE) {
                // Not an empty room: something came close to the gate. Typically a microphone that is quieter
                // than the default threshold expects (a phone) — say where to change it.
                this.opts.log.info(
                    `ESPHome ${this.deviceName}: dropped the utterance — the loudest sound (RMS ${loudest}) stayed ` +
                        `below the speech threshold ${gate}. If somebody spoke, lower "Speech threshold" for this ` +
                        `device in the ESPHome satellites table (Voice tab), e.g. to ${Math.max(
                            30,
                            Math.round((loudest * 0.6) / 10) * 10,
                        )}.`,
                );
            } else {
                this.opts.log.debug(
                    `ESPHome ${this.deviceName}: nothing but silence${
                        end === 'no-speech' ? ' (nobody started speaking)' : ''
                    } — dropping the utterance`,
                );
            }
            if (capture.dialog && this.dialogOn && (end === 'timeout' || end === 'speech-end')) {
                // a long noise in dialog mode: listen on
                this.event(EVENT.INTENT_END, { continue_conversation: '1' });
                await this.reopenDialog(run);
                return;
            }
            if (!capture.dialog) {
                this.discard(capture, pcm, end === 'no-speech' ? 'no-speech' : 'silence', vad);
            }
            this.endWithoutRequest();
            if (capture.dialog) {
                // the device ended or stopped the stream itself: it does not want to listen any more
                this.setDialog(false, 'stop');
            }
            return;
        }

        this.status('processing');
        try {
            const hints = this.opts.getHints ? await this.opts.getHints(this.speechLanguage()) : undefined;
            if (!current()) {
                return;
            }
            // Talking already during the chirp: the start of the request is in it ("вы" of "выключи").
            const atOnce = capture.detector.speechAtOnce;
            const speech = prepareForStt(pcm, MIC_SAMPLE_RATE, {
                startMs: vad.speechStartMs,
                endLevel: vad.endLevel,
                leadInMs: atOnce ? capture.detector.skipMs : undefined,
            });
            vad.stt = { fromMs: speech.fromMs, toMs: speech.toMs, gain: speech.gain };
            this.opts.log.debug(
                `ESPHome ${this.deviceName}: speech recognition gets ${(speech.fromMs / 1000).toFixed(2)}–` +
                    `${(speech.toMs / 1000).toFixed(2)} s${speech.gain > 1 ? `, amplified ×${speech.gain}` : ''}` +
                    `${atOnce ? ' (speech started during the wake chirp, kept from the start)' : ''}`,
            );
            const sttStart = Date.now();
            const heard = (
                await this.opts.stt.transcribe(speech.pcm, MIC_SAMPLE_RATE, this.speechLanguage(), hints)
            ).trim();
            const sttMs = Date.now() - sttStart;
            if (!current()) {
                return;
            }
            // Said in one breath with a checked wake word: "Alisa, turn on the light" → "turn on the light"
            const text = capture.stripWake ? (afterWakePhrase(heard, capture.wakeWord) ?? heard) : heard;
            if (!text && heard) {
                this.opts.log.info(`Voice Q (${this.deviceName}): (only the wake word) "${heard}"`);
                this.endWithoutRequest();
                return;
            }
            if (!text) {
                // Speech was heard, so the user waits for an answer: say why none comes. Typically a word in another
                // language than the STT listens in (a German "Ja" to a Russian STT comes back empty).
                this.opts.log.info(
                    `Voice Q (${this.deviceName}): (empty) — speech recognition returned no text for ${seconds.toFixed(1)} s of audio`,
                );
                this.discard(capture, pcm, 'empty-stt', vad);
                if (capture.answersQuestion) {
                    this.questionUntil = Math.max(this.questionUntil, Date.now() + CONFIRM_GRACE_MS);
                }
                if (capture.dialog && this.dialogOn) {
                    // a cough, the TV: listen on, without a word about it
                    this.event(EVENT.INTENT_END, { continue_conversation: '1' });
                    await this.reopenDialog(run);
                    return;
                }
                // No STT_END without text — like Home Assistant, which reports this case as an error only.
                this.endWithoutRequest();
                return;
            }
            if (capture.dialog) {
                this.dialogHeardAt = Date.now();
            }
            this.event(EVENT.STT_END, { text });

            this.event(EVENT.INTENT_START);
            const answer = (
                await this.opts.answer(text, {
                    device: this.deviceName,
                    room: this.room,
                    wakeWord: capture.wakeWord,
                    language: this.speechLanguage(),
                    purpose: this.conversationPurpose,
                    sttMs,
                    audioMs: Math.round(seconds * 1000),
                    // Numbers only, no audio: shows where a request was cut off without keeping recordings.
                    vad: { ...vad, levels: levelProfile(pcm, MIC_SAMPLE_RATE) },
                })
            ).trim();
            if (!current()) {
                return;
            }
            const followUp = !!answer && this.opts.expectsFollowUp?.(answer, this.deviceName) === true;
            // Always say it, "0" included: ESPHome keeps the flag of the last INTENT_END that carried it, so after
            // one question every later reply re-opened the microphone (field report 2026-11-04). Home Assistant
            // sends "0" just the same. In dialog mode (switched on or off by this very request, too) always "1".
            const conversation = { continue_conversation: followUp || this.dialogOn ? '1' : '0' };
            this.event(EVENT.INTENT_END, conversation);

            if (!answer) {
                if (this.dialogOn) {
                    // A command done without words (the confirmation tone instead): the tone is the reply here, after
                    // it the device listens again. The adapter does not play it itself in dialog mode.
                    const tone = confirmationTone();
                    await this.reopenDialog(run, tone.pcm, tone.sampleRate);
                    return;
                }
                this.event(EVENT.RUN_END);
                this.status('idle');
                return;
            }

            const ttsStart = Date.now();
            const { pcm: ttsPcm, sampleRate, spokenBy } = await this.opts.tts.synthesize(answer, this.speechLanguage());
            if (!current()) {
                return;
            }
            this.opts.onSpoken?.(this.deviceName, {
                ms: Date.now() - ttsStart,
                audioMs: (ttsPcm.length / 2 / sampleRate) * 1000,
                by: spokenBy,
            });
            const url = await this.publish(ttsPcm, sampleRate);
            if (!current()) {
                return;
            }

            this.status('speaking');
            this.event(EVENT.TTS_START, { text: answer });
            this.event(EVENT.TTS_END, { url });
            // linux-voice-assistant reads the flag here (ignoring "0"), ESPHome at INTENT_END
            this.event(EVENT.RUN_END, conversation);
            this.noteDialogReply((ttsPcm.length / 2 / sampleRate) * 1000);
            this.questionUntil = followUp ? Date.now() + (ttsPcm.length / 2 / sampleRate) * 1000 + QUESTION_OPEN_MS : 0;
            this.armPlaybackTimeout();
        } catch (e) {
            const reason = (e as Error).message;
            this.opts.log.error(`ESPHome ${this.deviceName}: voice pipeline failed — ${reason}`);
            if (run !== this.run) {
                return; // the conversation is over already — nothing to tell the device
            }
            // Without this the device stays ducked and its LED keeps spinning.
            this.event(EVENT.ERROR, { code: 'pipeline-failed', message: reason });
            this.event(EVENT.RUN_END);
            this.status('idle');
            this.setDialog(false, 'error');
        }
    }

    /**
     * Dialog mode: end the run with a reply that only makes the device listen again — silence when nothing was
     * recognised, else the given clip. ESPHome opens the microphone after a reply has played when the INTENT_END
     * (sent by the caller) said so; linux-voice-assistant reads the flag in RUN_END.
     */
    private async reopenDialog(run: number, pcm?: Buffer, sampleRate = MIC_SAMPLE_RATE): Promise<void> {
        const clip = pcm ?? Buffer.alloc(Math.round((MIC_SAMPLE_RATE * DIALOG_PAUSE_MS) / 1000) * 2);
        try {
            const url = await this.publish(clip, sampleRate);
            if (run !== this.run) {
                return;
            }
            this.status('speaking');
            this.event(EVENT.TTS_START, { text: '' });
            this.event(EVENT.TTS_END, { url });
            this.event(EVENT.RUN_END, { continue_conversation: '1' });
            this.noteDialogReply((clip.length / 2 / sampleRate) * 1000);
            this.armPlaybackTimeout();
        } catch (e) {
            this.opts.log.warn(`ESPHome ${this.deviceName}: dialog cannot go on — ${(e as Error).message}`);
            if (run === this.run) {
                this.endWithoutRequest();
                this.setDialog(false, 'error');
            }
        }
    }

    /**
     * End a run that produced no request. A RUN_END right after STT_VAD_END gets lost: the firmware is still stopping
     * its microphone then, ignores RUN_END in that state, and afterwards waits for an answer that never comes — the
     * satellite stays in the conversation (field report 2026-11-03). An ERROR event puts it back to idle in any state,
     * so it goes first, with the code Home Assistant uses for this case.
     */
    private endWithoutRequest(): void {
        this.event(EVENT.ERROR, NO_TEXT_ERROR);
        this.event(EVENT.RUN_END);
        this.status('idle');
    }

    /**
     * Select which wake words listen on this device. Unknown ids are dropped and the list is trimmed
     * to what the firmware allows, because the device answers a rejected list with silence rather than
     * an error — better to send something valid and report what we changed.
     *
     * The device persists the selection and echoes it back in a `VoiceAssistantConfigurationResponse`,
     * so we ask for one instead of assuming the write took.
     *
     * @param ids wake-word ids to listen for
     * @param onAnswer gets that answer (null: the connection dropped before it came)
     */
    setWakeWords(ids: string[], onAnswer?: (config: WakeWordConfig | null) => void): void {
        // Our own offers count as known even before the device echoed its list with them: every offer went out
        // with the configuration request sent when it was added, and the device handles messages in order, so
        // it has the offer when this SetConfiguration arrives (an install selects a word right after uploading).
        const offered = (this.opts.externalWakeWords?.() ?? []).map(w => w.id);
        const known = [...new Set([...(this.wakeWordConfig?.available.map(w => w.id) ?? []), ...offered])];
        const wanted = [...new Set(ids.map(i => i.trim()).filter(Boolean))];
        const unknown = wanted.filter(i => !known.includes(i));
        if (unknown.length) {
            this.opts.log.warn(
                `ESPHome ${this.deviceName}: unknown wake word(s) ${unknown.join(', ')} — ignored. ` +
                    `Available: ${known.join(', ') || '(none reported)'}`,
            );
        }
        let valid = wanted.filter(i => known.includes(i));
        const max = this.wakeWordConfig?.max || 0;
        if (max > 0 && valid.length > max) {
            this.opts.log.warn(
                `ESPHome ${this.deviceName}: device allows ${max} active wake word(s), keeping ${valid
                    .slice(0, max)
                    .join(', ')}`,
            );
            valid = valid.slice(0, max);
        }

        const message = new pb.VoiceAssistantSetConfiguration();
        message.setActiveWakeWordsList(valid);
        this.send(message);
        this.opts.log.info(`ESPHome ${this.deviceName}: wake words set to ${valid.join(', ') || '(none)'}`);
        // Read back, so the reported state is the device's and not our guess. The device resolves a
        // custom wake word (and downloads it) while handling the SetConfiguration, so this answer
        // already tells whether that worked.
        this.requestWakeWordConfig(valid, onAnswer);
    }

    /**
     * Ask the device for its wake-word configuration. The request always carries the current custom
     * wake words: the firmware replaces its list of offered models with every request, so one sent
     * without them would make an uploaded wake word vanish from the device until the next offer.
     *
     * @param check ids a SetConfiguration just asked for — warned about if the answer lacks them
     * @param done gets the answer (null: the connection dropped before it came)
     */
    requestWakeWordConfig(check: string[] | null = null, done?: (config: WakeWordConfig | null) => void): void {
        const request = new pb.VoiceAssistantConfigurationRequest();
        const offers = this.opts.externalWakeWords?.() ?? [];
        request.setExternalWakeWordsList(
            offers.map(offer => {
                const w = new pb.VoiceAssistantExternalWakeWord();
                w.setId(offer.id);
                w.setWakeWord(offer.phrase);
                w.setTrainedLanguagesList(offer.languages);
                w.setModelType('micro');
                w.setModelSize(offer.size);
                w.setModelHash(offer.sha256);
                w.setUrl(this.mediaUrl(offer.path));
                return w;
            }),
        );
        // A device that never answers must not let this grow without bound.
        if (this.configChecks.length < 16) {
            this.configChecks.push({ check, offered: offers.map(o => o.id), done });
        } else {
            done?.(null);
        }
        this.send(request);
    }

    /** Drop a half-finished capture (device went away, or told us to stop). */
    private abortCapture(): void {
        const capture = this.capture;
        if (!capture) {
            return;
        }
        this.capture = null;
        capture.closed = true;
        clearTimeout(capture.timer);
        clearInterval(capture.stallCheck);
    }

    // ── announcements ───────────────────────────────────────────────────────────────────────────────

    /**
     * Speak a ready PCM buffer on this device (timers, alarms, `tts.text`, jingles). With
     * `startConversation` the microphone opens once the clip has played, to catch the answer to a question.
     * `fromOutside`: the question comes from ioBroker (a script, a trigger), not from a request of this device, so its
     * answer is heard in the voice language.
     */
    async announce(
        pcm: Buffer,
        sampleRate: number,
        startConversation = false,
        text = '',
        question = true,
        fromOutside = false,
    ): Promise<void> {
        if (!this.online || !pcm.length) {
            return;
        }
        if (startConversation && fromOutside) {
            // A question of a script or trigger is asked in the voice language: the answer is heard in it, not in
            // the language of a wake word said hours ago.
            this.endConversation();
        }
        const request = new pb.VoiceAssistantAnnounceRequest();
        request.setMediaId(await this.publish(pcm, sampleRate));
        // What a device with a screen shows while it plays (its on_tts_start)
        request.setText(text);
        request.setPreannounceMediaId('');
        // Needs feature flag 32 (START_CONVERSATION); on a device without it the clip still plays and
        // only the microphone stays shut, so there is nothing to guard here.
        request.setStartConversation(startConversation);
        if (startConversation) {
            // The microphone the device opens after it is wanted; for a question a button press answers it, too
            this.ignoreFollowUpUntil = 0;
            if (question) {
                this.questionUntil = Date.now() + (pcm.length / 2 / sampleRate) * 1000 + QUESTION_OPEN_MS;
            }
        }
        this.status('speaking');
        this.send(request);
        this.armPlaybackTimeout();
    }

    /** The format replies should have on this device, from what its media player announced. */
    private replyFormat(): ReplyFormat {
        const formats = this.entities
            .list()
            .filter(e => e.kind === 'mediaPlayer')
            .flatMap(e => e.formats ?? []);
        return chooseReplyFormat(formats, !!this.opts.encodeAudio);
    }

    /**
     * Publish PCM on the media server, in the format the device plays, and build the URL it should fetch.
     *
     * The host matters: on a multi-homed ioBroker machine the device can usually only reach one of the
     * addresses, and the local end of *this* socket is by definition one it can talk to.
     */
    private async publish(pcm: Buffer, sampleRate: number): Promise<string> {
        let format = this.replyFormat();
        let encoded: { body: Buffer; contentType: string };
        try {
            encoded = await encodeReply(pcm, sampleRate, format, this.opts.encodeAudio);
        } catch (e) {
            // MP3/Opus need ffmpeg. Without it a native format is the only chance, whether the device lists it or not.
            const fallback: ReplyFormat = { ...format, codec: 'flac', source: `${format.source}, FLAC as fallback` };
            this.opts.log.warn(
                `ESPHome ${this.deviceName}: cannot write the reply as ${format.codec.toUpperCase()} ` +
                    `(${(e as Error).message}) — sending FLAC, which the device may not play. Install ffmpeg.`,
            );
            format = fallback;
            encoded = await encodeReply(pcm, sampleRate, format);
        }
        const key = `${format.codec}/${format.sampleRate}/${format.channels}`;
        if (key !== this.loggedFormat) {
            this.loggedFormat = key;
            const what = !format.source
                ? 'WAV (the device lists no formats)'
                : `${format.codec.toUpperCase()}${format.sampleRate ? ` ${format.sampleRate} Hz` : ''}` +
                  `${format.channels === 2 ? ' stereo' : ''} (device: ${format.source})`;
            this.opts.log.info(`ESPHome ${this.deviceName}: spoken replies as ${what}`);
        }
        return this.mediaUrl(this.opts.media.publish(encoded.body, encoded.contentType));
    }

    /** Absolute URL of a path on the media server, with a host this device can reach. */
    mediaUrl(path: string): string {
        const local = (this.socket?.localAddress || '').replace(/^::ffff:/, '');
        const host = this.opts.mediaHost?.trim() || local || '127.0.0.1';
        // An IPv6 literal has to be bracketed in a URL.
        const authority = host.includes(':') ? `[${host}]` : host;
        return `http://${authority}:${this.opts.media.port}${path}`;
    }

    /** Fall back to `idle` if the device never reports that it finished playing. */
    private armPlaybackTimeout(): void {
        if (this.playbackTimer) {
            clearTimeout(this.playbackTimer);
        }
        this.playbackTimer = setTimeout(() => {
            this.playbackTimer = null;
            this.status('idle');
        }, PLAYBACK_TIMEOUT_MS);
        this.playbackTimer.unref();
    }

    private event(type: number, data?: Record<string, string>): void {
        if (type === EVENT.RUN_START) {
            this.runOpen = true;
        } else if (type === EVENT.RUN_END) {
            this.runOpen = false;
        } else if (type === EVENT.ERROR) {
            this.errorSentAt = Date.now();
        }
        const message = new pb.VoiceAssistantEventResponse();
        message.setEventType(type);
        const items: VoiceAssistantEventData[] = [];
        for (const [name, value] of Object.entries(data || {})) {
            const item = new pb.VoiceAssistantEventData();
            item.setName(name);
            item.setValue(value);
            items.push(item);
        }
        message.setDataList(items);
        this.send(message);
    }
}
