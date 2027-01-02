import * as os from 'node:os';
import * as fs from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';

import {
    Adapter,
    getAbsoluteInstanceDataDir,
    getAbsoluteDefaultDataDir,
    type AdapterOptions,
} from '@iobroker/adapter-core';
import * as path from 'node:path';
import { createInProcessMcp, type InProcessMcp } from '@iobroker/mcp-server';

import { LlmAgent, effectiveApiKey, resolveProvider } from './lib/llm';
import { buildMcpTools, deviceKey, ListCache, type Tool } from './lib/tools';
import {
    Nlu,
    parseDurationSeconds,
    parseClockTime,
    parseWeekdays,
    isStopCommand,
    dialogCommand,
    mentionsScript,
    longTextWords,
    openClosedText,
    type NluDevice,
    type NluIntent,
} from './lib/nlu';
import {
    ioBrokerLanguage,
    nameLanguages,
    otherLanguageAliases,
    otherLanguageNames,
    requestNameLanguage,
    type NamedModel,
} from './lib/deviceNames';
import {
    parseTranslations,
    translationPrompt,
    translationTarget,
    withTranslation,
    type NamedObjects,
    type TranslationSkip,
} from './lib/nameTranslation';
import { TimerManager, formatDuration, type TimerInfo } from './lib/timers';
import { AlarmManager, formatClock, formatSpokenTime, formatWeekdays, type AlarmInfo } from './lib/alarms';
import { MemoryStore, buildMemoryPrompt, type MemoryEntry } from './lib/memory';
import {
    WEATHER_ADAPTERS,
    buildWeatherReport,
    buildWeatherPrompt,
    buildRainAnswer,
    buildWeatherAnswer,
    isRaining,
    trimReport,
    type WeatherReport,
    type StateValues,
} from './lib/weather';
import { Journal, errorInfo, traceDirFor, type JournalOrigin } from './lib/journal';
import { LocalLlm, installLocalLlm, isLocalLlmInstalled, isHandoff, DEFAULT_LOCAL_MODEL_URL } from './lib/localLlm';
import {
    ModelManager,
    MODEL_PRESETS,
    formatBytes,
    modelDisplayName,
    modelFileName,
    normalizeModelUrl,
    presetForFile,
    type DownloadInfo,
    type RunOutcome,
} from './lib/llmModels';
import { benchmarkCases, runBenchmark } from './lib/llmBenchmark';
import { resolveApiKey, resolveVoiceCredentials, type LlmKey } from './lib/credentials';
import { ConversationStore, type ConversationTurn } from './lib/context';
import { PendingQuestions, ANY_SOURCE, ASK_TIMEOUT_MS, endsWithQuestion } from './lib/ask';
import { isLateReply, readTranscribeRequest } from './lib/messages';
import { PresenceTracker, buildPresencePrompt, parsePresenceRows, type PresenceInfo } from './lib/presence';
import { describeTargets, findTarget, isBroadcast, parseTargetRows, type TargetGroup } from './lib/targets';
import { matchRoutine, parseRoutineRows, type Routine } from './lib/routines';
import { isShowRequest, parsePlaces, parseShowCommand, showLanguage, showReply, type ShowCommand } from './lib/home3d';
import {
    StandardRegistry,
    listOf,
    pictureOf,
    redactPictures,
    standardError,
    REGISTRY_TTL_MS,
    type StandardCommand,
} from './lib/standards';
import {
    nameFits,
    parseCallCommand,
    parsePictureCommand,
    parseShowOnCommand,
    pickNamed,
    quickReply,
    showTarget,
    type CallCommand,
    type PictureCommand,
    type ShowOnCommand,
} from './lib/quick';
import {
    directYouTubeTarget,
    findPlayer,
    fold,
    isNamedChannel,
    isPowerOn,
    parsePlayerRows,
    pickDevice,
    parseYouTubeCommand,
    pickBest,
    searchYouTube,
    spokenTitle,
    type YouTubeDevice,
    type YouTubeHit,
    type YouTubeKind,
    type YouTubePlayer,
    youtubeReply,
} from './lib/youtube';
import {
    ADAPTER_DOWN,
    MusicError,
    OUTDATED,
    SPOTIFY_MIN_VERSION,
    musicReply,
    musicRequestOf,
    musicResultData,
    parseMusicCommand,
    parseMusicPlayerRows,
    playMusic,
    playerFor,
    searchMusic,
    spotifyTooOld,
    youtubeMusicQuery,
    type MusicCommand,
    type MusicPlayer,
    type MusicPlayResult,
    type MusicRequest,
    type MusicService,
} from './lib/music';
import {
    bypassesDnd,
    cleanupNotificationText,
    flattenNotification,
    parseSeverity,
    toneFor,
    type Severity,
} from './lib/notifications';
import {
    TriggerEngine,
    effectiveActions,
    parseTriggerRows,
    type TriggerAction,
    type TriggerDef,
    type TriggerResponseRule,
    type TriggerStatus,
} from './lib/triggers';
import { VoiceServer } from './lib/voice/voiceServer';
import { WyomingServer } from './lib/voice/wyoming';
import {
    DEFAULT_PORT as ESPHOME_PORT,
    EsphomeSatellites,
    esphomeAddress,
    esphomeDeviceEnabled,
    encryptEsphomeRows,
    readEsphomeRows,
    withEnabledColumn,
    type EsphomeDevice,
    type TimerEvent,
    type WakeWordConfig,
} from './lib/voice/esphome';
import {
    browseEsphome,
    discoverSatellites,
    movedDevices,
    type DiscoveredDevice,
    type KnownSatellite,
} from './lib/voice/esphomeDiscovery';
import {
    describeWakeWordLanguages,
    parseWakeWordLanguages,
    parseWakeWordProfiles,
    wakeWordLanguage,
    wakeWordPurpose,
    type WakeWordProfile,
} from './lib/voice/wakeWordLanguage';
import {
    MEDIA_COMMANDS,
    NO_EFFECT,
    controlWrite,
    type EsphomeEntity,
    type LightValue,
    type MediaPlayerValue,
    type UpdateInfo,
} from './lib/voice/esphomeEntities';
import { MediaServer, type StreamSource } from './lib/voice/mediaServer';
import {
    STREAM_CONTENT_TYPES,
    STREAM_EXTENSIONS,
    deviceCodecs,
    planStream,
    probeStream,
    transcodeArgs,
    transcodeTarget,
    type TranscodeTarget,
} from './lib/voice/mediaStream';
import {
    BUNDLED_WAKE_WORD_DIR,
    WAKE_WORD_DIR,
    WAKE_WORD_ID_RE,
    WAKE_WORD_URL_PREFIX,
    activateWakeWord,
    loadWakeWord,
    microModelProblem,
    prepareWakeWord,
    readBundledWakeWords,
    type CustomWakeWord,
} from './lib/voice/wakeWords';
import { confirmationTone } from './lib/voice/tone';
import {
    createSttEngine,
    createTtsEngine,
    listVoices,
    listSttModels,
    listTtsModels,
    type EngineContext,
    type VoiceCredentials,
    type SpeechProvider,
} from './lib/voice/engines';
import { pcmFromResponse } from './lib/voice/openrouter';
import { renamedParakeetInstance } from './lib/voice/parakeet';
import { MAX_TTS_CHARS, parseTtsMaxChars, spokenLengthHint } from './lib/voice/ttsCache';
import { CaptureStore, type DiscardedCapture } from './lib/voice/captures';
import { downloadFfmpegStatic, ffmpegStaticPath } from './lib/voice/ffmpegStatic';
import { PiAgentHarness, PI_AGENT_TIMEOUT_SEC, composeInstructions } from './lib/piAgent';
import { SmartText2Command, type T2cOutcome } from './lib/smartT2c';
import {
    AnswerLanguages,
    baseLanguage,
    cellLanguage,
    normalizeVoiceTable,
    parseVoiceGenders,
    parseVoiceTable,
    parseSttTable,
    questionLanguage,
    replyLanguageLine,
    scriptLanguage,
    selfGenderLine,
    voiceGenderHint,
    type VoiceGender,
} from './lib/voice/speechLanguage';
import { AdapterInstaller, type InstallerAdapter } from './lib/installer';
import {
    attachmentNote,
    historyText,
    imageOnlyQuestion,
    isVideoError,
    noVisionText,
    parseAskImages,
    parseAskVideo,
    videoLocation,
    videoNotSupportedText,
    type ImageInput,
    type VideoRef,
} from './lib/media';
import {
    SYSTEM_AI_ID,
    readSystemAi,
    resolveLlm,
    resolveSystemLlm,
    systemAiFingerprint,
    systemAiSelection,
    usesSystemAi,
    type ResolvedLlm,
} from './lib/systemAi';
import type { SttEngine } from './lib/voice/stt';
import type { SpokenInfo, TtsEngine } from './lib/voice/tts';
import type { SatelliteState } from './lib/voice/protocol';
import type { AdapterConfig } from './types';

/**
 * How long a rendered weather context line stays valid. Weather adapters refresh every few minutes at best,
 * so re-reading their whole state tree on every single request would be pure overhead.
 */
const WEATHER_CTX_TTL = 5 * 60 * 1000;

/**
 * How long the NLU device model stays valid. Building it costs a `list_devices` plus a name lookup per
 * device, and one spoken command needs it up to three times (STT hints, NLU, the cloud device list).
 * Enum and name changes drop it at once (see {@link ListCache.onClear}); the TTL only catches devices
 * that were added or renamed elsewhere. After it, a request still gets the last model and a new one is built
 * in the background: on vitanova (2026-12-14) the build took 8.7 s, and as a spoken command comes more seldom than
 * once a minute, nearly every one waited for it ("light off" answered after 10.5 s, 1.5 s of it smart-text2command).
 */
const NLU_DEVICES_TTL_MS = 60_000;

/**
 * How long a question of the cloud model about a script keeps the next request of that source with the cloud model
 * (the reply, e.g. "the kitchen light, every hour", says nothing about a script). As long as pi-agent waits for a
 * confirmation by text.
 */
const SCRIPT_TOPIC_MS = 2 * 60_000;

/**
 * ESPHome satellites that are offline are looked up by their MAC this long after the start (they had time to
 * connect) and then this often while one stays offline: a router that gives a device another address.
 */
const ESPHOME_FOLLOW_FIRST_MS = 2 * 60_000;
const ESPHOME_FOLLOW_EVERY_MS = 5 * 60_000;
/**
 * How long a wake word switched on from the settings waits for the device's answer — it downloads the model while
 * handling the switch, so the answer tells whether that worked.
 */
const WAKE_WORD_ANSWER_MS = 20_000;
/**
 * A control that the device reports back (a switch, a number, a light …) and that did not report within this time
 * after a write is confirmed with the value it reported last: ESPHome reports nothing for a switch set to the value it
 * already has, and a device may ignore a value — the state must not stay unconfirmed then.
 */
const CONTROL_REPORT_MS = 3_000;

/**
 * Why a request skips the local tiers: it names a script, it answers a question about one, or pictures came with it
 * (only the cloud model can see them).
 */
type CloudOnly = 'script' | 'scriptReply' | 'image' | null;

/** Pictures and a video that came with a request (`ask` from Telegram). */
interface Attachments {
    images: ImageInput[];
    /** Only where the sender stored it - the assistant does not look at videos yet. */
    video: VideoRef | null;
}

const NO_ATTACHMENTS: Attachments = { images: [], video: null };

/** Default for `localLlmTimeoutSec`: after this the local model is stopped and the next tier answers. */
const LOCAL_LLM_TIMEOUT_SEC = 15;
/**
 * Answer length cap of the local model. It answers small talk and general questions, mostly by voice, and
 * on a Raspberry Pi every token costs about a fifth of a second — 512 tokens would be a minute and a half.
 */
const LOCAL_LLM_MAX_TOKENS = 256;

/**
 * The replies the assistant speaks verbatim, whatever the question was. They are pre-synthesised into
 * the TTS cache at startup; everything else is cached on first use.
 */
/** Fields of the Voice tab the voice test takes from the unsaved form (everything an STT or TTS engine is built from). */
/** Transports whose answer is spoken by a satellite (and therefore cut at `ttsMaxChars`). */
const VOICE_TRANSPORTS: ReadonlySet<string> = new Set(['esphome', 'udp', 'native', 'wyoming']);

/** Appended to a failed ffmpeg start: the usual cause is a missing binary or a wrong path. */
const FFMPEG_HINT = ' — install ffmpeg, or download it or set its path on the Voice tab';

/** `sendTo(<instance>, 'ask', …)`: a text question, or a recording (`audio`) when there is no text. */
interface AskMessage {
    text?: string;
    /** Conversation key, e.g. `telegram:Max`; empty = the admin chat. */
    source?: string;
    /** Base64 recording, used when `text` is empty (e.g. a Telegram voice message). */
    audio?: string;
    /** `ogg`, `mp3`, `wav`, `pcm` … — anything but WAV/PCM is decoded with ffmpeg. */
    format?: string;
    /** Only for `pcm` (16-bit mono); default 16000. */
    sampleRate?: number;
    /** Recognition language; default = the voice language. */
    language?: string;
    /** The caller reads the answer aloud (dialog mode of the admin chat): the model is asked for a short spoken answer. */
    spoken?: boolean;
    /**
     * `chat`: a free question, like a wake word for free questions only — no routines, no commands of the house, the
     * cloud model without the device list and its tools, in a conversation of its own (`<source>-chat`). The summary
     * of the admin's Mio sends it. Default `home`.
     */
    purpose?: 'home' | 'chat';
    /**
     * A question on its own: answered without the earlier turns of its conversation, and kept for no later one;
     * pi-agent starts its conversation anew. The summary of the admin's Mio sends it: with the earlier summaries in
     * the history, a model repeated them and then wrote garbled text.
     */
    once?: boolean;
    /** Pictures for the cloud model: `[{ data: base64, mimeType }]`, at most 4 (see lib/media). */
    images?: unknown;
    /**
     * A video, never as content: `{ url, mimeType?, durationSec?, size? }` with an `iobdisk://` URL, or
     * `{ adapter, path, ... }` of the ioBroker file storage.
     */
    video?: unknown;
}

const VOICE_FORM_FIELDS = [
    'voiceLanguage',
    'sttProvider',
    'sttModel',
    'sttBaseUrl',
    'sttServerKey',
    'openrouterSttModel',
    'voskModel',
    'parakeetInstance',
    'ttsProvider',
    'ttsVoice',
    'ttsModel',
    'voiceCredentialType',
    'voiceApiKey',
    'voiceCredentialId',
    'openrouterSpeechKey',
    'openrouterCredentialId',
    'openrouterTtsModel',
    'openrouterVoice',
    'azureSpeechKey',
    'azureSpeechRegion',
    'azureCredentialId',
    'azureVoice',
    'awsAccessKeyId',
    'awsSecretAccessKey',
    'awsRegion',
    'awsCredentialId',
    'awsVoice',
    'piperVoice',
    'voiceAdapterVoice',
    'ttsVoices',
];
/** Of those, the protected ones: the browser never gets them, so an empty value there means "keep the saved one" */
const VOICE_FORM_SECRETS = [
    'voiceApiKey',
    'openrouterSpeechKey',
    'azureSpeechKey',
    'awsSecretAccessKey',
    'sttServerKey',
];

/** How long ioBroker.voice may take for one recognition or one spoken part (queue, loading an unloaded model, a slow host). */
const PARAKEET_TIMEOUT_MS = 60_000;

/** Adapters a button in the settings installs, and the setting that gets their instance. */
const HELPER_ADAPTERS = new Map<string, 'piAgentInstance' | 'parakeetInstance' | 'smartT2cInstance'>([
    ['pi-agent', 'piAgentInstance'],
    ['voice', 'parakeetInstance'],
    ['smart-text2command', 'smartT2cInstance'],
]);

/** An empty `ask` from the same caller is reported at most this often. */
const EMPTY_ASK_REPORT_MS = 60_000;

/** How long to wait for a device to confirm a write, and how often to look. */
const ACK_TIMEOUT_MS = 2000;
const ACK_POLL_MS = 150;
/** How long an open 3D view of home3d gets to confirm what it shows (`home3d.N.show` with ack). */
const HOME3D_ACK_MS = 2500;
/** How long a TV may take to report "on" after it was switched on for YouTube. */
const TV_POWER_TIMEOUT_MS = 30_000;
/** How long youtube-remote may take to acknowledge a play command (it goes through Google's lounge). */
const YOUTUBE_ACK_TIMEOUT_MS = 8000;
/** Wait at most this long for spotify-premium: a search plus, on a sleeping device, a transfer and a second try. */
const SPOTIFY_TIMEOUT_MS = 15000;
/** The time another adapter gets for a command of the shared catalog (HELP.md rule 9: ~15 s, then `pending`). */
const STANDARD_TIMEOUT_MS = 20000;
/** How long the lists of other adapters (`camera.getCameras`, `screen.getScreens` …) are reused. */
const STANDARD_LIST_MS = 60000;
/** A thing of another adapter's list (a camera, a screen, a recipient), with the instance that listed it. */
interface StandardItem {
    id: string;
    name: string;
    room?: string;
    raw: Record<string, unknown>;
    instance: string;
}
/** Pause before the play command is repeated once on a TV that just booted. */
const YOUTUBE_RETRY_MS = 5000;

/** Outcome of {@link Assistant.playYouTube}: the reply to speak plus what was found. */
interface YouTubePlayResult {
    ok: boolean;
    text: string;
    player?: string;
    hit?: YouTubeHit;
    alternatives?: YouTubeHit[];
    poweringOn?: boolean;
}

/**
 * Did the device end up with the value we asked for? Compared loosely: a dimmer told `30` may report
 * `30.0`, a switch told `true` may report `1`, and a lamp told 100 % may settle at 99 % — insisting on
 * strict equality would report a failure for a command that plainly worked.
 */
function valuesMatch(actual: unknown, expected: unknown): boolean {
    if (actual === expected) {
        return true;
    }
    if (typeof expected === 'boolean' || typeof actual === 'boolean') {
        return Boolean(actual) === Boolean(expected);
    }
    const a = Number(actual);
    const b = Number(expected);
    if (Number.isFinite(a) && Number.isFinite(b)) {
        return Math.abs(a - b) <= Math.max(1, Math.abs(b) * 0.02);
    }
    return String(actual).trim().toLowerCase() === String(expected).trim().toLowerCase();
}

/** Whether an ESPHome entity id can be the last part of an ioBroker id (empty ones came from ESPHome 2026). */
function isControlId(objectId: string): boolean {
    return !!objectId && !/[^\p{Ll}\p{Lu}\p{Nd}_-]/u.test(objectId);
}

/**
 * ioBroker role for a measurement, derived from its unit — a `value.temperature` shows up with the right
 * icon and in the right place in vis, where a bare `value` is just a number.
 */
function sensorRole(entity: { unit?: string }): string {
    const unit = (entity.unit || '').trim().toLowerCase();
    if (unit === '°c' || unit === '°f' || unit === 'k') {
        return 'value.temperature';
    }
    if (unit === '%') {
        return 'value.humidity'; // the only percentage a voice box reports is its humidity
    }
    if (unit === 'lx' || unit === 'lux') {
        return 'value.brightness';
    }
    if (unit === 'hpa' || unit === 'mbar' || unit === 'pa') {
        return 'value.pressure';
    }
    if (unit === 'ppm' || unit === 'ppb') {
        return 'value.co2';
    }
    if (unit === 'db' || unit === 'dba') {
        return 'value.volume';
    }
    return 'value';
}

/** Heading for a category answer, so "18 °C, 21 °C" says what it is about. */
const CATEGORY_LABELS: Record<string, { de: string; en: string; ru: string }> = {
    temperature: { de: 'Temperatur', en: 'Temperature', ru: 'Температура' },
    humidity: { de: 'Luftfeuchtigkeit', en: 'Humidity', ru: 'Влажность' },
    illuminance: { de: 'Helligkeit', en: 'Brightness', ru: 'Освещённость' },
    pressure: { de: 'Luftdruck', en: 'Pressure', ru: 'Давление' },
    airQuality: { de: 'Luftqualität', en: 'Air quality', ru: 'Качество воздуха' },
};

/**
 * Put a word to an air-quality number, because the number alone means nothing when spoken. Only for
 * the IAQ scale (0–500, unitless or labelled IAQ) — a CO₂ value in ppm is a different scale and is
 * better left unlabelled than labelled wrongly. Thresholds from the BME680/BSEC IAQ classification,
 * as used by the Python original.
 */
function iaqLabel(value: unknown, unit: string, lang: string): string {
    const iaq = Number(value);
    const u = unit.trim().toLowerCase();
    if (!Number.isFinite(iaq) || (u !== '' && u !== 'iaq')) {
        return '';
    }
    const scale: [number, string, string, string][] = [
        [50, 'sehr gut', 'excellent', 'отлично'],
        [100, 'gut', 'good', 'хорошо'],
        [150, 'mäßig', 'moderate', 'умеренно'],
        [200, 'schlecht', 'poor', 'плохо'],
        [300, 'sehr schlecht', 'very poor', 'очень плохо'],
        [Number.POSITIVE_INFINITY, 'extrem schlecht', 'extremely poor', 'крайне плохо'],
    ];
    const row = scale.find(([limit]) => iaq <= limit);
    if (!row) {
        return '';
    }
    return lang === 'ru' ? row[3] : lang === 'de' ? row[1] : row[2];
}

/** NLU actions that only switch something; their success is what the confirmation tone replaces. */
const CONTROL_ACTIONS = new Set(['on', 'off', 'level', 'color', 'volumeSet']);

/**
 * Rule-NLU intents that are not about a device: with `nluEngine: 'smart-text2command'` the rules keep these, and
 * every device command goes to smart-text2command.
 */
const ASSISTANT_ACTIONS = new Set([
    'timerSet',
    'timerQuery',
    'timerCancel',
    'alarmSet',
    'alarmQuery',
    'alarmCancel',
    'timeQuery',
    'dateQuery',
    'weatherQuery',
    'volumeSet',
]);

/** An intent in one line for the request trace: "level Rollo (Büro) = 30", "timerSet 300 s", "alarmSet 7:05". */
function describeIntent(intent: NluIntent): string {
    let text = intent.action;
    if (intent.device) {
        text += ` ${intent.device.name}${intent.device.room ? ` (${intent.device.room})` : ''}`;
    } else if (intent.room) {
        text += ` (${intent.room})`;
    }
    if (intent.value !== undefined) {
        text += ` = ${JSON.stringify(intent.value)}`;
    } else if (intent.durationSec !== undefined) {
        text += ` ${intent.durationSec} s`;
    } else if (intent.hour !== undefined) {
        text += ` ${intent.hour}:${String(intent.minute ?? 0).padStart(2, '0')}`;
    }
    if (intent.delaySec !== undefined) {
        text += ` in ${intent.delaySec} s`;
    } else if (intent.at) {
        text += ` at ${intent.at.day ? `+${intent.at.day}d ` : ''}${intent.at.hour}:${String(intent.at.minute).padStart(2, '0')}`;
    }
    return text;
}

/** A device command for later ("in 2 Stunden", "um 22 Uhr") — goes into the calendar, not to the device */
function isDeferred(intent: NluIntent): boolean {
    return intent.delaySec !== undefined || !!intent.at;
}

/** Longest wait for a provider's voice list when the gender of a voice is looked up at the start. */
const VOICE_GENDER_TIMEOUT_MS = 15_000;

const FIXED_REPLIES: Record<'de' | 'en' | 'ru', string[]> = {
    de: ['Ok.', 'Erledigt.'],
    en: ['Okay.', 'Done.'],
    ru: ['Хорошо.', 'Готово.'],
};

/** A tts value is treated as an audio file (not text) when it looks like an mp3/wav/… URL or path. */
function isAudioRef(v: string): boolean {
    return /\.(mp3|wav|ogg|flac|m4a|aac|opus)(\?.*)?$/i.test(v.trim());
}

/** ioBroker language code → an English language name for the translation prompt. */
function languageLabel(lang?: string): string {
    const map: Record<string, string> = {
        en: 'English',
        de: 'German',
        ru: 'Russian',
        pt: 'Portuguese',
        nl: 'Dutch',
        fr: 'French',
        it: 'Italian',
        es: 'Spanish',
        pl: 'Polish',
        uk: 'Ukrainian',
        'zh-cn': 'Chinese',
    };
    return map[lang || 'en'] || 'English';
}

/** Names per request to the model when translating all device names: its answer must stay short enough to be whole. */
const NAME_BATCH = 40;

/** A proposed translation of a device name (tab Devices), saved only after the user looked at it. */
interface NameProposal {
    stateId: string;
    room: string;
    type: string;
    source: string;
    translation: string;
    /** where it goes: the smartName of the state, or `common.name` of the channel/device */
    where: 'smartName' | 'name';
}

/** One row of the admin device/ACL editor. */
interface DeviceListEntry {
    key: string;
    /** Resolved display name (smartName in requested lang → parent name → detector name). */
    name: string;
    /** Raw `common.smartName`: string, per-language map, or null (for the multi-language editor). */
    smartName: string | Record<string, string> | null;
    /** Language-independent fallback name (parent/detector), shown when no smartName exists. */
    autoName: string;
    /** The translated `common.name` of the device's object ({de: "Stehlampe", ru: "Торшер"}), null for a plain name. */
    autoNames: Record<string, string> | null;
    type: string;
    room: string;
    stateIds: string[];
    writableStateIds: string[];
}

class Assistant extends Adapter {
    declare config: AdapterConfig;
    /** Cloud LLM; `null` with provider "none" (local tiers only) or before `onReady` finished. */
    private agent: LlmAgent | null = null;
    /** Provider "pi-agent": the cloud tier is a pi-agent instance instead of {@link agent}. */
    private piAgent: PiAgentHarness | null = null;
    /** `nluEngine: 'smart-text2command'`: device commands go to this instance instead of the built-in rules. */
    private smartT2c: SmartText2Command | null = null;
    /** Installs pi-agent / voice from the settings; created on the first use. */
    private installer: AdapterInstaller | null = null;
    /** The cloud LLM of the instance (own or system-wide settings); `null` without one. */
    private llm: ResolvedLlm | null = null;
    /** What of `system.ai` this instance depends on, while it takes the system-wide AI settings. */
    private systemAiWatch: { fingerprint: string; credentialId: string } | null = null;
    /** Set once `onReady` initialised the pipeline — with or without a cloud {@link agent}. */
    private ready = false;
    private mcp: InProcessMcp | null = null;
    /** Who asked what and how it was answered (admin chat); null until `onReady` read the config. */
    private journal: Journal | null = null;
    /** Short-TTL cache for the expensive device/room/function listings; invalidated on enum changes. */
    private listCache: ListCache | null = null;
    /**
     * The NLU device model of {@link getNluDevices} per language of the names, shared by all callers (and concurrent
     * requests).
     */
    private readonly nluDevices = new Map<string, { at: number; result: Promise<NamedModel>; done?: boolean }>();
    /** The last device model built per language, also after its time ran out, and when its build started. */
    private readonly lastNluDevices = new Map<string, { at: number; model: NamedModel }>();
    /** When an enum or name change dropped the device models: one built before it does not answer a request. */
    private nluChangedAt = 0;
    /** Cache of a `<base>.SET` level state id → its writable boolean sibling switch (`<base>.ON_SET`/`.ON`), or ''. */
    private readonly siblingSwitch = new Map<string, string>();
    /** Tier-1a local LLM (node-llama-cpp), lazily loaded when enabled + installed; null otherwise. */
    private localLlm: LocalLlm | null = null;
    /** Guards against concurrent local-LLM loads. */
    private localLlmLoading: Promise<void> | null = null;
    /** Last reported local-LLM download percent (to throttle state writes / avoid log spam). */
    private lastLlmPct = -1;
    /** Local models: files, downloads, statistics (created in onReady). */
    private models: ModelManager | null = null;
    /** A benchmark of the active local model is running. */
    private benchmarkRunning = false;
    /** A running "Download ffmpeg" - a second click waits for the same download. */
    private ffmpegDownload: Promise<string> | null = null;
    /** UDP voice server for satellites (only when voiceEnabled); null otherwise. */
    private voice: VoiceServer | null = null;
    /** Wyoming TCP endpoint (only when wyomingEnabled); null otherwise. */
    private wyoming: WyomingServer | null = null;
    /** ESPHome voice satellites we dial out to (only when esphomeEnabled); null otherwise. */
    private esphome: EsphomeSatellites | null = null;
    /** Serves spoken replies to ESPHome satellites over HTTP; null unless those are enabled. */
    private media: MediaServer | null = null;
    /** Table address of an ESPHome satellite → whether it is connected (absent = not since the start). */
    private readonly esphomeOnline = new Map<string, boolean>();
    /** Looks for ESPHome satellites that got another address, see {@link followEsphomeAddresses}. */
    private esphomeFollowTimer: ReturnType<typeof setTimeout> | null = null;
    private esphomeFollowBusy = false;
    /** Password and key of the ESPHome table are listed in `encryptedNative` of this instance */
    private esphomeSecretsEncrypted = false;
    /** Uploaded wake words (`assistant.0/wakewords/`), offered to every ESPHome satellite. */
    private readonly customWakeWords = new Map<string, CustomWakeWord>();
    /** Loads {@link customWakeWords} once from the file storage; later calls wait for the same load. */
    private customWakeWordsLoaded: Promise<void> | null = null;
    /** The wake words shipped in the package (`wake-word/`), read once on first use. */
    private bundledWakeWords: Promise<CustomWakeWord[]> | null = null;
    /** Short-term per-source conversation memory (in-memory, TTL) for follow-up questions. */
    private readonly context = new ConversationStore();
    /** Questions the assistant asked and is waiting for an answer to (`askUser`), keyed by source. */
    private readonly pending = new PendingQuestions();
    /** Satellite ids whose state objects have already been created (avoid re-creating on every update). */
    private readonly satStatesEnsured = new Set<string>();
    /** Satellite ids whose `unreach` object exists (see setSatelliteAlive). */
    private readonly satUnreachEnsured = new Set<string>();
    /** Sanitised satellite state-id → real device name (for the per-satellite `tts` announce state). */
    private readonly satDeviceById = new Map<string, string>();
    /** Satellite ids that already have the wake-word states — only ESPHome devices report any. */
    private readonly satWakeWordStatesEnsured = new Set<string>();
    /** Timers already mirrored onto the ESPHome satellites, so we can tell a cancel from an update. */
    private mirroredTimers = new Map<string, TimerInfo>();
    /** Per satellite: resolves once its control objects exist, so state writes can wait for them. */
    private readonly satControlsReady = new Map<string, Promise<void>>();
    /** Per control (`<satId>.<objectId>`) written but not reported back yet: confirms it after CONTROL_REPORT_MS. */
    private readonly controlReports = new Map<string, ioBroker.Timeout | undefined>();
    /** Per media player (`<satId>.<objectId>`): the newest URL write, so a slow look at an older one cannot win. */
    private readonly mediaPlays = new Map<string, number>();
    /** Per media player: the path of its live stream through ffmpeg on the media server, while there is one. */
    private readonly mediaStreamPaths = new Map<string, string>();
    /** Whether ffmpeg starts, per binary, looked up at most once a minute (playing a URL asks every time). */
    private ffmpegCheck: { bin: string; ok: boolean; at: number } | null = null;
    /** Satellites whose `volume` state exists and is subscribed (see updateSatelliteVolume). */
    private readonly satVolumeEnsured = new Set<string>();
    /** ESPHome satellite id → `<table address> <mac>` already written to its object (see markEsphomeSatellite). */
    private readonly satEsphomeMarked = new Map<string, string>();
    /** Native (ioBroker) satellite state-id → sender instance id, so we can push announcements back to it. */
    private readonly nativeSatFrom = new Map<string, string>();
    /** Countdown timers / reminders (roadmap #2); mirrored into `timers.*` states. Null until onReady. */
    private timers: TimerManager | null = null;
    /** Per-timer `timers.items.<id>` channels currently rendered, so we can delete the ones that expire. */
    private readonly timerObjIds = new Set<string>();
    /** Alarms at a fixed clock time (roadmap #2); mirrored into `alarms.*` states. Null until onReady. */
    private alarms: AlarmManager | null = null;
    /** Per-alarm `alarms.items.<id>` channels currently rendered. */
    private readonly alarmObjIds = new Set<string>();
    /** Proactive triggers (roadmap A2); mirrored into `triggers.*` states. Null until onReady. */
    private triggers: TriggerEngine | null = null;
    /** Per-trigger `triggers.items.<id>` channels currently rendered. */
    private readonly triggerObjIds = new Set<string>();
    /** Foreign states the loaded triggers watch (exactly what we subscribed to). */
    private readonly triggerStateIds = new Set<string>();
    /** Master switch (`triggers.enabled`): false suppresses every trigger's effect. */
    private triggersEnabled = true;
    /** Long-term memory (roadmap #6); mirrored into `memory.*` states. Null until onReady / when disabled. */
    private memory: MemoryStore | null = null;
    /** Per-memory `memory.items.<id>` channels currently rendered. */
    private readonly memoryObjIds = new Set<string>();
    /** Phrase-triggered macros from the configuration ("Gute Nacht" → five actions). */
    private routines: Routine[] = [];
    /** Named announcement targets (roadmap B2): groups of rooms and people, from the configuration. */
    private announceTargets: TargetGroup[] = [];
    /** YouTube players from the configuration; the first one is the default. */
    private youtubePlayers: YouTubePlayer[] = [];
    /** Spotify Connect devices through spotify-premium (the settings table `musicPlayers`) */
    private configuredMusicPlayers: MusicPlayer[] = [];
    /**
     * Players of other music adapters with `media.getPlayers`, `media.search` and `media.play` of the shared catalog
     * (HELP.md), found by `help`; instances of the settings table are not repeated.
     */
    private discoveredMusicPlayers: MusicPlayer[] = [];
    /** The players music can go to: the settings table first, then the ones found by `help`. */
    private get musicPlayers(): MusicPlayer[] {
        return this.discoveredMusicPlayers.length
            ? [...this.configuredMusicPlayers, ...this.discoveredMusicPlayers]
            : this.configuredMusicPlayers;
    }
    /** Commands of other adapters that follow the shared catalog (HELP.md), from their `help`. Null until onReady. */
    private standards: StandardRegistry | null = null;
    /** Lists of other adapters (`camera.getCameras`, `screen.getScreens` …) for a short while, by standard. */
    private readonly standardLists = new Map<string, { ts: number; items: StandardItem[] }>();
    private standardsTimer: ReturnType<typeof setTimeout> | null = null;
    private standardsInterval: ReturnType<typeof setInterval> | null = null;
    /**
     * Where the request being answered came from, for the LLM tools: a tool only gets the model's
     * arguments, but "play X" from the bedroom satellite should go to the bedroom TV.
     */
    private readonly requestOrigin = new AsyncLocalStorage<{
        source: string;
        room: string;
        voice: boolean;
        /** Id of the satellite under `satellites.*` a voice request came from; '' for chat, Telegram, scripts. */
        satellite: string;
        attachments: Attachments;
        /** Language the question was asked in ({@link questionLanguage}); fixed answers are given in it. */
        language: string;
        /**
         * Language the satellite listens in for this conversation: the one of its wake word (`wakeWordLanguages`),
         * '' = the voice language. pi-agent asks its yes/no questions in it, so the answer is understood.
         */
        listenLanguage: string;
        /** The instance that sent the `ask` (`telegram.0`): "schick mir …" answers into its chat */
        caller: string;
        /** Who asked there (Telegram chat id or user), the recipient of "mir" */
        recipient: string;
        /**
         * Said with a wake word for free questions only (`wakeWordLanguages`, purpose `chat`): no commands of the house,
         * no device list, no tools — the model answers from what it knows, in a conversation of its own.
         */
        freeTalk: boolean;
        /** A question on its own (`ask` with `once`): no earlier turns go along, and it is kept for no later one. */
        once: boolean;
        /**
         * Set while a routine runs a command of its own: it starts no other routine, and the beep of a switch command
         * is only noted (`beep`), so the routine beeps once at its end and not after every command.
         */
        routine?: { beep: boolean };
    }>();
    /** The table `wakeWordLanguages`: language and purpose per wake word; read once, the settings restart the adapter. */
    private wakeProfiles: Map<string, WakeWordProfile> | null = null;
    /** Column "gender" of the table `ttsVoices` (ISO code → gender); read once like the wake word table. */
    private genders: Record<string, VoiceGender> | null = null;
    /** Gender of the voices as the providers tell it or the voices are known ({@link detectVoiceGenders}). */
    private readonly detectedGenders: Record<string, VoiceGender> = {};
    /** Who is at home (roadmap B1); mirrored into `presence.*`. Null until onReady. */
    private presence: PresenceTracker | null = null;
    /** Satellites currently set to Do-Not-Disturb, by state id (mirrors `satellites.<id>.dnd`). */
    private readonly dndById = new Map<string, boolean>();
    /** Global Do-Not-Disturb (`dnd`): suppresses every announcement except priority/alert ones. */
    private globalDnd = false;
    /** Cached weather context line (see `buildWeatherContext`); `key` = source + language. */
    private weatherCtx: { key: string; ts: number; text: string } | null = null;
    /** Active "ringing" sessions (a timer/alarm looping its sound until stopped or timed out). */
    private readonly rings: {
        target: string | null;
        stopped: boolean;
        timeout: ReturnType<typeof setTimeout> | null;
    }[] = [];

    public constructor(options: Partial<AdapterOptions> = {}) {
        super({ ...options, name: 'assistant' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('objectChange', this.onObjectChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * ioBroker.voice was called ai-parakeet up to its 0.1.x. Once its instance `voice.<n>` exists, the setting
     * `ai-parakeet.<n>` moves to it. The new instance, or '' when nothing changes.
     */
    private async renamedParakeet(): Promise<string> {
        const next = renamedParakeetInstance(this.config.parakeetInstance || '');
        if (!next) {
            return '';
        }
        try {
            if (!(await this.getForeignObjectAsync(`system.adapter.${next}`))) {
                return '';
            }
        } catch {
            return '';
        }
        this.log.info(
            `ai-parakeet was renamed to voice: the speech recognition now uses ${next} instead of ${this.config.parakeetInstance}`,
        );
        return next;
    }

    /**
     * Take the passwords and keys of the ESPHome table from the instance object if some are still stored as plain
     * text: js-controller "decrypted" them on start, so they are unusable in `this.config`. True if they have to be
     * written again, encrypted.
     */
    private async readEsphomeSecrets(): Promise<boolean> {
        let obj: ioBroker.InstanceObject | null | undefined;
        try {
            obj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
        } catch (e) {
            this.log.warn(`Could not read the settings: ${(e as Error).message}`);
        }
        this.esphomeSecretsEncrypted = !!obj?.encryptedNative?.includes('esphomeDevices.encryptionKey');
        if (!this.esphomeSecretsEncrypted) {
            return false;
        }
        const { rows, plain } = readEsphomeRows(
            (obj?.native as Partial<AdapterConfig> | undefined)?.esphomeDevices,
            this.secretCodec,
        );
        if (plain) {
            this.config.esphomeDevices = rows;
        }
        return plain;
    }

    private readonly secretCodec = {
        encrypt: (value: string): string => this.encrypt(value),
        decrypt: (value: string): string => this.decrypt(value),
    };

    /** The rows of the ESPHome table as they have to be written into the instance object. */
    private storedEsphomeRows(rows: AdapterConfig['esphomeDevices']): AdapterConfig['esphomeDevices'] {
        return this.esphomeSecretsEncrypted ? encryptEsphomeRows(rows, this.secretCodec) : rows;
    }

    /**
     * Settings that an update made outdated, written in one go; the instance then restarts. True if something was
     * written.
     */
    private async migrateConfig(): Promise<boolean> {
        const native: Partial<AdapterConfig> = {};
        const parakeet = await this.renamedParakeet();
        if (parakeet) {
            native.parakeetInstance = parakeet;
        }
        const voices = normalizeVoiceTable(this.config.ttsVoices);
        if (voices) {
            this.log.info('The table "voice per answer language" has a drop-down now: its rows got the language code');
            native.ttsVoices = voices as AdapterConfig['ttsVoices'];
        }
        // The table of ESPHome satellites has a checkbox "Active": rows from before it are on.
        const plainSecrets = await this.readEsphomeSecrets();
        const esphomeRows = withEnabledColumn(this.config.esphomeDevices);
        if (esphomeRows) {
            this.log.info('The table of ESPHome satellites has a checkbox "Active" now: its rows are switched on');
        }
        if (plainSecrets) {
            this.log.info('The passwords and keys of the ESPHome satellites are stored encrypted now');
        }
        if (esphomeRows || plainSecrets) {
            native.esphomeDevices = this.storedEsphomeRows(esphomeRows || this.config.esphomeDevices);
        }
        if (!Object.keys(native).length) {
            return false;
        }
        try {
            await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, { native });
            return true;
        } catch (e) {
            this.log.warn(`Could not update the settings: ${(e as Error).message}`);
            return false;
        }
    }

    private async onReady(): Promise<void> {
        if (await this.migrateConfig()) {
            // The instance restarts with the new settings.
            return;
        }
        const cfg = this.config;
        // Provider "none": no cloud LLM at all — only the local tiers (routines, rule-based NLU, timers,
        // alarms, the local model) answer. The ioBroker tools are still built: the NLU switches through them.
        const provider = cfg.provider || 'openai';
        const localOnly = provider === 'none';
        // Provider "pi-agent": the adapter pi-agent is the cloud tier, with its own model, key and tools.
        const harness = provider === 'pi-agent';
        // Provider "system" (or no key of its own): provider, model and key of the system-wide AI settings.
        if (!localOnly && !harness && usesSystemAi(cfg)) {
            await this.watchSystemAi();
        }
        const resolved = localOnly || harness ? null : await resolveLlm(this, cfg);
        this.llm = resolved && !('error' in resolved) ? resolved : null;
        // speech of the same vendor reuses the key of the LLM
        const llmKey: LlmKey | null = this.llm ? { provider: this.llm.provider, apiKey: this.llm.apiKey } : null;
        await this.setupJournal();

        if (harness && !(cfg.piAgentInstance || '').trim()) {
            this.log.warn(
                'Provider "pi-agent" without an instance — choose the pi-agent instance in the adapter settings.',
            );
            await this.setStateAsync('info.connection', { val: false, ack: true });
            return;
        }
        if (resolved && 'error' in resolved) {
            this.log.warn(resolved.error);
            await this.setStateAsync('info.connection', { val: false, ack: true });
            return;
        }
        if (this.llm?.system) {
            this.log.info(`LLM from the system-wide AI settings: ${this.llm.provider} · ${this.llm.model || 'auto'}`);
        }

        try {
            this.mcp = this.journalMcp(
                await createInProcessMcp({
                    adapter: this,
                    language: this.language,
                    allowSetState: cfg.allowWriteStates,
                    allowObjectChange: cfg.allowObjectChange,
                }),
            );
            this.listCache = new ListCache();
            this.listCache.onClear = () => {
                this.nluDevices.clear();
                this.nluChangedAt = Date.now();
            };
            const { tools, denied } = await buildMcpTools(this.mcp, cfg, this.listCache, (id, fb) =>
                this.resolveDeviceName(id, fb),
            );
            // Let the cloud LLM handle timers/alarms too (for phrasings the rule-based NLU misses).
            tools.push(...this.buildTimerTools(), ...this.buildAlarmTools());
            if (cfg.useLongTermMemory !== false) {
                tools.push(...this.buildMemoryTools());
            }
            if ((cfg.weatherInstance || '').trim()) {
                tools.push(this.buildWeatherTool());
            }
            if ((cfg.calendarInstance || '').trim()) {
                tools.push(...this.buildCalendarTools());
            }
            if (cfg.voiceEnabled) {
                // Only useful with satellites: without voice there is nothing to speak on.
                tools.push(this.buildAnnounceTool());
            }
            this.youtubePlayers = parsePlayerRows(cfg.youtubePlayers);
            if (this.youtubePlayers.length) {
                // Before the tools are built: their descriptions carry the player names, which an instance
                // row only gets from its device.
                for (const player of this.youtubePlayers) {
                    if (!(await this.resolveYouTubePlayer(player))) {
                        this.log.warn(`YouTube: ${player.instance} has no paired TV yet — pair one in its settings.`);
                    }
                }
                tools.push(...this.buildYouTubeTools());
                this.log.info(`YouTube players: ${this.youtubePlayers.map(p => p.name).join(', ')}.`);
            }
            // a row of another adapter than spotify-premium plays through the commands of the shared catalog
            this.configuredMusicPlayers = parseMusicPlayerRows(cfg.musicPlayers).map(p =>
                p.instance.startsWith('spotify-premium.') ? p : { ...p, standard: true },
            );
            if (this.configuredMusicPlayers.length) {
                tools.push(...this.buildMusicTools());
                this.log.info(
                    `Music players: ${this.configuredMusicPlayers.map(p => `${p.name} (${p.instance}${p.device ? ` › ${p.device}` : ''})`).join(', ')}.`,
                );
            }
            this.log.info(`ioBroker tools enabled (${tools.length}): ${tools.map(t => t.name).join(', ')}`);
            if (denied.length) {
                this.log.debug(`Tools denied by access settings: ${denied.join(', ')}`);
            }
            // Bust the device/room cache when room/function memberships change (new device shows within TTL anyway).
            this.subscribeForeignObjects('enum.rooms.*');
            this.subscribeForeignObjects('enum.functions.*');

            if (cfg.useLocalNlu && cfg.nluEngine === 'smart-text2command') {
                const instance = (cfg.smartT2cInstance || '').trim().replace(/^system\.adapter\./, '');
                if (instance) {
                    this.smartT2c = new SmartText2Command(this, instance);
                    this.log.info(`Device commands are understood by ${instance} instead of the built-in rules.`);
                } else {
                    this.log.warn(
                        'Device commands by smart-text2command, but no instance is chosen — the built-in rules answer them.',
                    );
                }
            }
            if (harness) {
                this.piAgent = new PiAgentHarness(
                    this,
                    cfg.piAgentInstance.trim(),
                    Math.max(5, Number(cfg.piAgentTimeoutSec) || PI_AGENT_TIMEOUT_SEC) * 1000,
                );
            } else if (this.llm) {
                this.agent = new LlmAgent({
                    provider: this.llm.provider,
                    apiKey: this.llm.apiKey,
                    model: this.llm.model,
                    baseUrl: this.llm.baseUrl,
                    reasoningEffort: this.llm.reasoningEffort,
                    systemPrompt: cfg.systemPrompt || '',
                    maxTokens: cfg.maxTokens || 1024,
                    tools: tools.map(t => this.journalTool(t)),
                    log: this.log,
                    trace: step => this.journal?.step(step),
                });
            }
        } catch (e) {
            this.log.error(`Could not initialise assistant: ${(e as Error).message}`);
            await this.setStateAsync('info.connection', { val: false, ack: true });
            return;
        }

        await this.setStateAsync('info.connection', { val: true, ack: true });
        this.ready = true;
        // The shared commands of other adapters: asked in the background, so the first request does not wait for
        // the `help` of every instance; again shortly before the registry would ask by itself
        this.standards = new StandardRegistry({
            namespace: this.namespace,
            getObjectViewAsync: (design, search, params) => this.getObjectViewAsync(design, search, params),
            getForeignStateAsync: id => this.getForeignStateAsync(id),
            sendToAsync: (instance, command, message, options) => this.sendToAsync(instance, command, message, options),
            log: this.log,
        });
        this.standardsTimer = setTimeout(() => {
            this.standardsTimer = null;
            this.refreshStandards().catch(e => this.log.debug(`Shared commands: ${(e as Error).message}`));
        }, 15000);
        this.standardsInterval = setInterval(
            () => this.refreshStandards().catch(e => this.log.debug(`Shared commands: ${(e as Error).message}`)),
            REGISTRY_TTL_MS - 60000,
        );
        this.subscribeStates('text.request');
        // Meta object backing this instance's file storage (so the admin can upload sound assets and the
        // adapter can read them back for timer/alarm jingles).
        await this.setForeignObjectNotExistsAsync(this.namespace, {
            type: 'meta',
            common: { name: 'assistant data', type: 'meta.user' },
            native: {},
        });
        await this.ensureBuiltinSounds();
        this.subscribeStates('stopRinging');
        // Spoken system notifications + Do-Not-Disturb (per satellite: see ensureSatelliteObjects).
        this.subscribeStates('notify.text');
        this.subscribeStates('notify.alert');
        this.subscribeStates('dnd');
        this.globalDnd = (await this.getStateAsync('dnd'))?.val === true;
        if (this.globalDnd) {
            this.log.info('Do-Not-Disturb is on — only alerts will be announced.');
        }
        await this.setupTimers();
        await this.setupAlarms();
        if (cfg.useLongTermMemory !== false) {
            await this.setupMemory();
        }
        this.routines = parseRoutineRows(cfg.routines, { warn: message => this.log.warn(message) });
        if (this.routines.length) {
            this.log.info(`Routines: ${this.routines.map(r => r.name).join(', ')}.`);
        }
        this.announceTargets = parseTargetRows(cfg.announceTargets);
        if (this.announceTargets.length) {
            this.log.info(
                `Announcement targets: ${this.announceTargets.map(t => `${t.name} (${t.kind})`).join(', ')}.`,
            );
        }
        await this.setupPresence();
        await this.setupTriggers();
        this.log.info(
            this.agent
                ? `Assistant ready (provider=${this.llm?.provider}, model=${this.agent.model || 'auto'}).`
                : this.piAgent
                  ? `Assistant ready (cloud tier: ${this.piAgent.instance}).`
                  : 'Assistant ready without an LLM provider — answering locally only.',
        );
        if (cfg.voiceEnabled) {
            // The first spoken request then has its speech recognition hints at hand instead of building them
            for (const language of this.nameLanguages()) {
                void this.getNluDevices(language);
            }
            // how the assistant speaks of itself («я сделала»): asks Azure/Polly for their voice list
            void this.detectVoiceGenders();
        }

        this.models = new ModelManager(this.instanceDataDir(), this.log);
        if (cfg.useLocalLlm) {
            void this.ensureLocalLlm(); // background: model load/download must not block onReady
        }

        if (cfg.voiceEnabled) {
            // Announcements: `tts.text` (broadcast) + per-satellite `.tts` states (subscribed on first sight).
            // Subscribe regardless of the UDP server so writes are always handled (and logged if unroutable).
            this.subscribeStates('tts.text');
            if (cfg.udpServerEnabled) {
                await this.startVoiceServer(llmKey);
            }
        }

        if (cfg.wyomingEnabled) {
            await this.startWyoming(llmKey);
        }

        if (cfg.esphomeEnabled) {
            await this.startEsphome(llmKey);
        }
    }

    /** Start the Wyoming TCP endpoint, bridging to the same STT/answer/TTS pipeline as the UDP server. */
    private async startWyoming(llmKey: LlmKey | null): Promise<void> {
        const cfg = this.config;
        const creds = await resolveVoiceCredentials(this, cfg, llmKey);
        const ctx = this.voiceContext(cfg, creds);
        const language = cfg.voiceLanguage || this.language || '';
        let stt: SttEngine;
        let tts: TtsEngine;
        try {
            stt = createSttEngine(cfg.sttProvider || 'openai', ctx);
            tts = createTtsEngine(cfg.ttsProvider || 'openai', ctx);
        } catch (e) {
            this.log.warn(`Wyoming not started — ${(e as Error).message}. Check the Voice tab settings.`);
            return;
        }
        try {
            this.wyoming = new WyomingServer({
                port: cfg.wyomingPort || 10700,
                bindAddress: cfg.bind || '0.0.0.0',
                language,
                stt,
                tts,
                answer: (question, sttMs, audioMs) =>
                    this.answer(question, 'wyoming', { transport: 'wyoming', sttMs, audioMs }),
                onSpoken: info => this.reportSpoken('wyoming', info),
                getHints: () => this.buildSttHints(),
                log: this.log,
            });
            await this.wyoming.start();
            this.declarePort('tcpPort', cfg.wyomingPort || 10700, cfg.bind);
            if (!this.voice) {
                this.warmupEngines(stt, tts, language); // only if the UDP server didn't already warm up
            }
        } catch (e) {
            this.log.error(`Could not start Wyoming server: ${(e as Error).message}`);
            this.wyoming = null;
        }
    }

    /**
     * Connect to the configured ESPHome voice satellites (ThirdReality V&M Assistant, HA Voice PE,
     * linux-voice-assistant). The adapter is the client here — the devices listen on TCP 6053 — and the
     * spoken reply is handed over as a URL, so the little media server comes up together with them.
     */
    private async startEsphome(llmKey: LlmKey | null): Promise<void> {
        const cfg = this.config;
        const rows = (cfg.esphomeDevices || []).filter(d => d?.ip?.trim());
        // Rows deleted from the table leave their satellite objects behind otherwise — forever offline in the list.
        // A row switched off is still a row: its satellite keeps its objects for when it is switched on again.
        await this.removeStaleEsphomeSatellites(rows).catch(e =>
            this.log.warn(`Could not clean up removed ESPHome satellites: ${(e as Error).message}`),
        );
        if (!rows.length) {
            this.log.warn('ESPHome satellites are enabled, but no device is configured.');
            return;
        }
        const devices = rows.filter(d => esphomeDeviceEnabled(d));
        const off = rows.filter(d => !esphomeDeviceEnabled(d));
        if (off.length) {
            this.log.info(
                `ESPHome satellites switched off in the table: ${off.map(d => esphomeAddress(d)).join(', ')}`,
            );
        }
        await this.showSwitchedOffEsphomeSatellites(rows).catch(e =>
            this.log.debug(`Could not mark the switched-off ESPHome satellites: ${(e as Error).message}`),
        );
        if (!devices.length) {
            this.log.info('ESPHome satellites: every device of the table is switched off.');
            return;
        }

        const creds = await resolveVoiceCredentials(this, cfg, llmKey);
        const ctx = this.voiceContext(cfg, creds);
        const language = cfg.voiceLanguage || this.language || '';
        let stt: SttEngine;
        let tts: TtsEngine;
        try {
            stt = createSttEngine(cfg.sttProvider || 'openai', ctx);
            tts = createTtsEngine(cfg.ttsProvider || 'openai', ctx);
        } catch (e) {
            this.log.warn(`ESPHome satellites not started — ${(e as Error).message}. Check the Voice tab settings.`);
            return;
        }

        try {
            const media = new MediaServer({
                port: cfg.esphomeMediaPort || 8099,
                bindAddress: cfg.bind || '0.0.0.0',
                log: this.log,
            });
            await media.start();
            this.media = media;
            this.declarePort('tcpPort', media.port, cfg.bind);
        } catch (e) {
            this.log.error(`ESPHome satellites not started — media server failed: ${(e as Error).message}`);
            this.media = null;
            return;
        }
        await this.loadCustomWakeWords();
        for (const word of this.customWakeWords.values()) {
            this.serveWakeWord(word);
        }

        const wakeProfiles = this.wakeWordProfiles();
        const wakeLanguages = parseWakeWordLanguages(wakeProfiles);
        const freeTalkWords = [...wakeProfiles.values()].some(profile => profile.purpose === 'chat');
        if (wakeProfiles.size) {
            this.log.info(`ESPHome satellites: wake words — ${describeWakeWordLanguages(wakeProfiles)}`);
        }
        this.esphome = new EsphomeSatellites({
            devices,
            language,
            stt,
            tts,
            answer: (question, origin) =>
                this.answerVoice(question, origin.device, {
                    transport: 'esphome',
                    room: origin.room,
                    wakeWord: origin.wakeWord,
                    language: origin.language,
                    purpose: origin.purpose,
                    sttMs: origin.sttMs,
                    audioMs: origin.audioMs,
                    vad: origin.vad,
                    button: origin.button,
                }),
            onSpoken: (device, info) => this.reportSpoken(device, info),
            getHints: language => this.buildSttHints(language),
            wakeWordLanguage: wakeLanguages.size
                ? (phrase, config) => wakeWordLanguage(wakeLanguages, phrase, config?.available)
                : undefined,
            wakeWordPurpose: freeTalkWords
                ? (phrase, config) => wakeWordPurpose(wakeProfiles, phrase, config?.available)
                : undefined,
            media: this.media,
            mediaHost: (cfg.esphomeMediaHost || '').trim(),
            silenceMs: cfg.esphomeSilenceMs || 0,
            log: this.log,
            onStatus: (device, room, state, address) => {
                this.esphomeOnline.set(address, state !== 'offline');
                this.updateSatelliteState(device, room, state)
                    .then(() => this.markEsphomeSatellite(device, room, address))
                    .catch(e => this.log.debug(`satellite state update failed: ${(e as Error).message}`));
            },
            encodeAudio: (pcm, sampleRate, target) => this.runFfmpegEncode(pcm, sampleRate, target),
            onWakeWords: (device, room, config) => {
                this.updateSatelliteWakeWords(device, room, config).catch(e =>
                    this.log.debug(`satellite wake word update failed: ${(e as Error).message}`),
                );
            },
            onEntities: (device, room, entities) => {
                this.createSatelliteControls(device, room, entities).catch(e =>
                    this.log.debug(`satellite control objects failed: ${(e as Error).message}`),
                );
            },
            onEntityState: (device, room, entity) => {
                this.updateSatelliteControl(device, room, entity).catch(e =>
                    this.log.debug(`satellite control update failed: ${(e as Error).message}`),
                );
            },
            expectsFollowUp: (answer, device) => this.followUpFor(device, answer),
            onDialog: (device, room, on) => {
                const id = this.knownSatelliteId(device, room);
                if (id) {
                    this.setStateAsync(`satellites.${id}.dialog`, { val: on, ack: true }).catch(() => {});
                }
            },
            onDiscarded: cfg.esphomeSaveCaptures ? capture => this.keepCapture(capture) : undefined,
            externalWakeWords: () =>
                [...this.customWakeWords.values()].map(w => ({
                    id: w.id,
                    phrase: w.phrase,
                    languages: w.languages,
                    size: w.size,
                    sha256: w.sha256,
                    path: `${WAKE_WORD_URL_PREFIX}${w.id}.json`,
                })),
        });
        await this.esphome.start();
        this.log.info(
            `ESPHome satellites: ${devices.length} device(s)${off.length ? ` (${off.length} switched off)` : ''}, STT=${cfg.sttProvider || 'openai'}, TTS=${cfg.ttsProvider || 'openai'}.`,
        );
        if (cfg.esphomeFollowAddress !== false) {
            this.scheduleEsphomeFollow(ESPHOME_FOLLOW_FIRST_MS);
        }
        if (!this.voice && !this.wyoming) {
            this.warmupEngines(stt, tts, language); // nobody warmed the engines up yet
        }
    }

    /** Build the engine context (creds + local-model settings + data dir) for the STT/TTS factory. */
    private voiceContext(cfg: AdapterConfig, creds: VoiceCredentials): EngineContext {
        return {
            creds,
            voices: {
                openai: cfg.ttsVoice || 'alloy',
                azure: (cfg.azureVoice || '').trim(),
                aws: (cfg.awsVoice || '').trim(),
                piper: (cfg.piperVoice || '').trim(),
                openrouter: (cfg.openrouterVoice || '').trim(),
                voice: (cfg.voiceAdapterVoice || '').trim(),
            },
            sttFallback: cfg.sttFallback || '',
            ttsFallback: cfg.ttsFallback || '',
            dataDir: this.instanceDataDir(),
            log: this.log,
            voskModel: (cfg.voskModel || '').trim(),
            sttModel: (cfg.sttModel || '').trim(),
            sttBaseUrl: (cfg.sttBaseUrl || '').trim(),
            sttServerKey: cfg.sttServerKey || '',
            ttsModel: (cfg.ttsModel || '').trim(),
            openrouterSttModel: (cfg.openrouterSttModel || '').trim(),
            openrouterTtsModel: (cfg.openrouterTtsModel || '').trim(),
            decodeAudio: audio => this.decodeAudioBufferToPcm(audio),
            ttsMaxChars: parseTtsMaxChars(cfg.ttsMaxChars),
            language: String(cfg.voiceLanguage || this.language || ''),
            voicesByLanguage: parseVoiceTable(cfg.ttsVoices),
            sttByLanguage: parseSttTable(cfg.ttsVoices),
            reportedLanguage: text => this.reportedLanguage(text),
            parakeetInstance: (cfg.parakeetInstance || '').trim().replace(/^system\.adapter\./, ''),
            sendMessage: (instance, command, message) =>
                this.askInstance(instance, command, message, PARAKEET_TIMEOUT_MS),
        };
    }

    /**
     * Start the UDP voice server. STT and TTS providers are selected independently (OpenAI / Azure /
     * AWS cloud, or Vosk / Piper locally); credentials come from the encrypted config fields or the
     * central credential store (voiceCredentialType).
     */
    private async startVoiceServer(llmKey: LlmKey | null): Promise<void> {
        const cfg = this.config;
        const creds = await resolveVoiceCredentials(this, cfg, llmKey);
        const ctx = this.voiceContext(cfg, creds);
        // Raw language (e.g. 'de' or 'zh-cn') — each engine normalises it (ISO for cloud, model per lang for local).
        const language = cfg.voiceLanguage || this.language || '';

        let stt: SttEngine;
        let tts: TtsEngine;
        try {
            stt = createSttEngine(cfg.sttProvider || 'openai', ctx);
            tts = createTtsEngine(cfg.ttsProvider || 'openai', ctx);
        } catch (e) {
            this.log.warn(`Voice server not started — ${(e as Error).message}. Check the Voice tab settings.`);
            return;
        }

        try {
            this.voice = new VoiceServer({
                port: cfg.port || 7775,
                bindAddress: cfg.bind || '0.0.0.0',
                language,
                stt,
                tts,
                answer: (question, ctx) =>
                    this.answerVoice(question, ctx.device, {
                        transport: 'udp',
                        room: ctx.room,
                        sttMs: ctx.sttMs,
                        audioMs: ctx.audioMs,
                    }),
                onSpoken: (device, info) => this.reportSpoken(device, info),
                expectsFollowUp: (answer, device) => this.followUpFor(device, answer),
                onVolume: (device, room, level) => {
                    this.updateSatelliteVolume(device, room, level).catch(e =>
                        this.log.debug(`satellite volume update failed: ${(e as Error).message}`),
                    );
                },
                getHints: () => this.buildSttHints(),
                log: this.log,
                onStatus: (device, room, state) => {
                    this.updateSatelliteState(device, room, state).catch(e =>
                        this.log.debug(`satellite state update failed: ${(e as Error).message}`),
                    );
                },
            });
            await this.voice.start();
            this.declarePort('udpPort', cfg.port || 7775, cfg.bind, 4); // dgram 'udp4' socket
            this.log.info(`Voice server: STT=${cfg.sttProvider || 'openai'}, TTS=${cfg.ttsProvider || 'openai'}.`);
            // Warm up local engines now (install/download) instead of on the first spoken command.
            this.warmupEngines(stt, tts, language);
        } catch (e) {
            this.log.error(`Could not start voice server: ${(e as Error).message}`);
            this.voice = null;
        }
    }

    /** Kick off engine install + model/voice download at startup (background) so the first command isn't slow. */
    private warmupEngines(stt: SttEngine, tts: TtsEngine, language: string): void {
        const lang = language || this.language || 'en';
        if (stt.prepare) {
            this.log.info('Preparing speech-to-text engine (download in background) …');
            stt.prepare(lang).catch(e => this.log.warn(`STT warm-up failed: ${(e as Error).message}`));
        }
        if (tts.prepare) {
            this.log.info('Preparing text-to-speech engine (download in background) …');
            tts.prepare(lang)
                .then(() => this.warmTtsCache(tts, lang))
                .catch(e => this.log.warn(`TTS warm-up failed: ${(e as Error).message}`));
        } else {
            void this.warmTtsCache(tts, lang);
        }
    }

    /**
     * Pre-synthesise the handful of replies the assistant says verbatim, so the first one of the day is
     * not a cloud round-trip. Everything else lands in the cache on first use anyway — this only covers
     * the fixed strings, which are the ones that repeat forever.
     */
    private async warmTtsCache(tts: TtsEngine, lang: string): Promise<void> {
        const phrases = FIXED_REPLIES[lang === 'ru' ? 'ru' : lang === 'de' ? 'de' : 'en'];
        await tts.warm?.(phrases, lang).catch(e => this.log.debug(`TTS cache warm-up: ${(e as Error).message}`));
    }

    /**
     * Answer a voice request and mirror it into the text states: the recognised text into
     * `text.request` and the reply into `text.response` (both ack:true, so writing the request does
     * not re-trigger onStateChange). The state writes must not block the spoken reply, so they are
     * fire-and-forget.
     */
    private async answerVoice(question: string, source: string, origin: JournalOrigin = {}): Promise<string> {
        this.setStateAsync('text.request', { val: question, ack: true }).catch(() => {});
        this.setQuerySource(source);
        this.log.info(`Voice Q (${source}): ${question}`);
        const answer = await this.answer(question, source, { satellite: source, ...origin });
        this.log.info(`Voice A (${source}): ${answer}`);
        this.setStateAsync('text.response', { val: answer, ack: true }).catch(() => {});
        return answer;
    }

    /**
     * True when the assistant's reply asks the user something, so a satellite should re-open its mic to
     * capture the answer without a wake word (→ the `listen` flag of the voice response). See {@link endsWithQuestion}.
     */
    private expectsFollowUp(answer: string): boolean {
        return endsWithQuestion(answer);
    }

    /** A transport synthesised the reply to `source`'s latest request — the journal shows it with that request. */
    /**
     * The speech synthesis of a reply into its journal entry: provider, voice, model and language as the engine
     * reports them (the table "voice per language" and the reserve make them differ from the settings).
     */
    private reportSpoken(source: string, info: SpokenInfo): void {
        const cfg = this.config;
        const main = cfg.ttsProvider || 'openai';
        const by = info.by;
        const provider = by?.provider || main;
        this.journal?.spoken(source, {
            ms: info.ms,
            audioMs: info.audioMs,
            provider,
            // the reserve spoke: the main provider failed
            fallback: provider !== main ? `${main} failed` : undefined,
            voice: by ? by.voice || 'default' : undefined,
            model: by?.model || undefined,
            language: by?.language || undefined,
        });
    }

    /** Per caller of `ask`: when an empty question was last reported, and how many came since. */
    private readonly emptyAsks = new Map<string, { reportedAt: number; count: number }>();

    /**
     * An empty `ask` is rejected, and reported once a minute per caller. Field report (2026-11-03): a caller asked
     * with empty text every time an answer arrived — about once a second, each one a pi-agent request about "only
     * the time" (the time context was the whole question) and paid tokens. A script that asks on every change of
     * `text.response` loops exactly like that.
     */
    private reportEmptyAsk(from: string): void {
        const now = Date.now();
        const entry = this.emptyAsks.get(from) ?? { reportedAt: 0, count: 0 };
        entry.count++;
        if (now - entry.reportedAt >= EMPTY_ASK_REPORT_MS) {
            this.log.warn(
                `Ignoring an empty question from ${from} (sendTo "ask")${
                    entry.count > 1 ? ` — ${entry.count} since the last report` : ''
                }. A script that asks whenever text.response changes keeps doing this in a loop.`,
            );
            entry.reportedAt = now;
            entry.count = 0;
        }
        this.emptyAsks.set(from, entry);
    }

    /** Record the origin of the current text.request/response ('' = state write, 'chat' = message, else satellite). */
    private setQuerySource(source: string): void {
        this.setStateAsync('text.querySource', { val: source, ack: true }).catch(() => {});
    }

    /** Lazily built + cached STT/TTS engines, shared by the `voice` sendTo handler (ioBroker-native satellites). */
    private speechEngines: { stt: SttEngine; tts: TtsEngine; language: string } | null = null;

    private async getSpeechEngines(): Promise<{ stt: SttEngine; tts: TtsEngine; language: string } | null> {
        if (this.speechEngines) {
            return this.speechEngines;
        }
        const cfg = this.config;
        const creds = await resolveVoiceCredentials(this, cfg, await this.speechLlmKey());
        const ctx = this.voiceContext(cfg, creds);
        const language = cfg.voiceLanguage || this.language || '';
        try {
            this.speechEngines = {
                stt: createSttEngine(cfg.sttProvider || 'openai', ctx),
                tts: createTtsEngine(cfg.ttsProvider || 'openai', ctx),
                language,
            };
            return this.speechEngines;
        } catch (e) {
            this.log.warn(`Speech engines unavailable — ${(e as Error).message}. Check the Voice tab settings.`);
            return null;
        }
    }

    /**
     * Handle a voice query from an ioBroker-native satellite over the message bus (no UDP): decode the
     * recorded utterance, run STT → answer → TTS centrally, and return the reply as audio + text. Audio is
     * base64 raw 16-bit mono PCM (`format: 'pcm'`, default) or a WAV blob (`format: 'wav'`).
     */
    private async handleVoiceQuery(msg: {
        audio?: string;
        format?: 'pcm' | 'wav';
        sampleRate?: number;
        source?: string;
        room?: string;
        language?: string;
        /** Wake word the satellite detected (journal only). */
        wakeWord?: string;
    }): Promise<{
        text?: string;
        answer?: string;
        audio?: string;
        sampleRate?: number;
        listen?: boolean;
        error?: string;
    }> {
        const source = msg.source || 'satellite';
        const room = msg.room || '';
        // Make the native satellite visible under assistant.0.satellites (+ lastSeen/room), like UDP ones.
        this.updateSatelliteState(source, room, 'processing').catch(() => {});
        try {
            if (!this.config.voiceEnabled) {
                return { error: 'voice is disabled — enable it on the Voice tab' };
            }
            if (!msg?.audio) {
                return { error: 'no audio provided' };
            }
            const engines = await this.getSpeechEngines();
            if (!engines) {
                return { error: 'speech engines not configured' };
            }
            let pcm = Buffer.from(msg.audio, 'base64');
            let rate = msg.sampleRate || 16000;
            if (msg.format === 'wav' && pcm.length > 44) {
                rate = pcm.readUInt32LE(24); // sample rate from the WAV header
                pcm = pcm.subarray(44);
            }
            const language = msg.language || engines.language;
            const sttStart = Date.now();
            const text = (await engines.stt.transcribe(pcm, rate, language, await this.buildSttHints())).trim();
            if (!text) {
                const ms = Math.round((pcm.length / 2 / rate) * 1000);
                this.log.info(
                    `Voice Q (${source}): (empty) — speech recognition returned no text for ${ms} ms of audio`,
                );
                return { text: '', answer: '' };
            }
            const answer = await this.answerVoice(text, source, {
                transport: 'native',
                room,
                wakeWord: typeof msg.wakeWord === 'string' ? msg.wakeWord : undefined,
                sttMs: Date.now() - sttStart,
                audioMs: Math.round((pcm.length / 2 / rate) * 1000),
            });
            if (!answer) {
                return { text, answer: '' };
            }
            const ttsStart = Date.now();
            const reply = await engines.tts.synthesize(answer, language);
            this.reportSpoken(source, {
                ms: Date.now() - ttsStart,
                audioMs: (reply.pcm.length / 2 / reply.sampleRate) * 1000,
                by: reply.spokenBy,
            });
            const listen = this.followUpFor(source, answer);
            return { text, answer, audio: reply.pcm.toString('base64'), sampleRate: reply.sampleRate, listen };
        } catch (e) {
            this.log.warn(`Voice query failed: ${(e as Error).message}`);
            return { error: (e as Error).message };
        } finally {
            this.updateSatelliteState(source, room, 'idle').catch(() => {});
        }
    }

    /**
     * List TTS voices for the settings voice dropdown. Uses the (unsaved) form values passed in the
     * message so it works before saving, falling back to the stored config; resolves credentials via
     * the same manual/manager path as the running server.
     */
    private async getVoices(msg: {
        ttsProvider?: SpeechProvider;
        language?: string;
        voiceCredentialType?: 'manual' | 'manager';
        voiceApiKey?: string;
        voiceCredentialId?: string;
        azureSpeechKey?: string;
        azureSpeechRegion?: string;
        azureCredentialId?: string;
        awsAccessKeyId?: string;
        awsSecretAccessKey?: string;
        awsRegion?: string;
        awsCredentialId?: string;
        openrouterSpeechKey?: string;
        openrouterCredentialId?: string;
        openrouterTtsModel?: string;
        parakeetInstance?: string;
    }): Promise<string[]> {
        try {
            // Merge the form's config-shaped fields over the saved config (ttsProvider/language handled apart).
            // 'undefined' is a field the form does not have (a pattern `${globalData.x}` in a table writes it).
            const overrides = Object.fromEntries(
                Object.entries(msg).filter(
                    ([k, v]) => v !== undefined && v !== 'undefined' && k !== 'ttsProvider' && k !== 'language',
                ),
            ) as Partial<AdapterConfig>;
            const cfg = { ...this.config, ...overrides };
            const provider =
                (msg.ttsProvider && msg.ttsProvider !== ('undefined' as SpeechProvider) ? msg.ttsProvider : '') ||
                cfg.ttsProvider ||
                'openai';
            const language = (msg.language !== 'undefined' && msg.language) || cfg.voiceLanguage || this.language || '';
            const creds = await resolveVoiceCredentials(this, cfg, await this.speechLlmKey());
            return await listVoices(provider, this.voiceContext(cfg, creds), language);
        } catch (e) {
            this.log.warn(`getVoices failed: ${(e as Error).message}`);
            return [];
        }
    }

    /** This host's bindable IPv4 addresses (for the voice-server bind-address dropdown). */
    private getBindAddresses(): { label: string; value: string }[] {
        const out = [
            { label: '0.0.0.0 (all interfaces)', value: '0.0.0.0' },
            { label: '127.0.0.1 (this host only)', value: '127.0.0.1' },
        ];
        for (const list of Object.values(os.networkInterfaces())) {
            for (const iface of list || []) {
                if (iface.family === 'IPv4' && !iface.internal) {
                    out.push({ label: `${iface.address} (${iface.address})`, value: iface.address });
                }
            }
        }
        return out;
    }

    /** State id for a satellite: room name (enum prefix stripped) if known, else the device name. */
    private satelliteStateId(device: string, room: string): string {
        const roomName = (room || '').replace(/^(enum\.rooms\.|system\.rooms\.)/, '');
        return (roomName || device).replace(/[^\w-]/g, '_') || 'unknown';
    }

    /** The id under `satellites.*` of the satellite a request came from, or '' when it has no states there (Wyoming). */
    private knownSatelliteId(device: string, room: string): string {
        const id = this.satelliteStateId(device, room);
        return this.satStatesEnsured.has(id) ? id : '';
    }

    /** Reflect a satellite's status into `satellites.<room>.*` states (created on first sight). */
    private async updateSatelliteState(device: string, room: string, state: SatelliteState | 'offline'): Promise<void> {
        const id = await this.ensureSatelliteObjects(device, room);
        const base = `satellites.${id}`;
        await this.setStateAsync(`${base}.status`, { val: state, ack: true });
        await this.setSatelliteAlive(id, state !== 'offline');
        await this.setStateAsync(`${base}.lastSeen`, { val: Date.now(), ack: true });
        if (room) {
            await this.setStateAsync(`${base}.room`, { val: room, ack: true });
        }
    }

    /**
     * Write `satellites.<id>.alive` and its inverse `unreach`: type-detector (vis, iot) reads the online status only
     * from the role `indicator.maintenance.unreach`; `alive` (`indicator.reachable`, deprecated) stays for scripts.
     * The `unreach` object is created here, because satellites from older versions do not have it yet.
     */
    private async setSatelliteAlive(id: string, alive: boolean): Promise<void> {
        if (!this.satUnreachEnsured.has(id)) {
            await this.setObjectNotExistsAsync(`satellites.${id}.unreach`, {
                type: 'state',
                common: {
                    name: 'Unreachable',
                    type: 'boolean',
                    role: 'indicator.maintenance.unreach',
                    read: true,
                    write: false,
                    def: true,
                },
                native: {},
            });
            this.satUnreachEnsured.add(id);
        }
        await this.setStateAsync(`satellites.${id}.alive`, { val: alive, ack: true });
        await this.setStateAsync(`satellites.${id}.unreach`, { val: !alive, ack: true });
    }

    /**
     * Mirror the playback volume a UDP satellite reported into `satellites.<id>.volume`. The state only
     * appears for satellites that speak the `volume` message — an older one would never answer a write.
     */
    private async updateSatelliteVolume(device: string, room: string, level: number): Promise<void> {
        const id = await this.ensureSatelliteObjects(device, room);
        const stateId = `satellites.${id}.volume`;
        if (!this.satVolumeEnsured.has(id)) {
            await this.setObjectNotExistsAsync(stateId, {
                type: 'state',
                common: {
                    name: 'Playback volume',
                    type: 'number',
                    role: 'level.volume',
                    unit: '%',
                    min: 0,
                    max: 100,
                    read: true,
                    write: true,
                },
                native: {},
            });
            this.subscribeStates(stateId);
            this.satVolumeEnsured.add(id);
        }
        await this.setStateAsync(stateId, { val: level, ack: true });
    }

    /**
     * Create the object tree for one satellite and return its (sanitised) state id, without touching
     * any value. Callers that only need somewhere to hang a child object use this rather than
     * {@link updateSatelliteState} — going through that would write `status`, and a wake-word or
     * settings update arriving mid-announcement would knock the satellite back to `idle`.
     */
    private async ensureSatelliteObjects(device: string, room: string): Promise<string> {
        const id = this.satelliteStateId(device, room);
        const roomName = (room || '').replace(/^(enum\.rooms\.|system\.rooms\.)/, '');
        const base = `satellites.${id}`;
        if (!this.satStatesEnsured.has(id)) {
            await this.setObjectNotExistsAsync('satellites', {
                type: 'channel',
                common: { name: 'Voice satellites' },
                native: {},
            });
            await this.setObjectNotExistsAsync(base, {
                type: 'device',
                common: { name: roomName || device },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${base}.status`, {
                type: 'state',
                common: { name: 'Status', type: 'string', role: 'text', read: true, write: false, def: 'idle' },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${base}.room`, {
                type: 'state',
                common: { name: 'Room', type: 'string', role: 'text', read: true, write: false, def: '' },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${base}.alive`, {
                type: 'state',
                common: {
                    name: 'Alive',
                    type: 'boolean',
                    role: 'indicator.reachable',
                    read: true,
                    write: false,
                    def: false,
                },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${base}.lastSeen`, {
                type: 'state',
                common: { name: 'Last seen', type: 'number', role: 'value.time', read: true, write: false },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${base}.host`, {
                type: 'state',
                common: {
                    name: 'Host the satellite runs on',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    def: '',
                },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${base}.tts`, {
                type: 'state',
                common: {
                    name: 'Speak on this satellite (plain text, or a URL/path to an mp3/wav)',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: true,
                    def: '',
                },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${base}.dnd`, {
                type: 'state',
                common: {
                    name: 'Do-Not-Disturb: suppress announcements on this satellite (alerts still play)',
                    type: 'boolean',
                    role: 'switch.mode.silent',
                    read: true,
                    write: true,
                    def: false,
                },
                native: {},
            });
            this.subscribeStates(`${base}.tts`);
            this.subscribeStates(`${base}.dnd`);
            // A satellite that was silenced before the restart stays silenced.
            const dnd = await this.getStateAsync(`${base}.dnd`);
            this.dndById.set(id, dnd?.val === true);
            this.satStatesEnsured.add(id);
        }
        // Map the (sanitised) state id back to the real device name for the per-satellite tts state.
        this.satDeviceById.set(id, device);
        return id;
    }

    /**
     * Note which table row an ESPHome satellite belongs to (`native.esphome` on `satellites.<id>`) and show its
     * address in the host column. That is what lets {@link removeStaleEsphomeSatellites} remove it once the row is
     * deleted — the id alone is the room or the device name and says nothing about the configuration.
     */
    private async markEsphomeSatellite(device: string, room: string, address: string): Promise<void> {
        const id = await this.ensureSatelliteObjects(device, room);
        // The MAC too (`native.mac`): it finds the device again when the router gives it another address.
        const mac = this.esphome?.macOf(address) || '';
        const mark = `${address} ${mac}`;
        if (this.satEsphomeMarked.get(id) === mark) {
            return;
        }
        this.satEsphomeMarked.set(id, mark);
        await this.setObjectNotExistsAsync(`satellites.${id}.dialog`, {
            type: 'state',
            common: {
                name: 'Dialog mode: listens again after every answer, without the wake word',
                type: 'boolean',
                role: 'switch.mode',
                read: true,
                write: true,
                def: false,
            },
            native: {},
        });
        this.subscribeStates(`satellites.${id}.dialog`);
        await this.setStateAsync(`satellites.${id}.dialog`, { val: !!this.esphome?.dialog(device), ack: true });
        const obj = await this.getObjectAsync(`satellites.${id}`);
        const native = (obj?.native || {}) as { esphome?: string; mac?: string };
        if (native.esphome !== address || (mac && native.mac !== mac)) {
            await this.extendObjectAsync(`satellites.${id}`, {
                native: mac ? { esphome: address, mac } : { esphome: address },
            });
        }
        await this.setStateAsync(`satellites.${id}.host`, { val: address, ack: true });
    }

    /**
     * Remove the objects of ESPHome satellites whose row was deleted from the table (or whose room changed, which
     * changes the id). Runs before the devices connect, so nothing is re-created meanwhile.
     *
     * A satellite marked by {@link markEsphomeSatellite} is matched by its address. One from an older version
     * carries no mark; it is recognised by `wakeWords` (only ESPHome satellites have it) and removed only when
     * every row has a room — otherwise a row without one could be it, under its device name.
     */
    private async removeStaleEsphomeSatellites(devices: EsphomeDevice[]): Promise<void> {
        const expected = new Map<string, string | null>(
            devices.map(d => [esphomeAddress(d), d.room?.trim() ? this.satelliteStateId('', d.room) : null]),
        );
        const allHaveRooms = [...expected.values()].every(id => id !== null);
        const roomIds = new Set([...expected.values()].filter((id): id is string => !!id));
        const prefix = `${this.namespace}.satellites.`;
        const view = await this.getObjectViewAsync('system', 'device', {
            startkey: prefix,
            endkey: `${prefix}香`,
        });
        for (const row of view.rows) {
            const id = row.id.slice(prefix.length);
            if (!id || id.includes('.')) {
                continue;
            }
            const address = (row.value?.native as { esphome?: string } | undefined)?.esphome;
            let reason = '';
            if (address) {
                if (!expected.has(address)) {
                    reason = `${address} is no longer in the ESPHome satellites table`;
                } else {
                    const want = expected.get(address);
                    if (want && want !== id) {
                        reason = `${address} is now in room ${want}`;
                    }
                }
            } else if (allHaveRooms && !roomIds.has(id) && (await this.getObjectAsync(`satellites.${id}.wakeWords`))) {
                reason = 'no row of the ESPHome satellites table has this room any more';
            }
            if (reason) {
                this.log.info(`Satellite ${id} removed: ${reason}`);
                await this.forgetSatellite(id);
            }
        }
    }

    /**
     * Status `disabled` for the satellites of rows switched off in the table (found by the address on their object,
     * see {@link markEsphomeSatellite}), so the Satellites tab does not show them as broken. A row switched on again
     * gets `offline` until its device answers — a device that never connects does not report a status itself.
     */
    private async showSwitchedOffEsphomeSatellites(rows: EsphomeDevice[]): Promise<void> {
        const on = new Map(rows.map(row => [esphomeAddress(row), esphomeDeviceEnabled(row)]));
        const prefix = `${this.namespace}.satellites.`;
        const view = await this.getObjectViewAsync('system', 'device', { startkey: prefix, endkey: `${prefix}香` });
        for (const row of view.rows) {
            const id = row.id.slice(prefix.length);
            const address = (row.value?.native as { esphome?: string } | undefined)?.esphome;
            if (!id || id.includes('.') || !address || !on.has(address)) {
                continue;
            }
            const status = await this.getStateAsync(`satellites.${id}.status`);
            if (on.get(address) === false) {
                if (status?.val !== 'disabled') {
                    await this.setStateAsync(`satellites.${id}.status`, { val: 'disabled', ack: true });
                }
                await this.setSatelliteAlive(id, false);
            } else if (status?.val === 'disabled') {
                await this.setStateAsync(`satellites.${id}.status`, { val: 'offline', ack: true });
            }
        }
    }

    /** ESPHome satellites that connected once: the table address and MAC on their objects (see markEsphomeSatellite). */
    private async knownEsphomeSatellites(): Promise<KnownSatellite[]> {
        const prefix = `${this.namespace}.satellites.`;
        const view = await this.getObjectViewAsync('system', 'device', { startkey: prefix, endkey: `${prefix}香` });
        const known: KnownSatellite[] = [];
        for (const row of view.rows) {
            const native = (row.value?.native || {}) as { esphome?: unknown; mac?: unknown };
            if (typeof native.esphome === 'string' && native.esphome && typeof native.mac === 'string' && native.mac) {
                known.push({ address: native.esphome, mac: native.mac });
            }
        }
        return known;
    }

    /** The network interface for mDNS: the configured bind address if it is one, else all. */
    private mdnsInterface(): string {
        const bind = (this.config.bind || '').trim();
        return bind && bind !== '0.0.0.0' && /^\d+\.\d+\.\d+\.\d+$/.test(bind) ? bind : '';
    }

    /**
     * Satellites tab, "Search": the ESPHome devices in the network, each one not in the table asked what it is.
     * `rows` = the table of the form (also unsaved), so a row just added counts.
     */
    private async discoverEsphome(rows: EsphomeDevice[]): Promise<DiscoveredDevice[]> {
        const known = await this.knownEsphomeSatellites().catch(() => []);
        const devices = await discoverSatellites({
            rows: rows.filter(row => row && typeof row.ip === 'string' && row.ip.trim()),
            known,
            browse: () => browseEsphome({ interface: this.mdnsInterface() }),
        });
        const voice = devices.filter(d => d.voice).length;
        this.log.info(
            `ESPHome search: ${devices.length} device(s) found${voice ? `, ${voice} new voice satellite(s)` : ''}`,
        );
        return devices;
    }

    private scheduleEsphomeFollow(ms: number): void {
        if (this.esphomeFollowTimer) {
            clearTimeout(this.esphomeFollowTimer);
        }
        this.esphomeFollowTimer = setTimeout(() => {
            this.esphomeFollowTimer = null;
            this.followEsphomeAddresses()
                .catch(e => this.log.debug(`ESPHome address check failed: ${(e as Error).message}`))
                .finally(() => {
                    if (this.esphome) {
                        this.scheduleEsphomeFollow(ESPHOME_FOLLOW_EVERY_MS);
                    }
                });
        }, ms);
        this.esphomeFollowTimer.unref?.();
    }

    /**
     * A satellite of the table that stays offline is looked up by its MAC; answers it under another address (DHCP),
     * its row gets that address and the instance restarts. Only rows with an IP address (a host name follows by
     * itself) of satellites that connected once — the MAC comes from them. The satellite object keeps its id: its
     * `native.esphome` moves along first, so {@link removeStaleEsphomeSatellites} does not take it for a deleted row.
     */
    private async followEsphomeAddresses(): Promise<void> {
        if (this.esphomeFollowBusy || !this.esphome) {
            return;
        }
        this.esphomeFollowBusy = true;
        try {
            const rows = (this.config.esphomeDevices || []) as EsphomeDevice[];
            const offline = (address: string): boolean => this.esphomeOnline.get(address) !== true;
            // A row switched off is not connected on purpose: nothing to look for.
            const active = rows.filter(row => row?.ip?.trim() && esphomeDeviceEnabled(row));
            if (!active.some(row => offline(esphomeAddress(row)))) {
                return;
            }
            const known = await this.knownEsphomeSatellites();
            // Search the network only if an offline row has a MAC to look for.
            const searchable = active.some(row => {
                const address = esphomeAddress(row);
                return address && offline(address) && known.some(k => k.address === address);
            });
            if (!searchable) {
                return;
            }
            const found = await browseEsphome({ interface: this.mdnsInterface() });
            const moved = movedDevices(rows, known, found, offline);
            if (!moved.length) {
                return;
            }
            const next = rows.map(row => ({ ...row }));
            for (const move of moved) {
                const to = esphomeAddress({ ip: move.ip, port: move.port });
                this.log.info(
                    `ESPHome satellite ${move.from} answers under ${to} now (same MAC) — the address in the table is updated`,
                );
                next[move.index].ip = move.ip;
                if ((Number(next[move.index].port) || ESPHOME_PORT) !== move.port) {
                    next[move.index].port = move.port;
                }
                await this.moveSatelliteMark(move.from, to);
            }
            // Writing the settings restarts the instance, which connects to the new addresses.
            await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
                native: { esphomeDevices: this.storedEsphomeRows(next as AdapterConfig['esphomeDevices']) },
            });
        } finally {
            this.esphomeFollowBusy = false;
        }
    }

    /** Point the satellite object of a table address to the new address of its row. */
    private async moveSatelliteMark(from: string, to: string): Promise<void> {
        const prefix = `${this.namespace}.satellites.`;
        const view = await this.getObjectViewAsync('system', 'device', { startkey: prefix, endkey: `${prefix}香` });
        for (const row of view.rows) {
            if ((row.value?.native as { esphome?: unknown } | undefined)?.esphome === from) {
                await this.extendForeignObjectAsync(row.id, { native: { esphome: to } });
            }
        }
    }

    /** Delete a satellite's objects (Satellites tab). Refused while it is online: it would be re-created at once. */
    private async deleteSatellite(id: string): Promise<void> {
        if (!id || /[^\w-]/.test(id)) {
            throw new Error(`invalid satellite id "${id}"`);
        }
        if (!(await this.getObjectAsync(`satellites.${id}`))) {
            throw new Error(`no satellite ${id}`);
        }
        const alive = await this.getStateAsync(`satellites.${id}.alive`);
        if (alive?.val === true) {
            throw new Error(`satellite ${id} is online`);
        }
        await this.forgetSatellite(id);
        this.log.info(`Satellite ${id} deleted`);
    }

    /** Drop the object tree of one satellite and everything cached about it. */
    private async forgetSatellite(id: string): Promise<void> {
        await this.delObjectAsync(`satellites.${id}`, { recursive: true });
        this.satStatesEnsured.delete(id);
        this.satUnreachEnsured.delete(id);
        this.satWakeWordStatesEnsured.delete(id);
        this.satVolumeEnsured.delete(id);
        this.satControlsReady.delete(id);
        this.satEsphomeMarked.delete(id);
        this.satDeviceById.delete(id);
        this.dndById.delete(id);
    }

    /**
     * Publish a satellite's wake-word configuration and let it be changed from ioBroker.
     *
     * Only ESPHome satellites have this: the wake word runs on the device, and the ESPHome API lets the
     * controller pick which of the built-in models listen. `wakeWords` is writable and takes a
     * comma-separated list of ids; the device stores the choice itself, so it survives a restart of the
     * adapter and is read back from the device rather than mirrored optimistically.
     */
    private async updateSatelliteWakeWords(device: string, room: string, config: WakeWordConfig): Promise<void> {
        const id = await this.ensureSatelliteObjects(device, room);
        const base = `satellites.${id}`;

        if (!this.satWakeWordStatesEnsured.has(id)) {
            await this.setObjectNotExistsAsync(`${base}.wakeWords`, {
                type: 'state',
                common: {
                    name: 'Active wake words (comma-separated ids)',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: true,
                    def: '',
                },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${base}.availableWakeWords`, {
                type: 'state',
                common: {
                    name: 'Wake words this device offers',
                    type: 'string',
                    role: 'json',
                    read: true,
                    write: false,
                    def: '[]',
                },
                native: {},
            });
            this.subscribeStates(`${base}.wakeWords`);
            this.satWakeWordStatesEnsured.add(id);
        }
        await this.setStateAsync(`${base}.wakeWords`, { val: config.active.join(','), ack: true });
        // `custom` marks the uploaded ones, so the settings dialog can offer to delete them.
        const words = config.available.map(w => (this.customWakeWords.has(w.id) ? { ...w, custom: true } : w));
        // `ownWords: false` tells the dialog not to offer the shipped wake words: the device ignores offers.
        await this.setStateAsync(`${base}.availableWakeWords`, {
            val: JSON.stringify({ max: config.max, words, ownWords: config.ownWords }),
            ack: true,
        });
    }

    /** Store for `esphomeSaveCaptures`, in the adapter's file storage (Admin → Files → assistant.N/captures). */
    private captureStore: CaptureStore | null = null;

    /** Keep a dropped ESPHome recording for diagnosis (`esphomeSaveCaptures`). Never blocks the voice pipeline. */
    private keepCapture(capture: DiscardedCapture): void {
        this.captureStore ||= new CaptureStore({
            write: async (path, data) => {
                await this.writeFileAsync(this.namespace, path, data);
            },
            list: async dir => {
                try {
                    const entries = await this.readDirAsync(this.namespace, dir);
                    return entries.filter(e => !e.isDir).map(e => e.file);
                } catch {
                    return []; // nothing kept yet
                }
            },
            remove: async path => {
                await this.delFileAsync(this.namespace, path);
            },
        });
        this.captureStore
            .save(capture)
            .then(path => this.log.debug(`ESPHome ${capture.device}: recording kept as ${this.namespace}/${path}`))
            .catch(e => this.log.warn(`Could not keep the recording of ${capture.device}: ${(e as Error).message}`));
    }

    /** Read the uploaded wake words (`<instance>/wakewords/<id>.json` + `.tflite`) once. */
    private loadCustomWakeWords(): Promise<void> {
        this.customWakeWordsLoaded ||= (async () => {
            let entries: ioBroker.ReadDirResult[] = [];
            try {
                entries = await this.readDirAsync(this.namespace, WAKE_WORD_DIR);
            } catch {
                return; // nothing uploaded yet
            }
            for (const entry of entries) {
                const id = entry.file.replace(/\.json$/, '');
                if (entry.isDir || !entry.file.endsWith('.json') || !WAKE_WORD_ID_RE.test(id)) {
                    continue;
                }
                try {
                    const config = await this.readStoredFile(`${WAKE_WORD_DIR}/${id}.json`, 'utf8');
                    const model = await this.readStoredFile(`${WAKE_WORD_DIR}/${id}.tflite`, 'binary');
                    const word = loadWakeWord(id, config, model);
                    this.customWakeWords.set(id, word);
                    // Uploaded before the upload checked the model: keep it, so it can be deleted in the dialog.
                    const problem = microModelProblem(model);
                    if (problem) {
                        this.log.warn(
                            `Custom wake word ${word.phrase} (${id}) cannot run on the device: ${problem}. Delete it in the satellite settings.`,
                        );
                    }
                } catch (e) {
                    this.log.warn(`Custom wake word ${id} skipped: ${(e as Error).message}`);
                }
            }
            if (this.customWakeWords.size) {
                this.log.info(
                    `Custom wake words: ${[...this.customWakeWords.values()].map(w => `${w.phrase} (${w.id})`).join(', ')}`,
                );
            }
        })();
        return this.customWakeWordsLoaded;
    }

    /**
     * Read a file from this instance's file storage as a Buffer. Depending on the backend and the file's
     * type it comes back as a Buffer or a string — `encoding` says how to read the latter.
     */
    private async readStoredFile(name: string, encoding: BufferEncoding): Promise<Buffer> {
        const res = (await this.readFileAsync(this.namespace, name)) as { file?: Buffer | string } | Buffer | string;
        const f = Buffer.isBuffer(res) || typeof res === 'string' ? res : res.file;
        if (f == null) {
            throw new Error(`${name} not found`);
        }
        return Buffer.isBuffer(f) ? f : Buffer.from(f, encoding);
    }

    private serveWakeWord(word: CustomWakeWord): void {
        this.media?.serve(`${WAKE_WORD_URL_PREFIX}${word.id}.json`, word.config, 'application/json');
        this.media?.serve(`${WAKE_WORD_URL_PREFIX}${word.id}.tflite`, word.model, 'application/octet-stream');
    }

    /**
     * Store an uploaded wake word and offer it to the connected satellites. It shows up in their wake
     * word list right away; a device downloads the model only when it is selected there.
     */
    private async addCustomWakeWord(
        message: Record<string, unknown>,
    ): Promise<{ id: string; phrase: string; languages: string[]; size: number; devices: number }> {
        await this.loadCustomWakeWords();
        const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
        const languages = (
            Array.isArray(message.languages)
                ? message.languages.map(String)
                : (text(message.languages) ?? '').split(/[,;\s]+/)
        ).filter(Boolean);
        const word = prepareWakeWord(
            {
                model: Buffer.from(text(message.model) ?? '', 'base64'),
                fileName: text(message.fileName),
                config:
                    message.config && typeof message.config === 'object'
                        ? (message.config as Record<string, unknown>)
                        : text(message.config),
                phrase: text(message.phrase),
                languages,
            },
            this.config.voiceLanguage || this.language || '',
        );
        const devices = await this.storeCustomWakeWord(word);
        return { id: word.id, phrase: word.phrase, languages: word.languages, size: word.size, devices };
    }

    /**
     * Keep a wake word in the file storage, serve it and offer it to the connected satellites (once per id — the
     * id carries the model's hash, so the same id is the same model).
     *
     * @returns how many satellites got the new offer
     */
    private async storeCustomWakeWord(word: CustomWakeWord): Promise<number> {
        if (!this.customWakeWords.has(word.id)) {
            await this.writeFileAsync(this.namespace, `${WAKE_WORD_DIR}/${word.id}.tflite`, word.model);
            await this.writeFileAsync(this.namespace, `${WAKE_WORD_DIR}/${word.id}.json`, word.config);
            this.customWakeWords.set(word.id, word);
            this.serveWakeWord(word);
            this.log.info(`Custom wake word stored: ${word.phrase} (${word.id}, ${word.size} bytes)`);
        }
        return this.esphome?.refreshWakeWords() ?? 0;
    }

    /** The wake words shipped with the adapter (`wake-word/` in the package) that the devices can run. */
    private loadBundledWakeWords(): Promise<CustomWakeWord[]> {
        this.bundledWakeWords ||= readBundledWakeWords(
            path.join(__dirname, '..', BUNDLED_WAKE_WORD_DIR),
            this.config.voiceLanguage || this.language || '',
        ).then(({ words, skipped }) => {
            for (const s of skipped) {
                this.log.debug(`Shipped wake word ${s.file} not offered: ${s.reason}`);
            }
            return words;
        });
        return this.bundledWakeWords;
    }

    /**
     * One click in the satellite settings: store a wake word shipped with the adapter like an upload and switch it
     * on at that satellite — the device downloads it then. An active older version of the same word is replaced
     * (see {@link activateWakeWord}); when every slot holds another word, it is only offered.
     *
     * `activated` is the device's answer, not the request: a device that cannot fetch the model, or does not take
     * wake words from ioBroker at all (`ownWords: false`), answers with its old selection.
     *
     * @param id id of the shipped wake word (from `listWakeWords` → `bundled`)
     * @param satId satellite state id to switch it on at; without one it is only offered to all
     */
    private async installBundledWakeWord(
        id: string,
        satId: string,
    ): Promise<{
        id: string;
        phrase: string;
        activated: boolean;
        replaced: string[];
        full: boolean;
        /** The device did not answer in time — whether it took the word shows up in its list later. */
        pending?: boolean;
        ownWords?: boolean;
    }> {
        await this.loadCustomWakeWords();
        const word = (await this.loadBundledWakeWords()).find(w => w.id === id);
        if (!word) {
            throw new Error(`unknown wake word ${id}`);
        }
        await this.storeCustomWakeWord(word);
        const result = { id: word.id, phrase: word.phrase, activated: false, replaced: [] as string[], full: false };
        if (!satId) {
            return result;
        }
        const device = this.satDeviceById.get(satId) || satId;
        const config = this.esphome?.wakeWords(device);
        if (!config) {
            throw new Error(`satellite ${device} is not connected`);
        }
        const next = activateWakeWord(config.active, config.available, word, config.max);
        if (!next) {
            return { ...result, full: true, ownWords: config.ownWords };
        }
        const phrases = next.replaced.map(r => config.available.find(w => w.id === r)?.phrase || r);
        if (next.active.join(',') === config.active.join(',')) {
            return { ...result, activated: true, replaced: phrases, ownWords: config.ownWords };
        }
        const answer = await this.switchWakeWords(device, next.active);
        if (!answer) {
            return { ...result, pending: true };
        }
        if (!answer.active.includes(word.id)) {
            // The device has already warned in the log (could not activate …).
            return { ...result, ownWords: answer.ownWords };
        }
        this.log.info(
            `ESPHome ${device}: wake word ${word.phrase} switched on${phrases.length ? ` instead of ${phrases.join(', ')}` : ''}`,
        );
        return { ...result, activated: true, replaced: phrases, ownWords: answer.ownWords };
    }

    /**
     * Select wake words on an ESPHome satellite and wait for the configuration it answers with.
     *
     * @param device device name
     * @param ids wake-word ids to listen for
     * @returns the answer, or null when none came in {@link WAKE_WORD_ANSWER_MS} or the connection dropped
     */
    private switchWakeWords(device: string, ids: string[]): Promise<WakeWordConfig | null> {
        return new Promise((resolve, reject) => {
            const timer = this.setTimeout(() => resolve(null), WAKE_WORD_ANSWER_MS);
            const sent = this.esphome?.setWakeWords(device, ids, config => {
                this.clearTimeout(timer);
                resolve(config);
            });
            if (!sent) {
                this.clearTimeout(timer);
                reject(new Error(`satellite ${device} is not connected`));
            }
        });
    }

    /**
     * Remove an uploaded wake word: it is no longer offered or served. A device that already downloaded
     * it keeps its copy — the ESPHome API cannot delete a model from a device.
     */
    private async deleteCustomWakeWord(id: string): Promise<void> {
        await this.loadCustomWakeWords();
        if (!WAKE_WORD_ID_RE.test(id) || !this.customWakeWords.has(id)) {
            throw new Error(`unknown wake word ${id}`);
        }
        for (const ext of ['json', 'tflite']) {
            await this.delFileAsync(this.namespace, `${WAKE_WORD_DIR}/${id}.${ext}`).catch(() => undefined);
            this.media?.unserve(`${WAKE_WORD_URL_PREFIX}${id}.${ext}`);
        }
        this.customWakeWords.delete(id);
        this.esphome?.refreshWakeWords();
        this.log.info(`Custom wake word deleted: ${id}`);
    }

    /**
     * Mirror everything an ESPHome satellite exposes besides the voice pipeline into
     * `satellites.<id>.controls.*` — microphone gain and volume, noise suppression, wake-word and
     * stop-word sensitivities, the mute and thinking-sound switches, its media player and its firmware
     * update entity. Which of these exist is up to the device, so the objects are built from what it
     * announced rather than from a hard-coded list.
     *
     * The compound entities get a small folder instead of a single state, because one value cannot
     * carry them: a media player has a state, a volume and a mute flag, and a firmware entity has two
     * versions plus progress.
     */
    private createSatelliteControls(device: string, room: string, entities: EsphomeEntity[]): Promise<void> {
        if (!entities.length) {
            return Promise.resolve();
        }
        // Publish the promise *before* awaiting anything: the device starts pushing entity states while
        // these objects are still being created, and those writes have to wait for it.
        const satId = this.satelliteStateId(device, room);
        const task = this.buildSatelliteControls(satId, device, room, entities);
        this.satControlsReady.set(satId, task);
        return task;
    }

    /** The actual object creation behind {@link createSatelliteControls}. */
    private async buildSatelliteControls(
        satId: string,
        device: string,
        room: string,
        entities: EsphomeEntity[],
    ): Promise<void> {
        await this.ensureSatelliteObjects(device, room); // make sure the parent objects exist
        const base = `satellites.${satId}.controls`;
        await this.setObjectNotExistsAsync(base, {
            type: 'channel',
            common: { name: 'Device settings' },
            native: {},
        });

        for (const entity of entities) {
            if (!isControlId(entity.objectId)) {
                this.log.debug(`Satellite ${device}: no usable id for "${entity.name}" (${entity.kind}) — skipped`);
                continue;
            }
            const id = `${base}.${entity.objectId}`;
            const name = entity.name || entity.objectId;
            if (entity.kind === 'mediaPlayer') {
                await this.setObjectNotExistsAsync(id, { type: 'channel', common: { name }, native: {} });
                await this.ensureState(`${id}.state`, 'Playback state', 'string', 'media.state', false);
                await this.ensureState(`${id}.volume`, 'Volume (0…1)', 'number', 'level.volume', true);
                await this.ensureState(
                    `${id}.command`,
                    `Command (${Object.keys(MEDIA_COMMANDS).join(', ')})`,
                    'string',
                    'text',
                    true,
                );
                await this.ensureState(`${id}.muted`, 'Muted', 'boolean', 'media.mute', false);
                // Music from a URL (internet radio): the device plays it as media, not as an announcement
                await this.ensureState(
                    `${id}.url`,
                    'Play a URL (radio, MP3/FLAC/WAV; others through ffmpeg); empty or "stop" = stop',
                    'string',
                    'media.url',
                    true,
                );
                await this.setObjectNotExistsAsync(`${id}.transcode`, {
                    type: 'state',
                    common: {
                        name: 'Always play URLs through ffmpeg (else only when the device cannot decode them)',
                        type: 'boolean',
                        role: 'switch',
                        read: true,
                        write: true,
                        def: false,
                    },
                    native: {},
                });
                this.subscribeStates(`${id}.volume`);
                this.subscribeStates(`${id}.command`);
                this.subscribeStates(`${id}.url`);
                this.subscribeStates(`${id}.transcode`);
            } else if (entity.kind === 'update') {
                await this.setObjectNotExistsAsync(id, { type: 'channel', common: { name }, native: {} });
                await this.ensureState(`${id}.currentVersion`, 'Installed version', 'string', 'text', false);
                await this.ensureState(`${id}.latestVersion`, 'Available version', 'string', 'text', false);
                await this.ensureState(`${id}.inProgress`, 'Update running', 'boolean', 'indicator', false);
                await this.ensureState(`${id}.progress`, 'Update progress', 'number', 'value', false);
                await this.ensureState(`${id}.install`, 'Install the update', 'boolean', 'button', true);
                // A device looks for a new version only now and then (an http_request update: at boot and every
                // 6 h); until then latestVersion shows the old one and install does nothing.
                await this.ensureState(`${id}.check`, 'Check for an update now', 'boolean', 'button', true);
                this.subscribeStates(`${id}.install`);
                this.subscribeStates(`${id}.check`);
            } else if (entity.kind === 'light') {
                // An LED ring or a screen's backlight: on/off, and whatever else the light can do.
                await this.setObjectNotExistsAsync(id, { type: 'channel', common: { name }, native: {} });
                await this.ensureState(`${id}.on`, 'On', 'boolean', 'switch.light', true);
                this.subscribeStates(`${id}.on`);
                if (entity.supportsBrightness) {
                    await this.setObjectNotExistsAsync(`${id}.brightness`, {
                        type: 'state',
                        common: {
                            name: 'Brightness (0 = off)',
                            type: 'number',
                            role: 'level.dimmer',
                            read: true,
                            write: true,
                            min: 0,
                            max: 100,
                            step: 1,
                            unit: '%',
                        },
                        native: {},
                    });
                    this.subscribeStates(`${id}.brightness`);
                }
                if (entity.supportsColor) {
                    await this.ensureState(`${id}.color`, 'Colour (#rrggbb)', 'string', 'level.color.rgb', true);
                    this.subscribeStates(`${id}.color`);
                }
                if (entity.effects?.length) {
                    // extend, not "not exists": a firmware update may bring other effects
                    await this.extendObjectAsync(`${id}.effect`, {
                        type: 'state',
                        common: {
                            name: 'Effect',
                            type: 'string',
                            role: 'text',
                            read: true,
                            write: true,
                            def: NO_EFFECT,
                            states: Object.fromEntries([NO_EFFECT, ...entity.effects].map(e => [e, e])),
                        },
                        native: {},
                    });
                    this.subscribeStates(`${id}.effect`);
                }
            } else if (entity.kind === 'button') {
                // A one-shot action of the device (dim the screen, show the screensaver); it reports no state.
                await this.setObjectNotExistsAsync(id, {
                    type: 'state',
                    common: { name, type: 'boolean', role: 'button', read: false, write: true, def: false },
                    native: {},
                });
                this.subscribeStates(id);
            } else if (entity.kind === 'event') {
                await this.setObjectNotExistsAsync(id, {
                    type: 'state',
                    common: {
                        name: `${name} (last event)`,
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                        def: '',
                        ...(entity.eventTypes?.length
                            ? { states: Object.fromEntries(entity.eventTypes.map(t => [t, t])) }
                            : {}),
                    },
                    native: {},
                });
            } else if (entity.kind === 'sensor' || entity.kind === 'binarySensor' || entity.kind === 'textSensor') {
                // What the box measures about its room (temperature, presence, a status text). Read-only,
                // so there is nothing to subscribe to — the device pushes the values.
                const common: ioBroker.StateCommon =
                    entity.kind === 'sensor'
                        ? {
                              name,
                              type: 'number',
                              role: sensorRole(entity),
                              read: true,
                              write: false,
                              unit: entity.unit || undefined,
                          }
                        : entity.kind === 'binarySensor'
                          ? { name, type: 'boolean', role: 'indicator', read: true, write: false, def: false }
                          : { name, type: 'string', role: 'text', read: true, write: false, def: '' };
                await this.setObjectNotExistsAsync(id, { type: 'state', common, native: {} });
            } else if (entity.kind === 'text') {
                if (entity.password) {
                    // A secret would sit in a state every script and admin user can read.
                    this.log.debug(`Satellite ${device}: "${name}" is a password text — not mirrored`);
                    continue;
                }
                // Labels and units of a satellite with a screen, set from here instead of in the firmware build.
                await this.setObjectNotExistsAsync(id, {
                    type: 'state',
                    common: { name, type: 'string', role: 'text', read: true, write: true, def: '' },
                    native: {},
                });
                this.subscribeStates(id);
            } else {
                const common: ioBroker.StateCommon =
                    entity.kind === 'switch'
                        ? { name, type: 'boolean', role: 'switch', read: true, write: true, def: false }
                        : entity.kind === 'select'
                          ? {
                                name,
                                type: 'string',
                                role: 'text',
                                read: true,
                                write: true,
                                def: '',
                                states: Object.fromEntries((entity.options || []).map(o => [o, o])),
                            }
                          : {
                                name,
                                type: 'number',
                                role: 'level',
                                read: true,
                                write: true,
                                min: entity.min,
                                max: entity.max,
                                step: entity.step,
                                unit: entity.unit || undefined,
                            };
                await this.setObjectNotExistsAsync(id, { type: 'state', common, native: {} });
                if (entity.kind === 'number') {
                    // Objects from before float32() kept the raw float noise (step 0.0010000000474974513);
                    // the device may also change its range with a firmware update.
                    await this.syncNumberRange(id, entity);
                }
                this.subscribeStates(id);
            }
        }
        this.satDeviceById.set(satId, device);
        // Now that the objects exist, publish the values the device already reported. Anything that
        // arrived while we were still creating objects was skipped, so this is what fills those in.
        for (const entity of entities) {
            if (entity.value !== undefined) {
                await this.writeSatelliteControl(satId, entity);
            }
        }
        this.log.debug(`Satellite ${device}: ${entities.length} control object(s) under ${base}`);
    }

    /** Small helper so the control objects above stay readable. */
    private async ensureState(
        id: string,
        name: string,
        type: ioBroker.CommonType,
        role: string,
        write: boolean,
    ): Promise<void> {
        await this.setObjectNotExistsAsync(id, {
            type: 'state',
            common: { name, type, role, read: true, write },
            native: {},
        });
    }

    /**
     * A device pushed a new value for one of its entities.
     *
     * The device starts reporting states while {@link buildSatelliteControls} is still creating the
     * objects, so this waits for that to finish. Before the entities have even been announced there is
     * nothing to wait on and nothing to write into — the value is kept in the registry and published by
     * the initial sync at the end of the build.
     */
    private async updateSatelliteControl(device: string, room: string, entity: EsphomeEntity): Promise<void> {
        const satId = this.satelliteStateId(device, room);
        // The report confirms a write that waits for it (see awaitControlReport)
        const key = `${satId}.${entity.objectId}`;
        if (this.controlReports.has(key)) {
            this.clearTimeout(this.controlReports.get(key));
            this.controlReports.delete(key);
        }
        const ready = this.satControlsReady.get(satId);
        if (!ready) {
            return;
        }
        await ready;
        await this.writeSatelliteControl(satId, entity);
    }

    /** Bring min/max/step of an existing number control in line with what the device announces now. */
    private async syncNumberRange(id: string, entity: EsphomeEntity): Promise<void> {
        const obj = await this.getObjectAsync(id);
        if (!obj || obj.type !== 'state') {
            return;
        }
        const wanted = { min: entity.min, max: entity.max, step: entity.step };
        const common = obj.common;
        if (common.min !== wanted.min || common.max !== wanted.max || common.step !== wanted.step) {
            await this.extendObjectAsync(id, { common: wanted });
        }
    }

    /** Write one entity's current value into its state(s). Always acked — this is the device talking. */
    private async writeSatelliteControl(satId: string, entity: EsphomeEntity): Promise<void> {
        if (!isControlId(entity.objectId) || (entity.kind === 'text' && entity.password)) {
            return; // never created (see buildSatelliteControls)
        }
        const base = `satellites.${satId}.controls.${entity.objectId}`;
        if (entity.kind === 'mediaPlayer') {
            const v = entity.value as MediaPlayerValue;
            await this.setStateAsync(`${base}.state`, { val: v.state, ack: true });
            await this.setStateAsync(`${base}.volume`, { val: v.volume, ack: true });
            await this.setStateAsync(`${base}.muted`, { val: v.muted, ack: true });
        } else if (entity.kind === 'update') {
            const v = entity.value as UpdateInfo;
            await this.setStateAsync(`${base}.currentVersion`, { val: v.currentVersion, ack: true });
            await this.setStateAsync(`${base}.latestVersion`, { val: v.latestVersion, ack: true });
            await this.setStateAsync(`${base}.inProgress`, { val: v.inProgress, ack: true });
            await this.setStateAsync(`${base}.progress`, { val: v.progress, ack: true });
        } else if (entity.kind === 'light') {
            const v = entity.value as LightValue;
            await this.setStateAsync(`${base}.on`, { val: v.on, ack: true });
            if (entity.supportsBrightness) {
                await this.setStateAsync(`${base}.brightness`, { val: v.brightness, ack: true });
            }
            if (entity.supportsColor) {
                await this.setStateAsync(`${base}.color`, { val: v.color, ack: true });
            }
            if (entity.effects?.length) {
                await this.setStateAsync(`${base}.effect`, { val: v.effect, ack: true });
            }
        } else if (entity.kind === 'button') {
            return; // has no state
        } else {
            let val = entity.value as ioBroker.StateValue;
            // The device says how many decimals of a measurement mean something; the rest is noise.
            if (
                entity.kind === 'sensor' &&
                typeof val === 'number' &&
                entity.decimals !== undefined &&
                entity.decimals >= 0
            ) {
                val = Number(val.toFixed(Math.min(entity.decimals, 10)));
            }
            await this.setStateAsync(base, { val, ack: true });
        }
    }

    /**
     * Apply a write to any `satellites.<id>.controls.*` state (see {@link controlWrite}). A setting the device reports
     * back is not acked here: the device reports the value it actually took and {@link updateSatelliteControl} writes
     * that, so a clamped or rejected value never stays in ioBroker as if the device had taken it; without a report the
     * last reported value confirms it (see {@link awaitControlReport}). A command and a button report nothing and are
     * confirmed with the value as written once the device was told. Not confirmed when the device was not reached.
     */
    private setSatelliteControl(satId: string, path: string, value: ioBroker.StateValue): void {
        const device = this.satDeviceById.get(satId) || satId;
        const stateId = `satellites.${satId}.controls.${path}`;
        if (!this.esphome) {
            this.log.warn(`Cannot write ${path} on ${device}: ESPHome satellites are not enabled.`);
            return;
        }
        // Compound entities address a leaf: `<objectId>.volume`, `<objectId>.install`, …
        const [objectId, leaf = ''] = path.split('.');
        if (leaf === 'url') {
            this.playMediaUrl(satId, device, objectId, value).catch(e =>
                this.log.warn(`Playing ${String(value)} on ${device} failed: ${(e as Error).message}`),
            );
            return;
        }
        if (leaf === 'transcode') {
            // A setting of ours, nothing for the device: taken as written
            this.setStateAsync(stateId, { val: !!value, ack: true }).catch(() => {});
            return;
        }
        const entities = this.esphome.entities(device);
        const write = controlWrite(entities.find(e => e.objectId === objectId)?.kind, leaf, value);
        if (write.ack === 'none') {
            return;
        }
        if (write.send !== undefined && !this.esphome.setEntity(device, objectId, write.send)) {
            this.log.warn(
                entities.length
                    ? `Writing ${path} on ${device} was rejected — see the warning above.`
                    : `Cannot write ${path} on ${device}: the satellite is not connected.`,
            );
            return;
        }
        if (write.ack === 'written') {
            this.setStateAsync(stateId, { val: value, ack: true }).catch(() => {});
        } else {
            this.awaitControlReport(satId, device, objectId);
        }
    }

    /**
     * After a write to a control the device reports back: confirm it with the value the device reported last, unless
     * a report comes within {@link CONTROL_REPORT_MS} (it clears this in {@link updateSatelliteControl}). ESPHome
     * reports nothing for a switch set to the value it already has; without this the write would stay unconfirmed.
     */
    private awaitControlReport(satId: string, device: string, objectId: string): void {
        const key = `${satId}.${objectId}`;
        this.clearTimeout(this.controlReports.get(key));
        this.controlReports.set(
            key,
            this.setTimeout(() => {
                this.controlReports.delete(key);
                const entity = this.esphome?.entities(device).find(e => e.objectId === objectId);
                if (entity?.value === undefined) {
                    this.log.debug(`Satellite ${device}: no value of ${objectId} known — the write stays unconfirmed`);
                    return;
                }
                this.log.debug(`Satellite ${device}: ${objectId} did not report back — confirmed with its last value`);
                this.writeSatelliteControl(satId, entity).catch(e =>
                    this.log.debug(`satellite control update failed: ${(e as Error).message}`),
                );
            }, CONTROL_REPORT_MS),
        );
    }

    /**
     * A URL written to `controls.<player>.url`: play it on the satellite as music (internet radio, a file on a web
     * server). Playlists are resolved to their first stream; a codec the device decodes goes there directly, anything
     * else (AAC, HLS …) through ffmpeg, served by our media server — see `mediaStream.ts`. Empty or "stop" stops.
     *
     * Acked with the URL once the device was told: it reports no URL back, only the player state (`.state`).
     */
    private async playMediaUrl(
        satId: string,
        device: string,
        objectId: string,
        value: ioBroker.StateValue,
    ): Promise<void> {
        const esphome = this.esphome;
        const media = this.media;
        if (!esphome || !media) {
            return;
        }
        const key = `${satId}.${objectId}`;
        const stateId = `satellites.${satId}.controls.${objectId}.url`;
        const seq = (this.mediaPlays.get(key) || 0) + 1;
        this.mediaPlays.set(key, seq);
        const raw = typeof value === 'string' ? value.trim() : '';
        const endStream = (): void => {
            const old = this.mediaStreamPaths.get(key);
            if (old) {
                this.mediaStreamPaths.delete(key);
                media.unserve(old);
            }
        };

        if (!raw || raw.toLowerCase() === 'stop') {
            const sent = esphome.setEntity(device, objectId, 'stop');
            endStream();
            if (sent) {
                await this.setStateAsync(stateId, { val: '', ack: true });
            }
            return;
        }
        let url: URL;
        try {
            url = new URL(raw);
        } catch {
            this.log.warn(`Satellite ${device}: "${raw}" is not a URL — nothing played.`);
            return;
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            this.log.warn(`Satellite ${device}: only http(s) URLs can be played, not ${url.protocol}`);
            return;
        }
        const entities = esphome.entities(device);
        if (!entities.some(e => e.kind === 'mediaPlayer' && e.objectId === objectId)) {
            this.log.warn(
                `Satellite ${device} is not connected or has no media player "${objectId}" — nothing played.`,
            );
            return;
        }
        // The decoders are built into the firmware for all its players together
        const formats = entities.flatMap(e => e.formats ?? []);
        const always = (await this.getStateAsync(`satellites.${satId}.controls.${objectId}.transcode`))?.val === true;
        const [probe, ffmpeg] = await Promise.all([probeStream(url.href), this.ffmpegAvailable()]);
        if (this.mediaPlays.get(key) !== seq) {
            return; // a newer URL (or a stop) was written meanwhile
        }
        const plan = planStream(probe, deviceCodecs(formats), always, ffmpeg);
        endStream();
        let target = plan.url;
        let how = 'directly';
        if (plan.mode === 'transcode') {
            const t = transcodeTarget(formats);
            const streamPath = `/stream/${randomBytes(12).toString('hex')}.${STREAM_EXTENSIONS[t.codec]}`;
            const absolute = esphome.mediaUrl(device, streamPath);
            if (!absolute) {
                this.log.warn(`Satellite ${device} went offline — nothing played.`);
                return;
            }
            media.serveStream(
                streamPath,
                STREAM_CONTENT_TYPES[t.codec],
                this.transcodeSource(plan.url, t, plan.kind === 'hls', device),
            );
            this.mediaStreamPaths.set(key, streamPath);
            target = absolute;
            how = `through ffmpeg as ${t.codec.toUpperCase()} ${t.sampleRate} Hz${t.channels === 2 ? ' stereo' : ''}`;
        }
        const resolved = plan.url !== url.href ? ` (playlist entry ${plan.url})` : '';
        this.log.info(`Satellite ${device}: playing ${raw}${resolved} ${how} — ${plan.reason}`);
        if (!esphome.setEntity(device, objectId, { url: target })) {
            endStream();
            return;
        }
        await this.setStateAsync(stateId, { val: raw, ack: true });
    }

    /**
     * The source of a transcoded stream: one ffmpeg per listener, reading `url` and writing `target` into the
     * response for as long as the device listens.
     */
    private transcodeSource(url: string, target: TranscodeTarget, hls: boolean, device: string): StreamSource {
        return res => {
            const proc = spawn(this.ffmpegBin(), transcodeArgs(url, target, hls), {
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stopped = false;
            let lastError = '';
            proc.stdout.pipe(res);
            proc.stderr.on('data', (d: Buffer) => {
                lastError = String(d).trim().split(/\r?\n/).pop() || lastError;
                this.log.debug(`ffmpeg (${device}): ${String(d).trim()}`);
            });
            proc.on('error', e => {
                this.log.warn(`Stream for ${device}: ffmpeg failed: ${e.message}${FFMPEG_HINT}`);
                res.destroy();
            });
            proc.on('close', code => {
                if (stopped) {
                    return;
                }
                // The source ended (a file played to its end) or failed (station offline, unknown format)
                if (code) {
                    this.log.warn(
                        `Stream for ${device} ended — ffmpeg exited with code ${code}${lastError ? `: ${lastError}` : ''}`,
                    );
                } else {
                    this.log.debug(`Stream for ${device} ended — the source ended`);
                }
                res.end();
            });
            return () => {
                stopped = true;
                proc.kill();
            };
        };
    }

    /** Whether ffmpeg starts at all; remembered for a minute per binary. */
    private async ffmpegAvailable(): Promise<boolean> {
        const bin = this.ffmpegBin();
        const now = Date.now();
        if (this.ffmpegCheck?.bin === bin && now - this.ffmpegCheck.at < 60_000) {
            return this.ffmpegCheck.ok;
        }
        let ok = true;
        try {
            await promisify(execFile)(bin, ['-version'], { timeout: 5_000 });
        } catch {
            ok = false;
        }
        this.ffmpegCheck = { bin, ok, at: now };
        return ok;
    }

    /**
     * Apply a write to `satellites.<id>.wakeWords`. The state is *not* acked here: the device echoes its
     * new configuration back and {@link updateSatelliteWakeWords} writes the acked value, so what ioBroker
     * shows is always what the device actually does — including when it rejected or trimmed the list.
     */
    private async setSatelliteWakeWords(satId: string, value: string): Promise<void> {
        const device = this.satDeviceById.get(satId) || satId;
        const ids = value
            .split(/[,;]/)
            .map(s => s.trim())
            .filter(Boolean);
        if (!this.esphome) {
            this.log.warn(`Cannot set wake words on ${device}: ESPHome satellites are not enabled.`);
            return;
        }
        if (!this.esphome.setWakeWords(device, ids)) {
            this.log.warn(`Cannot set wake words: satellite ${device} is not connected.`);
            // Put the last known value back, so the state does not keep showing a change that never happened.
            const known = this.esphome.wakeWords(device);
            if (known) {
                await this.setStateAsync(`satellites.${satId}.wakeWords`, {
                    val: known.active.join(','),
                    ack: true,
                });
            }
        }
    }

    /**
     * Apply a write to `satellites.<id>.dialog`. Switched on while the satellite is idle, it plays the confirmation
     * tone and opens its microphone after it.
     */
    private async setSatelliteDialog(satId: string, on: boolean): Promise<void> {
        const device = this.satDeviceById.get(satId) || satId;
        const tone = confirmationTone();
        if (this.esphome?.setDialog(device, on, on ? tone : undefined)) {
            await this.setStateAsync(`satellites.${satId}.dialog`, { val: on, ack: true });
            return;
        }
        this.log.warn(`Cannot switch the dialog mode of ${device}: it is not a connected ESPHome satellite.`);
        await this.setStateAsync(`satellites.${satId}.dialog`, { val: !!this.esphome?.dialog(device), ack: true });
    }

    /**
     * "Dialogmodus an/aus" said to a satellite — or, in dialog mode, a bare "stop". The reply to "on" is the first turn
     * of the dialog already: the satellite listens again after it. null when the request is no such command.
     */
    private switchDialog(question: string, source: string): string | null {
        let wanted = dialogCommand(question);
        const inDialog = !!this.esphome?.dialog(source);
        if (!wanted && inDialog && isStopCommand(question) && question.trim().split(/\s+/).length <= 2) {
            wanted = 'off';
        }
        if (!wanted) {
            return null;
        }
        const on = wanted === 'on';
        const lang = this.answerLanguage();
        const pick = (ru: string, de: string, en: string): string => (lang === 'ru' ? ru : lang === 'de' ? de : en);
        let text: string;
        let done = false;
        if (this.esphome?.setDialog(source, on)) {
            done = true;
            text = on
                ? pick(
                      'Режим диалога включён. Говорите без слова активации, «выключи режим диалога» его завершит.',
                      'Dialogmodus an. Sprich einfach weiter, „Dialogmodus aus“ beendet ihn.',
                      'Dialog mode on. Just keep talking; "dialog mode off" ends it.',
                  )
                : pick('Режим диалога выключен.', 'Dialogmodus aus.', 'Dialog mode off.');
        } else if (source === 'chat') {
            text = pick(
                'В чате для этого есть кнопка «Диалог» слева от поля ввода.',
                'Im Chat gibt es dafür den Dialog-Knopf links neben dem Eingabefeld.',
                'In the chat, use the dialog button left of the input field.',
            );
        } else {
            text = pick(
                'Режим диалога есть только у спутников ESPHome.',
                'Den Dialogmodus gibt es nur an ESPHome-Satelliten.',
                'The dialog mode is only available on ESPHome satellites.',
            );
        }
        this.journal?.note({ tier: 'nlu', detail: `dialog ${wanted}` });
        this.journal?.step({
            stage: 'nlu',
            title: done ? `Dialog mode ${wanted} for ${source}` : `Dialog mode ${wanted}: not possible for ${source}`,
        });
        return text;
    }

    /**
     * Record which ioBroker host a satellite runs on, resolved from the sender instance object
     * (`system.adapter.<from>.common.host`). Only meaningful for ioBroker-native satellites; UDP/ESP ones
     * have no instance, so their host stays empty.
     */
    private async setSatelliteHost(satId: string, from: string): Promise<void> {
        try {
            const instId = from.startsWith('system.adapter.') ? from : `system.adapter.${from}`;
            const obj = await this.getForeignObjectAsync(instId);
            const host = (obj?.common as { host?: string } | undefined)?.host;
            if (host && this.satStatesEnsured.has(satId)) {
                await this.setStateAsync(`satellites.${satId}.host`, { val: host, ack: true });
            }
        } catch {
            /* sender isn't an adapter instance (UDP satellite) — leave host empty */
        }
    }

    /**
     * Speak `value` on one satellite (by state id) or all (`targetId=null`). Plain text is synthesised with
     * the configured TTS engine; a URL/path to an audio file (mp3/wav/…) is decoded with ffmpeg. Delivered
     * to **both** transports: ioBroker-native satellites via a `sendTo(from, 'announce', …)` message and UDP
     * satellites via the UDP server.
     *
     * With `opts.listen` the satellite re-opens its microphone afterwards, for the answer to a question
     * (`askUser`); `opts.priority` plays even on a satellite set to Do-Not-Disturb (an alert does, see
     * {@link notify}). Returns how many channels the announcement reached — 0 means nobody heard it.
     */
    private async announceToSatellites(
        value: string,
        target: string | null,
        opts: { listen?: boolean; priority?: boolean; onlyWhenHome?: boolean } = {},
    ): Promise<number> {
        const listen = opts.listen === true;
        let v = value.trim();
        if (!v) {
            return 0;
        }
        // A name may stand for one satellite, a room, or a configured group/person — resolve it before
        // spending a TTS call on a target that does not exist.
        const targets = this.resolveTargets(target);
        if (targets && !targets.length) {
            this.log.warn(`Announcement not delivered — '${String(target)}' is no known satellite, room or group.`);
            return 0;
        }
        // Checked before the text is synthesised, so talking to an empty house costs neither an LLM nor a
        // TTS call.
        if (opts.onlyWhenHome && this.emptyHouse()) {
            this.log.debug('Announcement held back — nobody is at home.');
            return 0;
        }
        // A leading "!" marks a priority announcement: strip it and let it bypass a satellite's
        // Do-Not-Disturb (e.g. "!Water leak detected" is played even in DND).
        let priority = opts.priority === true;
        if (v.startsWith('!')) {
            priority = true;
            v = v.slice(1).trim();
            if (!v) {
                return 0;
            }
        }
        const isAudio = isAudioRef(v);
        let pcm: Buffer;
        let sampleRate: number;
        try {
            if (isAudio) {
                ({ pcm, sampleRate } = await this.decodeAudioToPcm(v));
            } else {
                const engine = await this.buildTtsEngine();
                ({ pcm, sampleRate } = await engine.synthesize(v, this.config.voiceLanguage || this.language || ''));
            }
        } catch (e) {
            this.log.error(`Announcement failed: ${(e as Error).message}`);
            return 0;
        }

        let delivered = 0;
        if (targets === null) {
            delivered = await this.deliverPcm(pcm, sampleRate, null, priority, listen);
        } else {
            // Synthesised once, handed to each member: a group of three speakers is one TTS call.
            for (const id of targets) {
                delivered += await this.deliverPcm(pcm, sampleRate, id, priority, listen);
            }
        }
        this.log.info(
            `Announce → ${targets ? targets.join(', ') : 'all satellites'} (${delivered} channel(s)${listen ? ', mic on' : ''}): ${isAudio ? v : `"${v}"`}`,
        );
        if (!delivered) {
            this.log.warn('Announcement not delivered — no satellites registered (native or UDP).');
        }
        return delivered;
    }

    /**
     * Deliver a ready 16-bit-mono-PCM buffer to one satellite (`targetId`) or all (`null`), over both
     * transports (ioBroker-native message bus + UDP). Returns how many channels it reached.
     *
     * `listen` asks the satellite to re-open its microphone when the clip has played, so the answer to a
     * question is captured without a wake word. Each transport has its own way: ESPHome carries it in the
     * announce request (`start_conversation`), UDP gets a `listen` control message, and a native satellite
     * receives the flag in the announce message.
     */
    private async deliverPcm(
        pcm: Buffer,
        sampleRate: number,
        targetId: string | null,
        priority: boolean,
        listen = false,
    ): Promise<number> {
        let delivered = 0;
        if (this.silenced(targetId, priority)) {
            this.log.debug(`Announcement suppressed — Do-Not-Disturb (${targetId || 'all satellites'}).`);
            return 0;
        }
        // ── ioBroker-native satellites: push over the message bus ───────────────
        const nativeTargets = targetId
            ? this.nativeSatFrom.has(targetId)
                ? [[targetId, this.nativeSatFrom.get(targetId)!] as const]
                : []
            : [...this.nativeSatFrom.entries()];
        for (const [satId, from] of nativeTargets) {
            if (this.silenced(satId, priority)) {
                continue;
            }
            this.sendTo(from, 'announce', {
                audio: pcm.toString('base64'),
                sampleRate,
                format: 'pcm',
                priority,
                listen,
            });
            delivered++;
        }
        // ── UDP satellites (if the UDP server runs and the target isn't a native one) ──
        if (this.voice && !(targetId && this.nativeSatFrom.has(targetId))) {
            const device = targetId ? this.satDeviceById.get(targetId) || targetId : null;
            // Addressed per device rather than broadcast, so one silenced satellite in the house does not
            // silence the others — and so the count reflects who actually got it (announce() itself only
            // warns when nobody is registered, and askUser needs to know whether the question was heard).
            const allowed = this.voice
                .devices()
                .filter(d => (!device || d === device) && !this.isDeviceSilenced(d, priority));
            if (allowed.length) {
                try {
                    await Promise.all(allowed.map(d => this.voice!.announce(d, pcm, sampleRate)));
                    delivered += allowed.length;
                    if (listen) {
                        const playMs = (pcm.length / 2 / sampleRate) * 1000;
                        allowed.forEach(d => this.voice!.listen(d, playMs));
                    }
                } catch (e) {
                    this.log.debug(`UDP announce failed: ${(e as Error).message}`);
                }
            }
        }
        // ── ESPHome satellites: they fetch the clip from the media server by URL ──
        if (this.esphome && !(targetId && this.nativeSatFrom.has(targetId))) {
            const device = targetId ? this.satDeviceById.get(targetId) || targetId : null;
            const allowed = this.esphome
                .devices()
                .filter(d => (!device || d === device) && !this.isDeviceSilenced(d, priority));
            try {
                const counts = await Promise.all(allowed.map(d => this.esphome!.announce(d, pcm, sampleRate, listen)));
                delivered += counts.reduce((sum, n) => sum + n, 0);
            } catch (e) {
                this.log.debug(`ESPHome announce failed: ${(e as Error).message}`);
            }
        }
        return delivered;
    }

    /**
     * Do-Not-Disturb check by satellite state id (`null` = the broadcast itself). A priority announcement
     * — an `alert` notification or a text starting with `!` — is never suppressed; that is the whole point
     * of the flag, and a water leak has to be heard at night.
     */
    private silenced(satId: string | null, priority: boolean): boolean {
        if (priority) {
            return false;
        }
        if (this.globalDnd) {
            return true;
        }
        return satId ? this.dndById.get(satId) === true : false;
    }

    /** Same check, for a transport that knows its satellites by device name rather than by state id. */
    private isDeviceSilenced(device: string, priority: boolean): boolean {
        if (priority) {
            return false;
        }
        for (const [satId, dev] of this.satDeviceById) {
            if (dev === device) {
                return this.silenced(satId, priority);
            }
        }
        return this.globalDnd;
    }

    /**
     * Install the bundled default jingles (`admin/sounds/{timer,alarm}.wav`) into this instance's file
     * storage the first time, so they appear in the settings sound dropdown and can be played out of the
     * box. Never overwrites an existing file (a user upload/replacement or a previous copy wins).
     */
    private async ensureBuiltinSounds(): Promise<void> {
        for (const name of ['timer.wav', 'alarm.wav']) {
            const target = `sounds/${name}`;
            try {
                await this.readFileAsync(this.namespace, target);
                continue; // already present — leave the user's version alone
            } catch {
                /* not present → install the bundled default */
            }
            try {
                const src = path.join(__dirname, '..', 'admin', 'sounds', name);
                await this.writeFileAsync(this.namespace, target, await fs.promises.readFile(src));
                this.log.debug(`installed default sound ${target}`);
            } catch (e) {
                this.log.debug(`could not install default sound ${name}: ${(e as Error).message}`);
            }
        }
    }

    /**
     * Play an uploaded sound asset (a `sounds/*.mp3|wav|…` file in this instance's file storage) on the
     * satellites. Jingles bypass Do-Not-Disturb (a timer/alarm the user set should be heard). Returns the
     * jingle's duration in seconds so the caller can wait before speaking a following announcement.
     */
    private async playStoredSound(name: string, targetId: string | null): Promise<number> {
        const clean = (name || '').trim();
        if (!clean) {
            return 0;
        }
        // The fileSelector may return the name with or without its `sounds/` folder — try both.
        const candidates = clean.includes('/') ? [clean] : [clean, `sounds/${clean}`];
        let data: Buffer | null = null;
        for (const p of candidates) {
            try {
                const res = (await this.readFileAsync(this.namespace, p)) as
                    { file?: Buffer | string } | Buffer | string;
                const f = Buffer.isBuffer(res) || typeof res === 'string' ? res : res.file;
                if (f != null) {
                    data = Buffer.isBuffer(f) ? f : Buffer.from(f, 'binary');
                    break;
                }
            } catch {
                /* try the next candidate */
            }
        }
        if (!data || !data.length) {
            throw new Error(`sound "${clean}" not found in ${this.namespace} file storage`);
        }
        const { pcm, sampleRate } = await this.decodeAudioBufferToPcm(data);
        const delivered = await this.deliverPcm(pcm, sampleRate, targetId, true);
        this.log.info(`Sound → ${targetId || 'all satellites'} (${delivered} channel(s)): ${clean}`);
        return pcm.length / 2 / sampleRate; // 16-bit mono → bytes/2 samples ÷ rate = seconds
    }

    /**
     * Effect for an expiring timer/alarm: if a sound is set and `ringSeconds > 0`, ring (loop the sound)
     * until stopped by voice ("stop"/"halt"/…) or the ring timeout; otherwise play once + announce.
     */
    private fireEffects(sound: string, announce: boolean, message: string, target: string | null): void {
        const ringMs = Math.max(0, this.config.ringSeconds ?? 60) * 1000;
        if (sound && ringMs > 0) {
            this.startRing(sound, message, announce, target, ringMs);
        } else {
            void this.playAndAnnounce(sound, announce, message, target).catch(e =>
                this.log.debug(`fire effects failed: ${(e as Error).message}`),
            );
        }
    }

    /**
     * Ring: loop `sound` on `target` until stopped or `maxMs` elapses, announcing `message` once after the
     * first ring. The user silences it by saying a stop word (handled in {@link produceAnswer}), writing
     * `stopRinging`, or it auto-stops after the timeout.
     */
    private startRing(sound: string, message: string, announce: boolean, target: string | null, maxMs: number): void {
        const session: { target: string | null; stopped: boolean; timeout: ReturnType<typeof setTimeout> | null } = {
            target,
            stopped: false,
            timeout: null,
        };
        this.rings.push(session);
        this.setStateAsync('ringing', { val: true, ack: true }).catch(() => {});
        const endAt = Date.now() + maxMs;
        let announced = false;
        const tick = async (): Promise<void> => {
            if (session.stopped) {
                return;
            }
            let dur = 1;
            try {
                dur = (await this.playStoredSound(sound, target)) || 1;
            } catch (e) {
                this.log.debug(`ring play failed: ${(e as Error).message}`);
                this.endRing(session);
                return;
            }
            if (session.stopped) {
                return;
            }
            if (!announced && announce && message) {
                announced = true;
                await this.delay(Math.min(dur * 1000 + 150, 6000)); // let the jingle finish, then speak once
                if (session.stopped) {
                    return;
                }
                // Priority like the jingle above: a timer the user set themselves is not an unsolicited
                // announcement, and hearing the gong followed by silence would be worse than either.
                await this.announceToSatellites(message, target, { priority: true }).catch(() => {});
            }
            if (session.stopped) {
                return;
            }
            if (Date.now() >= endAt) {
                this.endRing(session);
                return;
            }
            session.timeout = setTimeout(() => void tick(), Math.max(300, Math.round(dur * 1000) + 700));
        };
        void tick();
    }

    /** Remove a ring session and clear the "ringing" state when the last one ends. */
    private endRing(session: { stopped: boolean; timeout: ReturnType<typeof setTimeout> | null }): void {
        session.stopped = true;
        if (session.timeout) {
            clearTimeout(session.timeout);
            session.timeout = null;
        }
        const i = this.rings.indexOf(session as (typeof this.rings)[number]);
        if (i >= 0) {
            this.rings.splice(i, 1);
        }
        if (!this.rings.length) {
            this.setStateAsync('ringing', { val: false, ack: true }).catch(() => {});
        }
    }

    /** Stop all active ring sessions (voice "stop", the `stopRinging` state, or on unload). Returns count. */
    private stopRinging(): number {
        const n = this.rings.length;
        for (const s of [...this.rings]) {
            this.endRing(s);
        }
        return n;
    }

    /**
     * Play the configured jingle (if any) and then speak the announcement (if enabled), leaving a short gap
     * so they don't overlap on the satellite. Used by the timer/alarm fire handlers.
     */
    private async playAndAnnounce(
        sound: string,
        announce: boolean,
        text: string,
        targetId: string | null,
    ): Promise<void> {
        try {
            const dur = sound ? await this.playStoredSound(sound, targetId) : 0;
            if (dur > 0 && announce) {
                await this.delay(Math.min(dur * 1000 + 150, 10000)); // let the jingle finish first
            }
        } catch (e) {
            this.log.debug(`sound play failed: ${(e as Error).message}`);
        }
        if (announce) {
            // Priority, for the same reason as in startRing: the jingle already bypasses Do-Not-Disturb.
            await this.announceToSatellites(text, targetId, { priority: true });
        }
    }

    /** Decode an audio file/URL (mp3/wav/…) to mono 16-bit PCM via ffmpeg. */
    private decodeAudioToPcm(src: string): Promise<{ pcm: Buffer; sampleRate: number }> {
        return this.runFfmpegDecode(src);
    }

    /**
     * Decode an in-memory audio buffer (uploaded mp3/wav, a Telegram voice message) to mono 16-bit PCM via ffmpeg
     * (stdin pipe). `sampleRate` 16 kHz is what speech recognition wants; playback keeps 24 kHz.
     */
    private decodeAudioBufferToPcm(buf: Buffer, sampleRate = 24000): Promise<{ pcm: Buffer; sampleRate: number }> {
        return this.runFfmpegDecode('pipe:0', buf, sampleRate);
    }

    /** The ffmpeg binary: the configured path, else the downloaded one, else `ffmpeg` from the search path. */
    private ffmpegBin(): string {
        return this.config.ffmpegPath?.trim() || this.downloadedFfmpeg() || 'ffmpeg';
    }

    /**
     * The static ffmpeg from "Download ffmpeg" on the Voice tab, '' if there is none. Looked up every time (one
     * `stat`), so deleting the file falls back to the search path without a restart.
     */
    private downloadedFfmpeg(): string {
        const file = ffmpegStaticPath(this.instanceDataDir());
        return fs.existsSync(file) ? file : '';
    }

    /**
     * "Download ffmpeg" on the Voice tab: the static build of ffmpeg-static into the data dir, then the same check
     * as "Check ffmpeg". It is used from now on, unless a path is entered.
     *
     * @param configuredPath the path from the (unsaved) form
     */
    private async downloadFfmpeg(configuredPath: string): Promise<{ result?: string; error?: string }> {
        let file: string;
        try {
            this.ffmpegDownload ??= downloadFfmpegStatic(this.instanceDataDir(), { log: this.log }).finally(
                () => (this.ffmpegDownload = null),
            );
            file = await this.ffmpegDownload;
        } catch (e) {
            this.log.warn(`Download of ffmpeg failed: ${(e as Error).message}`);
            return { error: `Download failed: ${(e as Error).message}` };
        }
        const check = await this.testFfmpeg(file);
        if (check.error || !configuredPath.trim()) {
            return check;
        }
        return { result: `${check.result} — not used while a path to ffmpeg is entered` };
    }

    /** Run ffmpeg to decode `input` (a path/URL, or `pipe:0` with `stdinData`) to mono 16-bit PCM. */
    private runFfmpegDecode(
        input: string,
        stdinData?: Buffer,
        sampleRate = 24000,
    ): Promise<{ pcm: Buffer; sampleRate: number }> {
        return new Promise((resolve, reject) => {
            // prettier-ignore
            const args = ['-hide_banner', '-loglevel', 'error', '-i', input, '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', '-'];
            const proc = spawn(this.ffmpegBin(), args);
            const chunks: Buffer[] = [];
            proc.stdout.on('data', (d: Buffer) => chunks.push(d));
            proc.stderr.on('data', (d: Buffer) => this.log.debug(`ffmpeg: ${String(d).trim()}`));
            proc.on('error', e => reject(new Error(`ffmpeg failed: ${e.message}${FFMPEG_HINT}`)));
            proc.on('close', code =>
                code === 0
                    ? resolve({ pcm: Buffer.concat(chunks), sampleRate })
                    : reject(new Error(`ffmpeg exited with code ${code}`)),
            );
            if (stdinData) {
                proc.stdin.on('error', () => {}); // ignore EPIPE if ffmpeg exits early
                proc.stdin.end(stdinData);
            }
        });
    }

    /**
     * Encode mono 16-bit PCM as MP3 or Opus (Ogg) via ffmpeg — for an ESPHome media player that was built with
     * nothing but that decoder. FLAC and WAV need no tool and are written in `replyFormat.ts`.
     */
    private runFfmpegEncode(
        pcm: Buffer,
        sampleRate: number,
        target: { codec: 'mp3' | 'opus'; sampleRate: number; channels: number },
    ): Promise<Buffer> {
        return new Promise((resolve, reject) => {
            // prettier-ignore
            const input = ['-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ar', String(sampleRate), '-ac', '1', '-i', 'pipe:0'];
            // prettier-ignore
            const output = target.codec === 'mp3'
                ? ['-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3']
                : ['-c:a', 'libopus', '-b:a', '64k', '-f', 'ogg'];
            // Opus runs at 48/24/16/12/8 kHz only; anything else would make libopus refuse.
            const rate =
                target.codec === 'opus' && ![48000, 24000, 16000, 12000, 8000].includes(target.sampleRate)
                    ? 48000
                    : target.sampleRate;
            const args = [...input, '-ar', String(rate), '-ac', String(target.channels), ...output, '-'];
            const proc = spawn(this.ffmpegBin(), args);
            const chunks: Buffer[] = [];
            proc.stdout.on('data', (d: Buffer) => chunks.push(d));
            proc.stderr.on('data', (d: Buffer) => this.log.debug(`ffmpeg: ${String(d).trim()}`));
            proc.on('error', e => reject(new Error(`ffmpeg failed: ${e.message}${FFMPEG_HINT}`)));
            proc.on('close', code =>
                code === 0 && chunks.length
                    ? resolve(Buffer.concat(chunks))
                    : reject(new Error(`ffmpeg exited with code ${code}`)),
            );
            proc.stdin.on('error', () => {}); // ignore EPIPE if ffmpeg exits early
            proc.stdin.end(pcm);
        });
    }

    /**
     * "Check ffmpeg" on the Voice tab: start the binary at `path` ('' = from the search path), report its version and
     * whether it can write MP3 and Opus (ESPHome devices that play nothing else). Decoding needs no extra library.
     */
    private async testFfmpeg(path: string): Promise<{ result?: string; error?: string }> {
        const bin = path.trim() || this.downloadedFfmpeg() || 'ffmpeg';
        const run = async (args: string[]): Promise<string> =>
            (await promisify(execFile)(bin, args, { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })).stdout;
        try {
            const firstLine = (await run(['-version'])).split(/\r?\n/)[0];
            const version = firstLine.replace(/\s+Copyright.*$/i, '').trim();
            const encoders = await run(['-hide_banner', '-encoders']).catch(() => '');
            const has = (name: string): boolean => new RegExp(`\\s${name}\\s`).test(encoders);
            const missing = ['libmp3lame', 'libopus'].filter(e => !has(e));
            return {
                result: `${version} (${bin})${missing.length ? ` — without ${missing.join(', ')}: MP3/Opus replies for ESPHome devices are not possible` : ''}`,
            };
        } catch (e) {
            const err = e as NodeJS.ErrnoException;
            return {
                error:
                    err.code === 'ENOENT'
                        ? `${bin} not found${path.trim() ? '' : ' in the search path'} — install ffmpeg, download it or enter the full path`
                        : `${bin} failed: ${err.message}`,
            };
        }
    }

    /** Vendor and key of the cloud LLM: speech of the same vendor (OpenAI, OpenRouter) reuses the key. */
    private async speechLlmKey(): Promise<LlmKey | null> {
        const provider = this.config.provider || 'openai';
        const llm =
            this.llm ?? (provider === 'none' || provider === 'pi-agent' ? null : await resolveLlm(this, this.config));
        return llm && !('error' in llm) ? { provider: llm.provider, apiKey: llm.apiKey } : null;
    }

    /**
     * Restart when the system-wide AI settings this instance takes change — also when they are still empty, so
     * setting them up in admin starts the instance. The credential is watched too: a new key needs no new id.
     */
    private async watchSystemAi(): Promise<void> {
        const native = await readSystemAi(this);
        const credentialId = systemAiSelection(native)?.credentialId || '';
        this.systemAiWatch = { fingerprint: systemAiFingerprint(native), credentialId };
        await this.subscribeForeignObjectsAsync(SYSTEM_AI_ID);
        if (credentialId) {
            await this.subscribeForeignObjectsAsync(credentialId);
        }
    }

    private onObjectChange(id: string, obj: ioBroker.Object | null | undefined): void {
        if (this.systemAiWatch && (id === SYSTEM_AI_ID || id === this.systemAiWatch.credentialId)) {
            // A credential has no fingerprint: a change of it is a new key.
            if (id === SYSTEM_AI_ID && systemAiFingerprint(obj?.native) === this.systemAiWatch.fingerprint) {
                return;
            }
            this.log.info(`The system-wide AI settings changed (${id}) — restarting.`);
            this.systemAiWatch = null;
            this.restart();
            return;
        }
        if (this.listCache && (id.startsWith('enum.rooms.') || id.startsWith('enum.functions.'))) {
            this.listCache.clear();
            this.log.debug(`list cache cleared (object changed: ${id})`);
        }
    }

    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (!state) {
            return;
        }
        // Trigger-watched states are routed first and regardless of `ack`: a device confirms its value with
        // ack:true, which the filter below drops — and those are exactly the changes a trigger reacts to.
        if (this.triggerStateIds.has(id)) {
            await this.triggers?.onStateChange(id, state.val);
        }
        // Presence states come from devices too (a phone ping, the residents adapter), so they are
        // read here for the same reason — and one state may well be watched by both.
        this.presence?.update(id, state.val ?? null);
        if (state.ack) {
            return;
        } // ignore our own ack-writes

        // Announcements: `tts.text` → all satellites; `satellites.<id>.tts` → that satellite. Acknowledged with
        // the text once a satellite got it; an announcement nobody received stays unacknowledged.
        const satTts = id.endsWith('.tts.text') ? null : id.match(/\.satellites\.([^.]+)\.tts$/);
        if (id.endsWith('.tts.text') || satTts) {
            const text = String(state.val ?? '');
            // satTts[1] = satellite state id
            if (await this.announceToSatellites(text, satTts ? satTts[1] : null)) {
                await this.setForeignStateAsync(id, { val: text, ack: true });
            }
            return;
        }

        // Dialog mode of an ESPHome satellite: it listens again after every answer, without the wake word.
        const satDialog = id.match(/\.satellites\.([^.]+)\.dialog$/);
        if (satDialog) {
            await this.setSatelliteDialog(satDialog[1], !!state.val);
            return;
        }

        // Pick which wake words listen on an ESPHome satellite (comma-separated ids).
        const satWake = id.match(/\.satellites\.([^.]+)\.wakeWords$/);
        if (satWake) {
            await this.setSatelliteWakeWords(satWake[1], String(state.val ?? ''));
            return;
        }

        // Device settings: mic gain/volume, noise suppression, sensitivities, media player, firmware.
        const satControl = id.match(/\.satellites\.([^.]+)\.controls\.(.+)$/);
        if (satControl) {
            this.setSatelliteControl(satControl[1], satControl[2], state.val ?? null);
            return;
        }

        // Silence a ringing timer/alarm from vis/JS.
        if (id.endsWith('.stopRinging')) {
            if (state.val) {
                const n = this.stopRinging();
                this.log.info(`Ring stopped via stopRinging state (${n} session(s)).`);
            }
            await this.setStateAsync('stopRinging', { val: false, ack: true });
            return;
        }

        // Timer cancel controls: `timers.cancelAll` and each per-timer `timers.items.<id>.cancel`.
        if (id.endsWith('.timers.cancelAll')) {
            if (state.val) {
                const n = this.timers?.cancelAll() ?? 0;
                this.log.info(`Cancelled ${n} timer(s) via timers.cancelAll.`);
            }
            await this.setStateAsync('timers.cancelAll', { val: false, ack: true });
            return;
        }
        const timerCancel = id.match(/\.timers\.items\.([^.]+)\.cancel$/);
        if (timerCancel) {
            // Back to false at once, like the other buttons; a cancelled timer takes its objects along
            if (this.timerObjIds.has(timerCancel[1])) {
                await this.setStateAsync(`timers.items.${timerCancel[1]}.cancel`, { val: false, ack: true });
            }
            if (state.val && this.timers?.cancel(timerCancel[1])) {
                this.log.info(`Timer ${timerCancel[1]} cancelled via its cancel button.`);
            }
            return;
        }

        // Alarm controls: cancel-all, per-alarm delete button, and the enable/disable switch.
        if (id.endsWith('.alarms.cancelAll')) {
            if (state.val) {
                const n = this.alarms?.cancelAll() ?? 0;
                this.log.info(`Deleted ${n} alarm(s) via alarms.cancelAll.`);
            }
            await this.setStateAsync('alarms.cancelAll', { val: false, ack: true });
            return;
        }
        const alarmDelete = id.match(/\.alarms\.items\.([^.]+)\.delete$/);
        if (alarmDelete) {
            if (this.alarmObjIds.has(alarmDelete[1])) {
                await this.setStateAsync(`alarms.items.${alarmDelete[1]}.delete`, { val: false, ack: true });
            }
            if (state.val && this.alarms?.cancel(alarmDelete[1])) {
                this.log.info(`Alarm ${alarmDelete[1]} deleted via its delete button.`);
            }
            return;
        }
        const alarmEnable = id.match(/\.alarms\.items\.([^.]+)\.enabled$/);
        if (alarmEnable) {
            this.alarms?.setEnabled(alarmEnable[1], !!state.val);
            return;
        }

        // System notifications: `notify.text` (severity notify) and `notify.alert` (urgent, ignores DND).
        if (id.endsWith('.notify.text') || id.endsWith('.notify.alert')) {
            const alert = id.endsWith('.notify.alert');
            const text = String(state.val ?? '');
            await this.setStateAsync(alert ? 'notify.alert' : 'notify.text', { val: '', ack: true });
            await this.notify(text, alert ? 'alert' : 'notify');
            return;
        }

        // Do-Not-Disturb: globally and per satellite.
        if (id.endsWith('.dnd') && !id.includes('.satellites.')) {
            this.globalDnd = !!state.val;
            this.log.info(`Do-Not-Disturb ${this.globalDnd ? 'on' : 'off'} (all satellites).`);
            await this.setStateAsync('dnd', { val: this.globalDnd, ack: true });
            return;
        }
        // Playback volume of a UDP satellite — not acked here: the satellite reports the level it took.
        const satVolume = id.match(/\.satellites\.([^.]+)\.volume$/);
        if (satVolume) {
            const device = this.satDeviceById.get(satVolume[1]) || satVolume[1];
            if (!this.voice?.volume(device, { level: Number(state.val) })) {
                this.log.warn(`Cannot set the volume of '${device}': it is not a registered UDP satellite.`);
            }
            return;
        }
        const satDnd = id.match(/\.satellites\.([^.]+)\.dnd$/);
        if (satDnd) {
            this.dndById.set(satDnd[1], !!state.val);
            this.log.info(`Do-Not-Disturb ${state.val ? 'on' : 'off'} for satellite '${satDnd[1]}'.`);
            await this.setStateAsync(`satellites.${satDnd[1]}.dnd`, { val: !!state.val, ack: true });
            return;
        }

        // Trigger controls: the master switch, the per-trigger enable switch and its test button.
        if (id.endsWith('.triggers.enabled')) {
            this.triggersEnabled = !!state.val;
            this.log.info(`Triggers ${this.triggersEnabled ? 'enabled' : 'disabled'} via triggers.enabled.`);
            await this.setStateAsync('triggers.enabled', { val: this.triggersEnabled, ack: true });
            return;
        }
        const triggerEnable = id.match(/\.triggers\.items\.([^.]+)\.enabled$/);
        if (triggerEnable) {
            if (this.triggers?.setEnabled(triggerEnable[1], !!state.val)) {
                this.log.info(`Trigger ${triggerEnable[1]} ${state.val ? 'enabled' : 'disabled'}.`);
            }
            return;
        }
        const triggerFire = id.match(/\.triggers\.items\.([^.]+)\.fire$/);
        if (triggerFire) {
            // Ack the button back to false right away, so it can be pressed again while the trigger runs
            // (a trigger that asks a question keeps us here for up to a minute).
            await this.setStateAsync(`triggers.items.${triggerFire[1]}.fire`, { val: false, ack: true });
            if (state.val && !(await this.triggers?.fireNow(triggerFire[1]))) {
                this.log.warn(`Trigger ${triggerFire[1]} not found.`);
            }
            return;
        }

        // Long-term memory controls: add a fact, forget by id/key, clear all, edit/delete a single fact.
        if (id.endsWith('.memory.add')) {
            const text = String(state.val ?? '').trim();
            if (text && this.memory?.add({ text, source: 'state' })) {
                this.log.info('Fact remembered via memory.add.');
            }
            await this.setStateAsync('memory.add', { val: '', ack: true });
            return;
        }
        if (id.endsWith('.memory.forget')) {
            const needle = String(state.val ?? '').trim();
            if (needle) {
                const n = this.memory?.forget(needle) ?? 0;
                this.log.info(`Forgot ${n} fact(s) via memory.forget.`);
            }
            await this.setStateAsync('memory.forget', { val: '', ack: true });
            return;
        }
        if (id.endsWith('.memory.clearAll')) {
            if (state.val) {
                const n = this.memory?.clear() ?? 0;
                this.log.info(`Forgot all ${n} fact(s) via memory.clearAll.`);
            }
            await this.setStateAsync('memory.clearAll', { val: false, ack: true });
            return;
        }
        const memDelete = id.match(/\.memory\.items\.([^.]+)\.delete$/);
        if (memDelete) {
            if (this.memoryObjIds.has(memDelete[1])) {
                await this.setStateAsync(`memory.items.${memDelete[1]}.delete`, { val: false, ack: true });
            }
            if (state.val && this.memory?.forgetById(memDelete[1])) {
                this.log.info(`Forgot fact ${memDelete[1]} via its button.`);
            }
            return;
        }
        const memEdit = id.match(/\.memory\.items\.([^.]+)\.text$/);
        if (memEdit) {
            this.memory?.update(memEdit[1], String(state.val ?? ''));
            return;
        }

        if (!id.endsWith('.text.request')) {
            return;
        }
        if (!this.ready) {
            return;
        }

        // Taken: confirmed as written, as the other ways of asking write it (an empty one is nothing to answer)
        await this.setStateAsync('text.request', { val: state.val, ack: true });
        const question = String(state.val ?? '').trim();
        if (!question) {
            return;
        }

        this.log.info(`Q: ${question}`);
        this.setQuerySource(''); // origin: direct write to the text.request state
        try {
            const answer = await this.answer(question);
            this.log.info(`A: ${answer}`);
            await this.setStateAsync('text.response', { val: answer, ack: true });
        } catch (e) {
            this.log.error(`Assistant error: ${(e as Error).message}`);
            await this.setStateAsync('text.response', {
                val: `Fehler: ${(e as Error).message}`,
                ack: true,
            });
        }
    }

    /** Allow scripts to ask via sendTo('assistant.0', 'ask', { text: '...' }, cb). */
    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj?.command) {
            return;
        }

        // A reply whose callback is gone (we restarted while the other adapter answered) is no request: answering it
        // would send it back, and a caller that does the same keeps both adapters in a loop.
        if (isLateReply(obj)) {
            this.log.debug(`Ignoring a late reply from ${obj.from} to "${obj.command}"`);
            return;
        }

        // Output of a command the host runs for us (installing pi-agent / voice).
        if (this.installer?.handleMessage(obj.command, obj.message)) {
            return;
        }

        // Model manager of the local LLM ("Local models" tab).
        if (await this.handleLocalModelMessage(obj)) {
            return;
        }

        // Settings buttons "Install pi-agent" / "Install ioBroker.voice".
        if (obj.command === 'installAdapter') {
            const result = await this.installHelperAdapter(obj.message);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Settings-dialog "Test connection" button.
        if (obj.command === 'testApiConnection') {
            const result = await this.testApiConnection(
                (obj.message || {}) as {
                    provider?: AdapterConfig['provider'];
                    apiKey?: string;
                    credentialType?: 'manual' | 'manager';
                    credentialId?: string;
                    model?: string;
                    baseUrl?: string;
                },
            );
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Settings-dialog model dropdown (selectSendTo).
        if (obj.command === 'getModels') {
            const models = await this.getModels(
                (obj.message || {}) as {
                    provider?: AdapterConfig['provider'];
                    apiKey?: string;
                    credentialType?: 'manual' | 'manager';
                    credentialId?: string;
                    baseUrl?: string;
                },
            );
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, models, obj.callback);
            }
            return;
        }

        // Settings button: install the on-demand local LLM engine (node-llama-cpp) + load the model.
        if (obj.command === 'installLocalLlm') {
            const dataDir = this.instanceDataDir();
            try {
                await this.ensureLocalLlmStates();
                this.setLlmStatus('installing', 0);
                this.log.info('Installing local LLM engine (node-llama-cpp) — this may take a few minutes…');
                await installLocalLlm(dataDir, line => line && this.log.debug(`local-llm install: ${line}`));
                void this.ensureLocalLlm(); // background: downloads + loads the model
                if (obj.callback) {
                    this.sendTo(
                        obj.from,
                        obj.command,
                        { result: 'Engine installed. The model is downloading in the background (see the log).' },
                        obj.callback,
                    );
                }
            } catch (e) {
                this.setLlmStatus('error');
                this.log.error(`Local LLM install failed: ${(e as Error).message}`);
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
                }
            }
            return;
        }

        // Voice-tab TTS voice dropdown (autocompleteSendTo): list voices for the selected provider.
        if (obj.command === 'getVoices') {
            const voices = await this.getVoices(
                (obj.message || {}) as {
                    ttsProvider?: SpeechProvider;
                    language?: string;
                    voiceCredentialType?: 'manual' | 'manager';
                    voiceApiKey?: string;
                    voiceCredentialId?: string;
                    azureSpeechKey?: string;
                    azureSpeechRegion?: string;
                    azureCredentialId?: string;
                    awsAccessKeyId?: string;
                    awsSecretAccessKey?: string;
                    awsRegion?: string;
                    awsCredentialId?: string;
                    openrouterSpeechKey?: string;
                    openrouterCredentialId?: string;
                    openrouterTtsModel?: string;
                    parakeetInstance?: string;
                },
            );
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, voices, obj.callback);
            }
            return;
        }

        // STT/TTS model dropdowns (Vosk, OpenRouter): suggest model names for the selected provider.
        if (obj.command === 'getSttModels' || obj.command === 'getTtsModels') {
            const msg = (obj.message || {}) as {
                sttProvider?: SpeechProvider;
                ttsProvider?: SpeechProvider;
                language?: string;
            };
            const cfg = this.config;
            const language = msg.language || cfg.voiceLanguage || this.language || '';
            let models: string[] = [];
            try {
                models =
                    obj.command === 'getSttModels'
                        ? await listSttModels(msg.sttProvider || cfg.sttProvider || 'openai', language)
                        : await listTtsModels(
                              (msg.ttsProvider !== ('undefined' as SpeechProvider) && msg.ttsProvider) ||
                                  cfg.ttsProvider ||
                                  'openai',
                          );
            } catch (e) {
                this.log.warn(`${obj.command} failed: ${(e as Error).message}`);
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, models, obj.callback);
            }
            return;
        }

        // ioBroker-native satellite registration / heartbeat: makes it visible + enables announce push.
        if (obj.command === 'registerSatellite') {
            const m = (obj.message || {}) as { device?: string; room?: string; state?: SatelliteState | 'offline' };
            const device = m.device || 'satellite';
            const room = m.room || '';
            const satId = this.satelliteStateId(device, room);
            // Strip the `system.adapter.` prefix so we can push a fresh sendTo to the instance later.
            const from = String(obj.from).replace(/^system\.adapter\./, '');
            if (m.state === 'offline') {
                this.nativeSatFrom.delete(satId);
            } else {
                this.nativeSatFrom.set(satId, from);
            }
            await this.updateSatelliteState(device, room, m.state || 'idle');
            if (m.state !== 'offline') {
                void this.setSatelliteHost(satId, String(obj.from));
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { ok: true, id: satId }, obj.callback);
            }
            return;
        }

        // ioBroker-native satellite: a recorded utterance over the message bus (no UDP) → reply audio + text.
        if (obj.command === 'voice') {
            const m = (obj.message || {}) as {
                audio?: string;
                format?: 'pcm' | 'wav';
                sampleRate?: number;
                source?: string;
                room?: string;
                language?: string;
            };
            // Remember the sender so announcements can be pushed back to this native satellite.
            const from = String(obj.from).replace(/^system\.adapter\./, '');
            const satId = this.satelliteStateId(m.source || 'satellite', m.room || '');
            this.nativeSatFrom.set(satId, from);
            const res = await this.handleVoiceQuery(m);
            void this.setSatelliteHost(satId, String(obj.from));
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, res, obj.callback);
            }
            return;
        }

        // Scripts: start a countdown timer. message = { duration | seconds: seconds | "5 min", label | name?, room?,
        // satellite?, announce? }. With `satellite` (its id under satellites.*, or the device name) the timer is that
        // satellite's like one set there by voice: an ESPHome satellite shows and rings it, and the announcement plays
        // there. `announce` = what to say when it fires, word for word (default: "Timer finished: <name>.").
        if (obj.command === 'setTimer') {
            const m = (obj.message || {}) as {
                duration?: number | string;
                seconds?: number | string;
                label?: string;
                name?: string;
                room?: string;
                satellite?: string;
                announce?: string;
            };
            // `seconds` are seconds also as a string; a bare number in a `duration` string stays minutes as before
            const duration =
                m.seconds !== undefined
                    ? Math.round(Number(m.seconds) || 0) ||
                      (typeof m.seconds === 'string' ? parseDurationSeconds(m.seconds, false) || 0 : 0)
                    : typeof m.duration === 'string'
                      ? parseDurationSeconds(m.duration, true) || 0
                      : Math.round(Number(m.duration) || 0);
            const satellite = this.timerSatellite(m.satellite);
            let result: { ok: boolean; id?: string; fireAt?: number; error?: string };
            if (!this.timers) {
                result = { ok: false, error: 'timers not ready' };
            } else if (duration <= 0) {
                result = { ok: false, error: 'duration must be > 0 seconds' };
            } else if (satellite === null) {
                result = { ok: false, error: `unknown satellite "${String(m.satellite)}"` };
            } else {
                const info = this.timers.add({
                    label: String(m.name ?? m.label ?? ''),
                    room: m.room || '',
                    source: satellite,
                    duration,
                    announce: typeof m.announce === 'string' ? m.announce : '',
                });
                result = { ok: true, id: info.id, fireAt: info.fireAt };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Scripts: cancel a timer by id, or all when no id is given. message = { id?, satellite? } — with `satellite`
        // only that satellite's timers.
        if (obj.command === 'cancelTimer') {
            const m = (obj.message || {}) as { id?: string; satellite?: string };
            const satellite = this.timerSatellite(m.satellite);
            let result: { ok: boolean; cancelled: number; error?: string };
            if (satellite === null) {
                result = { ok: false, cancelled: 0, error: `unknown satellite "${String(m.satellite)}"` };
            } else {
                const mine = (this.timers?.list() || []).filter(t => !satellite || t.source === satellite);
                const ids = m.id ? mine.filter(t => t.id === m.id).map(t => t.id) : mine.map(t => t.id);
                const cancelled =
                    satellite || m.id
                        ? ids.filter(id => this.timers?.cancel(id)).length
                        : (this.timers?.cancelAll() ?? 0);
                result = { ok: true, cancelled };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Scripts: list the running timers. message = { satellite? } — with it only that satellite's.
        if (obj.command === 'listTimers') {
            const m = (obj.message || {}) as { satellite?: string };
            const satellite = this.timerSatellite(m.satellite);
            const result =
                satellite === null
                    ? { timers: [], error: `unknown satellite "${String(m.satellite)}"` }
                    : { timers: (this.timers?.list() || []).filter(t => !satellite || t.source === satellite) };
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Scripts: set an alarm. message = { hour, minute } | { time: "7:30" | "weck mich um 7" }, weekdays?, label?, room?.
        if (obj.command === 'setAlarm') {
            const m = (obj.message || {}) as {
                hour?: number;
                minute?: number;
                time?: string;
                weekdays?: number[];
                label?: string;
                room?: string;
            };
            let hour = typeof m.hour === 'number' ? m.hour : NaN;
            let minute = typeof m.minute === 'number' ? m.minute : 0;
            if (Number.isNaN(hour) && m.time) {
                const clock = parseClockTime(m.time);
                if (clock) {
                    hour = clock.hour;
                    minute = clock.minute;
                }
            }
            const weekdays = Array.isArray(m.weekdays) ? m.weekdays : m.time ? parseWeekdays(m.time) : [];
            let result: { ok: boolean; id?: string; nextFireAt?: number; error?: string };
            if (!this.alarms || Number.isNaN(hour)) {
                result = {
                    ok: false,
                    error: this.alarms ? 'hour/minute or a parseable time is required' : 'alarms not ready',
                };
            } else {
                const info = this.alarms.add({
                    label: m.label || '',
                    room: m.room || '',
                    source: '',
                    hour,
                    minute,
                    weekdays,
                });
                result = { ok: true, id: info.id, nextFireAt: info.nextFireAt };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Scripts: delete an alarm by id, or all when no id is given. message = { id? }.
        if (obj.command === 'cancelAlarm') {
            const m = (obj.message || {}) as { id?: string };
            const deleted = m.id ? (this.alarms?.cancel(m.id) ? 1 : 0) : (this.alarms?.cancelAll() ?? 0);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { ok: true, deleted }, obj.callback);
            }
            return;
        }

        // Scripts: list the configured alarms.
        if (obj.command === 'listAlarms') {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { alarms: this.alarms?.list() || [] }, obj.callback);
            }
            return;
        }

        // Scripts: remember a durable fact. message = { text, key? }.
        if (obj.command === 'saveMemory') {
            const m = (obj.message || {}) as { text?: string; key?: string };
            const entry = this.memory?.add({ text: String(m.text || ''), key: String(m.key || ''), source: 'script' });
            if (obj.callback) {
                this.sendTo(
                    obj.from,
                    obj.command,
                    entry
                        ? { ok: true, id: entry.id }
                        : { ok: false, error: this.memory ? 'empty text' : 'memory disabled' },
                    obj.callback,
                );
            }
            return;
        }

        // Scripts: forget a fact by id/key, or all when nothing is given. message = { idOrKey? }.
        if (obj.command === 'forgetMemory') {
            const m = (obj.message || {}) as { idOrKey?: string };
            const forgotten = m.idOrKey ? (this.memory?.forget(m.idOrKey) ?? 0) : (this.memory?.clear() ?? 0);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { ok: true, forgotten }, obj.callback);
            }
            return;
        }

        // Scripts: list remembered facts.
        if (obj.command === 'listMemories') {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { memories: this.memory?.list() || [] }, obj.callback);
            }
            return;
        }

        // Settings weather dropdown (selectSendTo): list installed weather-adapter instances/locations.
        if (obj.command === 'getWeatherInstances') {
            const list = await this.getWeatherInstances();
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, list, obj.callback);
            }
            return;
        }

        // Scripts: the normalized weather report from the configured source. message = { when? }.
        if (obj.command === 'getWeather') {
            const m = (obj.message || {}) as { when?: string };
            const value = (this.config.weatherInstance || '').trim();
            const res = value ? await this.readWeather(value) : { error: 'no weather source configured' };
            const payload =
                res.report !== undefined ? { ...res, report: trimReport(res.report, String(m.when || '')) } : res;
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
            return;
        }

        // Scripts: find and play something on a configured YouTube player, the TV switched on first.
        // message = { query, kind?: 'channel'|'video'|'playlist', player? } → { ok, text, title?, id?, player? }
        // Settings: the "Player" column of the YouTube table (selectSendTo).
        if (obj.command === 'getYouTubeInstances') {
            const list = await this.getYouTubeInstances();
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, list, obj.callback);
            }
            return;
        }

        if (obj.command === 'playYouTube') {
            const m = (obj.message || {}) as { query?: string; kind?: string; player?: string };
            const kind = m.kind === 'channel' || m.kind === 'playlist' || m.kind === 'video' ? m.kind : 'auto';
            const res = String(m.query || '').trim()
                ? await this.playYouTube(String(m.query).trim(), kind, m.player)
                : { ok: false, text: 'no query given' };
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, this.youtubeResultData(res), obj.callback);
            }
            return;
        }

        // Settings: the columns "Instance", "Device" and "Satellite" of the music table.
        if (
            obj.command === 'getSpotifyInstances' ||
            obj.command === 'getSpotifyDevices' ||
            obj.command === 'getSatelliteChoices'
        ) {
            const list =
                obj.command === 'getSpotifyInstances'
                    ? await this.getSpotifyInstances()
                    : obj.command === 'getSatelliteChoices'
                      ? await this.getSatelliteChoices()
                      : await this.getSpotifyDevices((obj.message as { instance?: unknown } | null)?.instance);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, list, obj.callback);
            }
            return;
        }

        // Scripts / debugging: the commands of other adapters that follow the shared catalog (HELP.md).
        // message = { refresh?: true } → { commands: [{instance, command, standard, write}], musicPlayers }
        if (obj.command === 'getStandards') {
            const m = (obj.message || {}) as { refresh?: unknown };
            if (m.refresh === true) {
                await this.refreshStandards().catch(() => {});
            }
            const res = {
                commands: this.standards?.list() || [],
                musicPlayers: this.discoveredMusicPlayers.map(p => ({
                    name: p.name,
                    instance: p.instance,
                    device: p.device,
                })),
            };
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, res, obj.callback);
            }
            return;
        }

        // Scripts: play music. message = { query, artist?, kind?: 'track'|'album'|'artist'|'playlist',
        // player?, service?: 'spotify'|'youtube' } → { ok, text, service, … }
        if (obj.command === 'playMusic') {
            const m = (obj.message || {}) as Record<string, unknown>;
            const req = musicRequestOf(m);
            const res = req
                ? await this.playMusicRequest(
                      req,
                      typeof m.player === 'string' ? m.player : undefined,
                      m.service === 'spotify' || m.service === 'youtube' ? m.service : undefined,
                  )
                : { ok: false, text: 'no query given' };
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, res, obj.callback);
            }
            return;
        }

        // Scripts / settings: which wake words an ESPHome satellite offers and which are listening.
        // message = { device? } — omitted means every connected one.
        if (obj.command === 'getWakeWords') {
            const m = (obj.message || {}) as { device?: string };
            const devices = m.device ? [m.device] : this.esphome?.devices() || [];
            const payload = this.esphome
                ? { devices: devices.map(d => ({ device: d, ...(this.esphome?.wakeWords(d) || {}) })) }
                : { error: 'ESPHome satellites are not enabled' };
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
            return;
        }

        // Scripts: choose the active wake words. message = { device, wakeWords: string[] | "a,b" }.
        if (obj.command === 'setWakeWords') {
            const m = (obj.message || {}) as { device?: string; wakeWords?: string[] | string };
            const ids = (Array.isArray(m.wakeWords) ? m.wakeWords : String(m.wakeWords ?? '').split(/[,;]/))
                .map(s => String(s).trim())
                .filter(Boolean);
            let payload: Record<string, unknown>;
            if (!this.esphome) {
                payload = { error: 'ESPHome satellites are not enabled' };
            } else if (!m.device) {
                payload = { error: 'device is required' };
            } else if (!this.esphome.setWakeWords(m.device, ids)) {
                payload = { error: `satellite ${m.device} is not connected` };
            } else {
                payload = { ok: true };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
            return;
        }

        // Settings dialog / scripts: own wake words for the ESPHome satellites (microWakeWord models).
        // uploadWakeWord: { model: base64 .tflite, fileName?, config?: JSON text, phrase?, languages? }
        //   → { ok, id, phrase, languages, size, devices } | { error }
        // deleteWakeWord: { id } → { ok } | { error }
        // listWakeWords → { wakeWords: [{id, phrase, …}], bundled: [{id, phrase, languages, size, installed}] }
        // installWakeWord: { id (of a bundled one), satellite? } → { ok, id, phrase, activated, replaced, full }
        if (
            obj.command === 'uploadWakeWord' ||
            obj.command === 'deleteWakeWord' ||
            obj.command === 'listWakeWords' ||
            obj.command === 'installWakeWord'
        ) {
            const m = (obj.message || {}) as Record<string, unknown>;
            let payload: Record<string, unknown>;
            try {
                if (obj.command === 'uploadWakeWord') {
                    payload = { ok: true, ...(await this.addCustomWakeWord(m)) };
                } else if (obj.command === 'deleteWakeWord') {
                    await this.deleteCustomWakeWord(typeof m.id === 'string' ? m.id : '');
                    payload = { ok: true };
                } else if (obj.command === 'installWakeWord') {
                    payload = {
                        ok: true,
                        ...(await this.installBundledWakeWord(
                            typeof m.id === 'string' ? m.id : '',
                            typeof m.satellite === 'string' ? m.satellite : '',
                        )),
                    };
                } else {
                    await this.loadCustomWakeWords();
                    const describe = (w: CustomWakeWord): Record<string, unknown> => ({
                        id: w.id,
                        phrase: w.phrase,
                        languages: w.languages,
                        size: w.size,
                    });
                    payload = {
                        wakeWords: [...this.customWakeWords.values()].map(describe),
                        bundled: (await this.loadBundledWakeWords()).map(w => ({
                            ...describe(w),
                            installed: this.customWakeWords.has(w.id),
                        })),
                    };
                }
            } catch (e) {
                payload = { error: (e as Error).message };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
            return;
        }

        // Scripts: everything an ESPHome satellite exposes besides the voice pipeline.
        // message = { device? }; without a device, every connected one is listed.
        if (obj.command === 'getControls') {
            const m = (obj.message || {}) as { device?: string };
            const devices = m.device ? [m.device] : this.esphome?.devices() || [];
            const payload = this.esphome
                ? { devices: devices.map(d => ({ device: d, entities: this.esphome?.entities(d) || [] })) }
                : { error: 'ESPHome satellites are not enabled' };
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
            return;
        }

        // Scripts: write one of them. message = { device, control: 'mic_volume', value: 2000 }.
        if (obj.command === 'setControl') {
            const m = (obj.message || {}) as { device?: string; control?: string; value?: unknown };
            let payload: Record<string, unknown>;
            if (!this.esphome) {
                payload = { error: 'ESPHome satellites are not enabled' };
            } else if (!m.device || !m.control) {
                payload = { error: 'device and control are required' };
            } else if (!this.esphome.setEntity(m.device, m.control, m.value)) {
                payload = { error: `${m.control} on ${m.device} rejected the value (see the log)` };
            } else {
                payload = { ok: true };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
            return;
        }

        // Voice tab: "Check ffmpeg" with the (unsaved) path from the form. message = { path }.
        if (obj.command === 'testFfmpeg') {
            const raw = (obj.message as { path?: unknown } | undefined)?.path;
            const result = await this.testFfmpeg(typeof raw === 'string' ? raw : this.config.ffmpegPath);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Voice tab: "Download ffmpeg". message = { path } (the unsaved path, only for the result text).
        if (obj.command === 'downloadFfmpeg') {
            const raw = (obj.message as { path?: unknown } | undefined)?.path;
            const result = await this.downloadFfmpeg(typeof raw === 'string' ? raw : this.config.ffmpegPath || '');
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Satellites tab: search the network for ESPHome devices. message = { devices } (the table of the form, so
        // unsaved rows count; absent = the saved one) → { devices: DiscoveredDevice[] } or { error }.
        if (obj.command === 'discoverEsphome') {
            const raw = (obj.message as { devices?: unknown } | undefined)?.devices;
            const rows = (Array.isArray(raw) ? raw : this.config.esphomeDevices || []) as EsphomeDevice[];
            let payload: Record<string, unknown>;
            try {
                payload = { devices: await this.discoverEsphome(rows) };
            } catch (e) {
                const error = (e as Error).message;
                this.log.warn(`ESPHome search failed: ${error}`);
                payload = { error };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
            return;
        }

        // Satellites tab: forget a satellite that is gone. message = { id } (the state id under `satellites.`).
        if (obj.command === 'deleteSatellite') {
            const raw = (obj.message as { id?: unknown } | undefined)?.id;
            const id = typeof raw === 'string' ? raw : '';
            let payload: Record<string, unknown>;
            try {
                await this.deleteSatellite(id);
                payload = { ok: true };
            } catch (e) {
                payload = { error: (e as Error).message };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
            return;
        }

        // Scripts: silence a ringing timer/alarm.
        if (obj.command === 'stopRinging') {
            const n = this.stopRinging();
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { ok: true, stopped: n }, obj.callback);
            }
            return;
        }

        // Settings "Play" button / scripts: play an uploaded sound on the satellites. message = { name, target? }.
        if (obj.command === 'playSound') {
            const m = (obj.message || {}) as { name?: string; target?: string };
            const target = m.target ? this.announceTargetForSource(m.target) || m.target : null;
            let result: { ok: boolean; duration?: number; error?: string };
            try {
                const duration = await this.playStoredSound(String(m.name || ''), target);
                result = duration ? { ok: true, duration } : { ok: false, error: 'no sound selected' };
            } catch (e) {
                result = { ok: false, error: (e as Error).message };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Custom admin component: drop the cached device/room/function listings (Chat refresh button).
        if (obj.command === 'clearCache') {
            this.listCache?.clear();
            this.siblingSwitch.clear();
            this.log.debug('list cache cleared (clearCache command)');
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            }
            return;
        }

        // Custom admin component: set/clear the friendly device name (writes common.smartName).
        if (obj.command === 'setDeviceName') {
            const { stateId, name, language } = (obj.message || {}) as {
                stateId?: string;
                name?: string;
                language?: string;
            };
            const result = await this.setDeviceSmartName(stateId, name, language);
            this.listCache?.clear(); // so the new name shows on the next list_devices
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Settings device editor: translate a device name into a target language via the LLM.
        if (obj.command === 'translateName') {
            const { text, targetLang } = (obj.message || {}) as { text?: string; targetLang?: string };
            if (!this.agent && this.piAgent) {
                // no own model: pi-agent translates, like all names at once
                let result: object;
                try {
                    const [translation] = await this.translateNameList(
                        [String(text ?? '').trim()],
                        '',
                        String(targetLang || ''),
                    );
                    result = { translation };
                } catch (e) {
                    result = { error: (e as Error).message };
                }
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, result, obj.callback);
                }
                return;
            }
            if (!this.agent) {
                if (obj.callback) {
                    this.sendTo(
                        obj.from,
                        obj.command,
                        { error: this.ready ? 'translating needs an LLM provider' : 'agent not ready' },
                        obj.callback,
                    );
                }
                return;
            }
            try {
                const translation = await this.agent.translate(String(text ?? ''), languageLabel(targetLang));
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { translation }, obj.callback);
                }
            } catch (e) {
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
                }
            }
            return;
        }

        // Tab Devices: the names of all devices in another language — first proposed, saved in a second step
        if (obj.command === 'translateDeviceNames') {
            const { from, to } = (obj.message || {}) as { from?: string; to?: string };
            let result: object;
            try {
                result = await this.proposeNameTranslations(String(from || ''), String(to || ''));
            } catch (e) {
                result = { error: (e as Error).message };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }
        if (obj.command === 'saveDeviceNames') {
            const { from, to, items } = (obj.message || {}) as {
                from?: string;
                to?: string;
                items?: { stateId?: string; translation?: string }[];
            };
            const result = await this.saveNameTranslations(
                String(from || ''),
                String(to || ''),
                Array.isArray(items) ? items : [],
            );
            this.listCache?.clear(); // the new names show on the next list_devices
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Chat: is backend TTS usable (a voice key is configured)? Drives the play button's visibility.
        if (obj.command === 'ttsAvailable') {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { available: await this.isTtsAvailable() }, obj.callback);
            }
            return;
        }

        // Chat and the voice test of the settings: synthesize to speech (WAV) via the configured TTS engine,
        // or via the unsaved settings of the Voice tab (`config`).
        if (obj.command === 'tts') {
            const { text, language, config } = (obj.message || {}) as {
                text?: string;
                language?: string;
                config?: Record<string, unknown>;
            };
            const cfg = config ? this.withVoiceForm(config) : this.config;
            const result = await this.synthesizeToWav(String(text ?? ''), language, cfg);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Voice test of the settings: recognize a recording with the (unsaved) speech-to-text settings.
        if (obj.command === 'stt') {
            const result = await this.transcribeForTest(
                (obj.message || {}) as {
                    audio?: string;
                    format?: string;
                    language?: string;
                    config?: Record<string, unknown>;
                },
            );
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Custom admin component: device list for the per-device ACL editor.
        if (obj.command === 'getDevices') {
            // Resolve names/rooms in the admin UI language (may differ from the system language).
            const lang = (obj.message as { language?: ioBroker.Languages } | undefined)?.language;
            const devices = await this.getDeviceList(lang);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, devices, obj.callback);
            }
            return;
        }

        // A notification routed here by the ioBroker notification-manager.
        if (obj.command === 'sendNotification') {
            const result = await this.handleSystemNotification(obj.message);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Speak a system notification: sendTo('assistant.0', 'notify', { text, severity, target }).
        if (obj.command === 'notify') {
            const msg = (obj.message || {}) as {
                text?: string;
                severity?: string;
                target?: string;
                room?: string;
                onlyWhenHome?: boolean;
            };
            const text = String(msg.text ?? '');
            let result: { spoken?: number; error?: string };
            if (!text.trim()) {
                result = { error: 'no text provided' };
            } else {
                const where = (msg.target || msg.room || '').trim();
                const ids = this.resolveTargets(where);
                const target = where || null;
                result =
                    ids && !ids.length
                        ? { error: `unknown satellite, room or group '${where}'` }
                        : {
                              spoken: await this.notify(
                                  text,
                                  parseSeverity(msg.severity),
                                  target,
                                  msg.onlyWhenHome === true,
                              ),
                          };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Trigger management for scripts: list them, run one now, enable/disable one.
        if (obj.command === 'listTriggers') {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { triggers: this.triggers?.list() ?? [] }, obj.callback);
            }
            return;
        }
        if (obj.command === 'fireTrigger' || obj.command === 'setTriggerEnabled') {
            const msg = (obj.message || {}) as { id?: string; enabled?: boolean };
            const tid = String(msg.id ?? '').trim();
            let result: { ok: boolean; error?: string };
            if (!tid) {
                result = { ok: false, error: 'no trigger id provided' };
            } else if (obj.command === 'fireTrigger') {
                const ok = (await this.triggers?.fireNow(tid)) === true;
                result = ok ? { ok } : { ok, error: `unknown trigger '${tid}'` };
            } else {
                const ok = this.triggers?.setEnabled(tid, msg.enabled !== false) === true;
                result = ok ? { ok } : { ok, error: `unknown trigger '${tid}'` };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // The other direction: ask the user something and hand the answer back to the caller.
        // sendTo('assistant.0', 'askUser', { question, room|target|source, timeoutMs }, cb)
        if (obj.command === 'askUser') {
            const result = await this.askUser(
                (obj.message || {}) as {
                    question?: string;
                    text?: string;
                    target?: string;
                    room?: string;
                    source?: string | string[];
                    timeoutMs?: number;
                },
            );
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        // Admin chat: the journal of the last hours (message = { since?: ms }), and wiping it.
        if (obj.command === 'getJournal') {
            const since = Number((obj.message as { since?: number } | undefined)?.since) || 0;
            const result = this.journal?.enabled
                ? { enabled: true, entries: this.journal.list(since) }
                : { enabled: false, entries: [] };
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }
        // Admin chat debug view: one request with every step of its processing (message = { id }).
        if (obj.command === 'getJournalTrace') {
            const id = String((obj.message as { id?: string } | undefined)?.id || '');
            const entry = this.journal?.get(id);
            const result = entry
                ? { entry, steps: await this.journal!.trace(id) }
                : { error: this.journal?.enabled ? 'unknown request' : 'journal disabled' };
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }
        if (obj.command === 'clearJournal') {
            this.journal?.clear();
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            }
            return;
        }

        if (obj.command === 'transcribe') {
            await this.onTranscribe(obj);
            return;
        }

        if (obj.command !== 'ask') {
            return;
        }
        const message = obj.message as AskMessage | string;
        const text = typeof message === 'string' ? message : message?.text;
        // Origin for text.querySource: caller-provided (e.g. 'telegram:Max') or 'chat' for the admin chat.
        const source = (typeof message === 'string' ? '' : message?.source?.trim()) || 'chat';
        // Who sent it (javascript.0, telegram.0, admin.0 for the chat tab) — the way to find a script gone wrong.
        const caller = String(obj.from || '').replace(/^system\.adapter\./, '') || 'unknown';

        let question = String(text ?? '').trim();
        // A recording instead of text (a Telegram voice message): recognise it first, then answer as usual.
        const audio = typeof message === 'string' ? undefined : message?.audio;
        let heard: { sttMs: number; audioMs: number } | undefined;
        if (!question && typeof audio === 'string' && audio) {
            if (!this.ready) {
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { error: 'agent not ready' }, obj.callback);
                }
                return;
            }
            try {
                const res = await this.transcribeAsk(message as AskMessage);
                if (!res.text) {
                    this.log.info(
                        `Voice Q (ask from ${caller}, ${source}): (empty) — speech recognition returned no text for ${res.audioMs} ms of audio`,
                    );
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { heard: '', error: this.nothingHeardText() }, obj.callback);
                    }
                    return;
                }
                question = res.text;
                heard = { sttMs: res.sttMs, audioMs: res.audioMs };
            } catch (e) {
                this.log.warn(`Voice message from ${caller} (${source}) not recognised: ${(e as Error).message}`);
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
                }
                return;
            }
        }
        // Pictures (a Telegram photo or album) go to the cloud model; a video only as the place it was stored.
        const attachments = this.askAttachments(message, caller, source);
        if (typeof attachments === 'string') {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { error: attachments }, obj.callback);
            }
            return;
        }
        if (!question && attachments.images.length) {
            question = imageOnlyQuestion(this.answerLanguage(), attachments.images.length);
        }
        if (!question && !attachments.video) {
            this.reportEmptyAsk(caller);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { error: 'empty question' }, obj.callback);
            }
            return;
        }
        if (!this.ready) {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { error: 'agent not ready' }, obj.callback);
            }
            return;
        }
        const shown = historyText(question, attachments.images.length, !!attachments.video);
        this.log.info(
            `${heard ? 'Voice Q' : 'Q'} (${obj.command} from ${caller}): ${shown}${attachments.video ? ` (video ${videoLocation(attachments.video)})` : ''}`,
        );
        this.setStateAsync('text.request', { val: shown, ack: true }).catch(() => {});
        this.setQuerySource(source);
        try {
            const spoken = typeof message !== 'string' && message?.spoken === true;
            const asker = typeof message === 'string' ? undefined : (message as { chatId?: unknown; user?: unknown });
            const recipient = asker?.chatId ?? asker?.user;
            // `purpose: 'chat'`: a free question, nothing of the house (the summary of the admin's Mio)
            // `once`: a question on its own, without the earlier turns of its conversation (also the summary of Mio)
            const origin: JournalOrigin = {
                ...heard,
                ...(typeof message !== 'string' && message?.purpose === 'chat' ? { purpose: 'chat' as const } : {}),
                ...(typeof message !== 'string' && message?.once === true ? { once: true } : {}),
            };
            const answer = await this.answer(question, source, origin, attachments, spoken, {
                caller,
                recipient: typeof recipient === 'string' || typeof recipient === 'number' ? String(recipient) : '',
            });
            this.log.info(`A: ${answer}`);
            this.setStateAsync('text.response', { val: answer, ack: true }).catch(() => {});
            if (obj.callback) {
                // `journaled`: the admin chat gets this exchange from the journal and must not add it twice.
                // `heard`: what was recognised in a recording, so the caller can show it with the answer.
                this.sendTo(
                    obj.from,
                    obj.command,
                    { answer, journaled: !!this.journal?.enabled, ...(heard ? { heard: question } : {}) },
                    obj.callback,
                );
            }
        } catch (e) {
            this.log.error(`Assistant error: ${(e as Error).message}`);
            if (obj.callback) {
                this.sendTo(
                    obj.from,
                    obj.command,
                    {
                        error: (e as Error).message,
                        journaled: !!this.journal?.enabled,
                        ...(heard ? { heard: question } : {}),
                    },
                    obj.callback,
                );
            }
        }
    }

    /**
     * The pictures and the video of an `ask`, or why they are refused (then nothing is answered: a question about a
     * picture without the picture would be answered with a guess).
     */
    private askAttachments(message: AskMessage | string, caller: string, source: string): Attachments | string {
        if (typeof message === 'string' || !message) {
            return NO_ATTACHMENTS;
        }
        const { images, error } = parseAskImages(message.images);
        if (error) {
            this.log.warn(`Pictures from ${caller} (${source}) refused: ${error}`);
            return `pictures: ${error}`;
        }
        const video = parseAskVideo(message.video);
        if (isVideoError(video)) {
            this.log.warn(`Video from ${caller} (${source}) refused: ${video.error}`);
            return video.error;
        }
        return images.length || video ? { images, video } : NO_ATTACHMENTS;
    }

    /** Pictures and video of the request being answered */
    private attachments(): Attachments {
        return this.requestOrigin.getStore()?.attachments ?? NO_ATTACHMENTS;
    }

    /**
     * Language of fixed replies: the language the request being answered was asked in, else the voice language, else
     * the system language.
     */
    private answerLanguage(): string {
        return this.requestOrigin.getStore()?.language || String(this.config.voiceLanguage || this.language || 'en');
    }

    /**
     * Speech recognition for an `ask` that carries a recording instead of text. `audio` is base64; `format` says what
     * it is: `wav` and `pcm` (16-bit mono, `sampleRate`, default 16 kHz) are read directly, anything else (`ogg` from
     * Telegram, mp3, m4a …) goes through ffmpeg. Uses the STT engine of the Voice tab, so voice must be enabled.
     */
    private async transcribeAsk(msg: AskMessage): Promise<{ text: string; sttMs: number; audioMs: number }> {
        if (!this.config.voiceEnabled) {
            throw new Error('speech recognition is off — enable voice on the Voice tab of the assistant');
        }
        const engines = await this.getSpeechEngines();
        if (!engines) {
            throw new Error('speech recognition is not configured — check the Voice tab of the assistant');
        }
        const data = Buffer.from(msg.audio || '', 'base64');
        const format = (msg.format || '').toLowerCase().replace(/^\./, '');
        let pcm: Buffer;
        let sampleRate: number;
        if (format === 'pcm') {
            pcm = data;
            sampleRate = Number(msg.sampleRate) || 16000;
        } else if (data.toString('latin1', 0, 4) === 'RIFF') {
            ({ pcm, sampleRate } = pcmFromResponse(data, ''));
        } else {
            ({ pcm, sampleRate } = await this.decodeAudioBufferToPcm(data, 16000));
        }
        const audioMs = Math.round((pcm.length / 2 / sampleRate) * 1000);
        const language = msg.language || engines.language;
        const start = Date.now();
        const text = (await engines.stt.transcribe(pcm, sampleRate, language, await this.buildSttHints())).trim();
        return { text, sttMs: Date.now() - start, audioMs };
    }

    /**
     * Message `transcribe` `{audio, format, sampleRate?, language?}` → `{text}`: only the text of a recording, with the
     * speech recognition of the Voice tab, without an answer. For callers that answer themselves, e.g. Mio of admin.
     */
    private async onTranscribe(obj: ioBroker.Message): Promise<void> {
        const caller = String(obj.from || '').replace(/^system\.adapter\./, '') || 'unknown';
        const request = readTranscribeRequest(obj.message);
        let result: { text: string } | { error: string };
        if ('error' in request) {
            result = request;
        } else if (!this.ready) {
            result = { error: 'agent not ready' };
        } else {
            try {
                const res = await this.transcribeAsk({ ...request, language: request.language || undefined });
                this.log.debug(
                    `Transcribed ${res.audioMs} ms of audio for ${caller} in ${res.sttMs} ms: ${res.text ? `"${res.text}"` : '(nothing)'}`,
                );
                result = { text: res.text };
            } catch (e) {
                this.log.warn(`Recording of ${caller} not recognised: ${(e as Error).message}`);
                result = { error: (e as Error).message };
            }
        }
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, result, obj.callback);
        }
    }

    /** Reply to a voice message in which speech recognition found nothing. */
    private nothingHeardText(): string {
        const lang = String(this.config.voiceLanguage || this.language || 'en');
        return lang === 'ru'
            ? `В голосовом сообщении я ничего не ${this.bySelf('ru', 'разобрала', 'разобрал')}.`
            : lang === 'de'
              ? 'In der Sprachnachricht habe ich nichts verstanden.'
              : "I couldn't make out anything in the voice message.";
    }

    /**
     * Answer a question. Tier 0: the built-in rule-based NLU handles simple device commands offline/free;
     * anything it can't resolve falls through to the LLM (Tier 2, and later the local model as Tier 1a).
     */
    /**
     * Answer a request, keyed by `source` for short-term conversation context (follow-ups). The context
     * is applied to the cloud LLM tier; every completed exchange (whichever tier answered) is recorded so
     * later turns have the full thread.
     */
    private answer(
        question: string,
        source = '',
        origin: JournalOrigin = {},
        attachments: Attachments = NO_ATTACHMENTS,
        /** The answer is read aloud although the request came by `ask` (dialog mode of the admin chat). */
        spoken = false,
        /** The instance that sent the `ask` and who asked there (for "schick mir …") */
        sender: { caller?: string; recipient?: string } = {},
    ): Promise<string> {
        if (!question.trim() && !attachments.video) {
            // Nothing to answer — and a model asked with nothing but the time context still costs a request.
            return Promise.resolve('');
        }
        const fromSatellite = VOICE_TRANSPORTS.has(origin.transport || '');
        const voice = fromSatellite || spoken;
        const satellite = fromSatellite ? this.knownSatelliteId(origin.satellite || source, origin.room || '') : '';
        // The journal shows "[picture] What is in this picture?", like the conversation history
        const shown = historyText(question, attachments.images.length, !!attachments.video);
        // A wake word with a language of its own: the question was recognised in that language
        const listenLanguage = origin.language || '';
        const configured = listenLanguage || String(this.config.voiceLanguage || this.language || 'en');
        // "скажи, сколько сейчас времени" on a German satellite: the time comes in Russian
        const language = questionLanguage(question, configured);
        // ESPHome says the purpose of the conversation (its follow-ups have no wake word); others only the wake word
        const purpose =
            origin.purpose ?? (origin.wakeWord ? wakeWordPurpose(this.wakeWordProfiles(), origin.wakeWord) : 'home');
        const freeTalk = purpose === 'chat';
        return this.requestOrigin.run(
            {
                source,
                room: origin.room || '',
                voice,
                satellite,
                attachments,
                language,
                listenLanguage,
                caller: sender.caller || '',
                recipient: sender.recipient || '',
                freeTalk,
                once: !!origin.once,
            },
            () =>
                this.journal
                    ? this.journal.run(shown, source, origin, () => {
                          this.traceSpeechInput(question, origin);
                          this.traceAttachments(attachments);
                          if (language !== configured) {
                              this.journal?.step({
                                  stage: 'request',
                                  title: `Question in '${language}', not '${configured}': fixed answers in '${language}'`,
                              });
                          }
                          if (freeTalk) {
                              this.journal?.step({
                                  stage: 'request',
                                  title: `${origin.transport ? 'Wake word for free questions' : "A free question (purpose 'chat')"}${origin.wakeWord ? ` ("${origin.wakeWord}")` : ''}: no commands of the house, a conversation of its own`,
                              });
                          }
                          if (origin.once) {
                              this.journal?.step({
                                  stage: 'request',
                                  title: 'A question on its own: without the earlier turns of the conversation',
                              });
                          }
                          return this.answerTracked(question, source);
                      })
                    : this.answerTracked(question, source),
        );
    }

    /** Pictures and video of the request at the head of its trace (sizes only, not the base64). */
    private traceAttachments({ images, video }: Attachments): void {
        if (!images.length && !video) {
            return;
        }
        const kb = (base64: string): number => Math.round((base64.length * 3) / 4 / 1024);
        const parts = [
            images.length ? `${images.length} picture(s), ${images.reduce((n, i) => n + kb(i.data), 0)} KB` : '',
            video ? `video ${videoLocation(video)}` : '',
        ].filter(Boolean);
        this.journal?.step({
            stage: 'request',
            title: `Attachments: ${parts.join(', ')}`,
            data: { images: images.map(i => ({ mimeType: i.mimeType, kb: kb(i.data) })), video: video || undefined },
        });
    }

    /** Speech recognition happened before the request: put it at the head of its trace. */
    private traceSpeechInput(question: string, origin: JournalOrigin): void {
        if (origin.sttMs === undefined) {
            return;
        }
        const cfg = this.config;
        const provider = cfg.sttProvider || 'openai';
        const audio = origin.audioMs !== undefined ? `, ${(origin.audioMs / 1000).toFixed(1)} s of audio` : '';
        // Each provider has its own model setting; ioBroker.voice has none here, its instance chooses
        const model =
            provider === 'openai'
                ? cfg.sttModel
                : provider === 'openrouter'
                  ? cfg.openrouterSttModel
                  : provider === 'vosk'
                    ? cfg.voskModel
                    : '';
        const instance = provider === 'parakeet' ? cfg.parakeetInstance || '' : '';
        this.journal?.step({
            stage: 'stt',
            title: `Speech recognition: ${instance ? `ioBroker.voice (${instance})` : provider}${audio}`,
            ms: origin.sttMs,
            data: {
                provider,
                instance: instance || undefined,
                fallback: cfg.sttFallback || undefined,
                model: (model || '').trim() || undefined,
                server: (provider === 'openai' && cfg.sttBaseUrl?.trim()) || undefined,
                // The language of the wake word (ESPHome) when it has one, else the voice language
                language: origin.language || cfg.voiceLanguage || this.language || '',
                audioMs: origin.audioMs,
                wakeWord: origin.wakeWord,
                vad: origin.vad,
                transcript: question,
            },
        });
    }

    private async answerTracked(question: string, source: string): Promise<string> {
        // A question on its own neither gets the earlier turns nor becomes one for the next question
        const useCtx = this.config.useConversationContext !== false && !this.requestOrigin.getStore()?.once;
        // A free conversation has its own thread: "and how old do they get?" belongs to it, not to the lights
        const thread = this.conversationKey(source);
        const history = useCtx ? this.context.get(thread) : [];
        if (history.length) {
            this.journal?.step({
                stage: 'context',
                title: `Conversation context: ${history.length} earlier turn(s) of '${thread}'`,
                data: history,
            });
        }
        const cloudOnly = this.cloudOnlyReason(question, source);
        const raw = await this.produceAnswer(question, history, source, cloudOnly);
        // The LLM signals "I'm waiting for the user's reply" by appending the [[LISTEN]] control marker
        // (see followUpHint). Strip it here so it's neither stored, shown nor spoken, and keep it per source:
        // two satellites answered at the same time must not hand each other their mic-on.
        const followUp = /\[\[LISTEN\]\]/i.test(raw);
        this.followUps.set(source, followUp);
        // A script conversation goes on while the cloud model asks back: the reply goes to it as well.
        if ((cloudOnly === 'script' || cloudOnly === 'scriptReply') && followUp) {
            this.scriptTopics.set(source, Date.now());
        } else {
            this.scriptTopics.delete(source);
        }
        if (followUp) {
            this.journal?.note({ followUp: true });
        }
        let result = raw.replace(/\s*\[\[(?:LISTEN|DONE)\]\]\s*/gi, ' ').trim();
        // The LLM answers a switch command that worked with [[DONE]] alone (see doneHint): a beep on the satellite
        // instead of a sentence. Where nothing can beep (chat, Telegram), a short word. With more text, that is said.
        let toned = false;
        if (!result && /\[\[DONE\]\]/i.test(raw)) {
            toned = await this.playConfirmationTone(source);
            if (!toned) {
                result = this.doneText();
            }
        }
        // An answer to a question in another language than the satellite's: its voice is told by this (an English
        // answer on a German satellite has the same letters, see LanguageTts)
        const language = this.answerLanguage();
        if (
            result &&
            baseLanguage(language) !== baseLanguage(String(this.config.voiceLanguage || this.language || 'en'))
        ) {
            this.answerLanguages.remember(result, language);
        }
        this.journal?.step({
            stage: 'answer',
            title: toned
                ? 'Confirmed with a tone instead of words'
                : result
                  ? `Answer: ${result.length} characters${followUp ? ', waits for a reply' : ''}`
                  : 'No spoken answer',
            data: { answer: result, raw: raw !== result ? raw : undefined, followUp, tone: toned || undefined },
        });
        if (useCtx && (result || toned)) {
            // The pictures are not sent again in later turns; a marker says there were some
            const { images, video } = this.attachments();
            this.context.add(thread, historyText(question, images.length, !!video), result || this.doneText());
        }
        return result;
    }

    /**
     * System-prompt instruction for `confirmWithTone`: a switch command that worked is answered with [[DONE]]
     * alone, which becomes a beep on the satellite. Empty when the option (or voice) is off.
     */
    private doneHint(): string {
        if (!this.config.confirmWithTone || !this.config.voiceEnabled) {
            return '';
        }
        const lang = String(this.config.voiceLanguage || this.language || 'en');
        if (lang === 'ru') {
            return 'Если запрос был только командой включить, выключить или установить устройства на значение и всё получилось, ответь только управляющим маркером [[DONE]] (вместо фразы прозвучит короткий сигнал). На вопросы, при ошибках или если нужно что-то сообщить, отвечай как обычно.';
        }
        if (lang === 'de') {
            return 'Wenn die Anfrage nur ein Befehl war, Geräte ein- oder auszuschalten oder auf einen Wert zu stellen, und alles geklappt hat, antworte ausschließlich mit dem Steuer-Marker [[DONE]] (statt eines Satzes ertönt ein kurzer Bestätigungston). Bei Fragen, bei Fehlern oder wenn du etwas mitteilen musst, antworte normal.';
        }
        return 'If the request was only a command to switch devices on or off or to set them to a value, and everything worked, answer with the control marker [[DONE]] alone (a short beep plays instead of a sentence). For questions, errors or when you have something to tell, answer normally.';
    }

    /**
     * System-prompt instruction to answer in the language of the question: the system prompt, the device names and
     * the time/weather lines are in the configured language, and the model followed them instead of the question.
     */
    private languageHint(): string {
        const lang = String(this.config.voiceLanguage || this.language || 'en');
        if (lang === 'ru') {
            return 'Всегда отвечай на том языке, на котором задан вопрос, даже если эти инструкции, имена устройств или данные на другом языке.';
        }
        if (lang === 'de') {
            return 'Antworte immer in der Sprache, in der die Frage gestellt wurde, auch wenn diese Anweisungen, die Gerätenamen oder die Daten in einer anderen Sprache sind.';
        }
        return 'Always answer in the language the question was asked in, even if these instructions, the device names or the data are in another language.';
    }

    /**
     * Gender of the voice per language (ISO code → gender): the column "gender" of the table "voice per language",
     * else what the voice tells ({@link detectVoiceGenders}). Empty without voice.
     */
    private voiceGenders(): Record<string, VoiceGender> {
        this.genders ??= this.config.voiceEnabled ? parseVoiceGenders(this.config.ttsVoices) : {};
        return { ...this.detectedGenders, ...this.genders };
    }

    /**
     * The gender of the voices, where the provider tells it (Azure, Polly) or the voice is known (OpenAI, Piper,
     * Gemini/ElevenLabs/HeyGen/Kokoro on OpenRouter): for the voice language and every language of the voice table and
     * of the wake words. A gender set in the table is not asked for. Once, in the background, at the start — the first
     * answers until then go without it.
     */
    private async detectVoiceGenders(): Promise<void> {
        const configured = parseVoiceGenders(this.config.ttsVoices);
        const languages = new Set([baseLanguage(String(this.config.voiceLanguage || this.language || 'en'))]);
        for (const row of this.config.ttsVoices || []) {
            languages.add(cellLanguage(row?.language));
        }
        for (const profile of this.wakeWordProfiles().values()) {
            languages.add(baseLanguage(profile.language));
        }
        const open = [...languages].filter(lang => lang && !configured[lang]);
        if (!open.length) {
            return;
        }
        let tts: TtsEngine;
        try {
            tts = await this.buildTtsEngine();
        } catch (e) {
            this.log.debug(`Voice gender not detected: ${(e as Error).message}`);
            return;
        }
        if (!tts.voiceGender) {
            return;
        }
        const found: string[] = [];
        const unknown: string[] = [];
        for (const lang of open) {
            let timer: NodeJS.Timeout | undefined;
            const gender = await Promise.race([
                tts.voiceGender(lang).catch(() => '' as const),
                new Promise<''>(resolve => (timer = setTimeout(() => resolve(''), VOICE_GENDER_TIMEOUT_MS))),
            ]);
            clearTimeout(timer);
            if (gender) {
                this.detectedGenders[lang] = gender;
                found.push(`${lang} ${gender}`);
            } else {
                unknown.push(lang);
            }
        }
        this.log.info(
            `Voice gender from the voices: ${found.join(', ') || 'none'}${unknown.length ? ` — not known for ${unknown.join(', ')}, the column "Voice gender" of the table "Voice per answer language" can tell it` : ''}.`,
        );
    }

    /**
     * Gender of the voice that speaks `lang`, '' when not set. The fixed Russian answers are female without one
     * (as they always were).
     */
    private voiceGender(lang: string): VoiceGender | '' {
        return this.voiceGenders()[baseLanguage(lang)] || '';
    }

    /** The female form of a fixed answer, or the male one for a male voice of `lang`. */
    private bySelf(lang: string, female: string, male: string): string {
        return this.voiceGender(lang) === 'male' ? male : female;
    }

    /**
     * System-prompt instruction to speak of itself in the gender of the voice (a female voice said «я сделал»). It
     * comes from the configuration and changes only with it, so the prompt cache holds.
     */
    private genderHint(): string {
        return voiceGenderHint(this.voiceGenders(), String(this.config.voiceLanguage || this.language || 'en'));
    }

    /** The table `wakeWordLanguages` (language and purpose per wake word), parsed once. */
    private wakeWordProfiles(): Map<string, WakeWordProfile> {
        this.wakeProfiles ??= parseWakeWordProfiles(this.config.wakeWordLanguages);
        return this.wakeProfiles;
    }

    /** Key of the conversation of `source`: a free conversation (wake word for free questions) has its own. */
    private conversationKey(source: string): string {
        return this.requestOrigin.getStore()?.freeTalk ? `${source || 'default'}-chat` : source;
    }

    /**
     * System prompt of a free conversation (wake word with the purpose `chat`): `freeTalkPrompt` of the settings, else
     * a built-in one — any topic from the model's own knowledge, spoken style, and no house: no tools, no device list.
     */
    private freeTalkPrompt(): string {
        const own = (this.config.freeTalkPrompt || '').trim();
        if (own) {
            return own;
        }
        // in the language of its wake word (Hey Bro → German on a Russian satellite), else the voice language
        const lang = baseLanguage(
            this.requestOrigin.getStore()?.listenLanguage || String(this.config.voiceLanguage || this.language || 'en'),
        );
        if (lang === 'ru') {
            // addressed in the gender of the Russian voice: «ты не уверен» made a female voice speak as a man
            const female = this.voiceGender('ru') === 'female';
            return `${female ? 'Ты дружелюбная собеседница' : 'Ты дружелюбный собеседник'}. Тебя можно спросить о чём угодно: природа, животные, история, наука, кулинария, техника, быт. Отвечай из своих знаний. Ответы читаются вслух: только сплошной текст, без Markdown, без списков и эмодзи, коротко и понятно. В этом разговоре ты не управляешь умным домом и не смотришь устройства; кто хочет что-то включить или узнать, что происходит дома, пусть скажет слово активации для дома. Если ты не ${female ? 'уверена' : 'уверен'} в факте, так и скажи.`;
        }
        if (lang === 'de') {
            return 'Du bist ein freundlicher Gesprächspartner. Man kann dich über alles fragen: Natur, Tiere, Geschichte, Wissenschaft, Kochen, Technik, Alltag. Antworte aus deinem Wissen. Deine Antworten werden vorgelesen: reiner Fließtext, kein Markdown, keine Aufzählungen, keine Emojis, kurz und verständlich. In diesem Gespräch steuerst du kein Smart Home und schaust keine Geräte nach; wer etwas schalten oder wissen will, was im Haus los ist, soll das Wake-Word für das Haus sagen. Bist du dir bei einer Tatsache nicht sicher, sag das.';
        }
        return 'You are a friendly conversation partner. People can ask you about anything: nature, animals, history, science, cooking, technology, everyday life. Answer from your own knowledge. Your answers are read aloud: plain running text, no Markdown, no lists, no emojis, short and clear. In this conversation you do not control the smart home and do not look at devices; whoever wants to switch something or know what is going on in the house should say the wake word for the house. When you are not sure about a fact, say so.';
    }

    /**
     * "Answer in Russian." after the question for the cloud tiers, when the question tells its language: a conversation
     * that ran in German so far kept answering in German despite the hint in the instructions.
     *
     * @param question the question as asked
     */
    private replyLanguageHint(question: string): string {
        const origin = this.requestOrigin.getStore();
        if (!origin?.language) {
            return '';
        }
        const configured = String(this.config.voiceLanguage || this.language || 'en');
        // only when the question tells its language: by its letters, by the wake word, or by its words
        const told = !!origin.listenLanguage || !!scriptLanguage(question) || origin.language !== configured;
        return told ? replyLanguageLine(origin.language) : '';
    }

    /**
     * "Speak of yourself in the feminine" after the question for the cloud tiers, in the language of the answer, when
     * its voice has a gender and the language marks it (ru «включила»): the hint in the instructions alone did not
     * hold — pi-agent answered «теперь включил» with a female Russian voice. Empty for German and English.
     */
    private replyGenderHint(): string {
        const lang = baseLanguage(this.answerLanguage());
        return selfGenderLine(lang, this.voiceGender(lang));
    }

    /**
     * Length instruction for a request that came in by voice: the answer is cut at `ttsMaxChars` before it is
     * spoken, so the model is asked to stay within it. Empty for text requests (chat, Telegram, scripts) and
     * when the limit is off.
     */
    private spokenLengthHint(): string {
        if (!this.config.voiceEnabled || !this.requestOrigin.getStore()?.voice) {
            return '';
        }
        const limit = parseTtsMaxChars(this.config.ttsMaxChars) ?? MAX_TTS_CHARS;
        return spokenLengthHint(limit, this.answerLanguage());
    }

    /** What [[DONE]] says where no beep can be played */
    private doneText(): string {
        const lang = this.answerLanguage();
        return lang === 'ru' ? 'Готово.' : lang === 'de' ? 'Erledigt.' : 'Done.';
    }

    /** Per source: whether its last {@link answer} asked the user something (LLM-signalled via [[LISTEN]]). */
    private readonly followUps = new Map<string, boolean>();

    /**
     * The language the answering tier reported for exactly this answer text (pi-agent ≥ 0.10.1 `language`). The
     * transports hand the TTS only the text, so the TTS looks the language up by it.
     */
    private reportedLanguage(text: string): string | undefined {
        return this.piAgent?.languageOf(text) || this.answerLanguages.languageOf(text) || undefined;
    }

    /** Answers given in the language of a question other than the configured one (see {@link answerTracked}). */
    private readonly answerLanguages = new AnswerLanguages();

    /** Per source: when the cloud model last asked back about a script (see {@link cloudOnlyReason}). */
    private readonly scriptTopics = new Map<string, number>();

    /**
     * Whether a request skips routines, YouTube, the rule NLU and the local model: when it is about a script, or answers
     * a question the cloud model asked about one. Writing or changing a script is work for the cloud model, and the
     * rules would read its details as commands of their own ("… that switches the kitchen light every hour" was answered
     * with the time). Without a cloud tier the local ones are all there is, so nothing is skipped.
     */
    private cloudOnlyReason(question: string, source: string): CloudOnly {
        if (!this.agent && !this.piAgent) {
            return null;
        }
        if (mentionsScript(question)) {
            return 'script';
        }
        const since = this.scriptTopics.get(source);
        if (since !== undefined && Date.now() - since < SCRIPT_TOPIC_MS) {
            return 'scriptReply';
        }
        // Rules and the local model are blind: the caption of a photo is about the photo, not a command
        return this.attachments().images.length ? 'image' : null;
    }

    /**
     * Should the satellite behind `source` re-open its mic after this reply? Primarily the LLM's own
     * [[LISTEN]] signal, with a question mark in the reply as the fallback (the NLU and the local tiers
     * cannot emit the marker, but they do ask "Meinst du Büro oder Wohnzimmer?").
     */
    private wantsFollowUp(source: string, answer: string): 'llm' | 'question' | null {
        if (!answer) {
            return null;
        }
        if (this.followUps.get(source)) {
            return 'llm';
        }
        return this.expectsFollowUp(answer) ? 'question' : null;
    }

    /** {@link wantsFollowUp} for a voice transport, logged, as the `listen` flag of the reply. */
    private followUpFor(source: string, answer: string): boolean {
        const why = this.wantsFollowUp(source, answer);
        if (why) {
            this.log.info(
                `→ mic-on to satellite '${source}' (${why === 'llm' ? 'LLM signalled a follow-up' : 'reply is a question'}).`,
            );
        }
        return !!why;
    }

    /**
     * System-prompt instruction letting the LLM explicitly signal a follow-up: append [[LISTEN]] when it
     * asks the user something and waits for an answer. More reliable than a "?" heuristic and lets a
     * satellite re-open its mic on the model's decision. Localized (de/en/ru).
     */
    private followUpHint(): string {
        const lang = String(this.config.voiceLanguage || this.language || 'en');
        if (lang === 'ru') {
            return 'Если твой ответ — это встречный вопрос и ты ждёшь ответа пользователя, добавь в самом конце управляющий маркер [[LISTEN]] (он удаляется и не произносится). Если ответа не требуется — не добавляй.';
        }
        if (lang === 'de') {
            return 'Wenn deine Antwort eine Rückfrage an den Nutzer ist und du auf dessen Antwort wartest, hänge ganz am Ende den Steuer-Marker [[LISTEN]] an (er wird entfernt und nicht vorgelesen). Wenn keine Antwort nötig ist, hänge ihn nicht an.';
        }
        return 'If your reply asks the user something and you are waiting for their answer, append the control marker [[LISTEN]] at the very end (it is removed and not spoken). If no answer is expected, do not append it.';
    }

    /**
     * Current date/time line, prepended to the user turn so the LLM has a clock — it has none otherwise and
     * cannot answer "what time/day is it?" or reason about relative times. Uses the host's local timezone and
     * a localized label (de/en/ru). Deliberately kept OUT of the (prompt-cached) system prompt: a per-request
     * timestamp there would bust the cache — incl. the large device list — on every single call.
     */
    private buildTimeContext(): string {
        const lang = String(this.config.voiceLanguage || this.language || 'en');
        const locale = lang === 'de' ? 'de-DE' : lang === 'ru' ? 'ru-RU' : 'en-GB';
        let tz = '';
        try {
            tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
        } catch {
            /* no ICU/timezone data — omit the zone name */
        }
        const formatted = new Intl.DateTimeFormat(locale, {
            weekday: 'long',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
        }).format(new Date());
        const label =
            lang === 'ru'
                ? 'Текущие дата и время'
                : lang === 'de'
                  ? 'Aktuelles Datum und Uhrzeit'
                  : 'Current date and time';
        return tz ? `${label}: ${formatted} (${tz}).` : `${label}: ${formatted}.`;
    }

    /**
     * Answer a time/date query from the rule-based NLU directly off the host clock — instant, offline, no
     * LLM. Localized (de/en/ru) spoken-style reply; uses the host's local timezone via {@link Intl}.
     */
    private executeTimeIntent(intent: NluIntent): string {
        const lang = this.answerLanguage();
        const locale = lang === 'de' ? 'de-DE' : lang === 'ru' ? 'ru-RU' : 'en-GB';
        const now = new Date();
        if (intent.action === 'dateQuery') {
            const date = new Intl.DateTimeFormat(locale, {
                weekday: 'long',
                day: 'numeric',
                month: 'long',
                year: 'numeric',
            }).format(now);
            const s = lang === 'ru' ? `Сегодня ${date}.` : lang === 'de' ? `Heute ist ${date}.` : `Today is ${date}.`;
            // The ru locale already ends the date with "г." — collapse the resulting ".." to a single period.
            return s.replace(/\.+$/, '.');
        }
        if (lang === 'de') {
            return `Es ist ${formatSpokenTime(now.getHours(), now.getMinutes(), lang)}.`;
        }
        const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(now);
        return lang === 'ru' ? `Сейчас ${time}.` : `It's ${time}.`;
    }

    /**
     * The tiers that answer without a model: routines, YouTube and the rule NLU. Null when none of them understood the
     * request.
     */
    private async answerLocally(question: string, source: string): Promise<string | null> {
        // A routine is a macro the user wrote down, so it wins over everything that interprets: the NLU
        // would find "Licht" in "Gute Nacht, Licht aus" and do half of it, and the LLM would cost a
        // round-trip for a decision that has already been made. A command inside a routine starts none: one
        // whose command contains its own phrase would never end.
        const inRoutine = !!this.requestOrigin.getStore()?.routine;
        const routine = inRoutine ? null : matchRoutine(question, this.routines);
        if (routine) {
            this.log.info(`Routine '${routine.name}' triggered (source='${source}').`);
            this.journal?.note({ tier: 'routine', detail: routine.name });
            this.journal?.step({ stage: 'routine', title: `Routine "${routine.name}" matched`, data: routine });
            const answer = await this.runRoutine(routine, source);
            // its commands noted the tiers that ran them; the request was answered by the routine
            this.journal?.note({ tier: 'routine', detail: routine.name });
            return answer;
        }
        if (this.routines.length && !inRoutine) {
            this.journal?.step({
                stage: 'routine',
                title: `No routine matched (${this.routines.length} configured)`,
                data: { phrases: this.routines.map(r => ({ name: r.name, phrases: r.phrases })) },
            });
        }
        // "Zeig Unterdeck": like a routine, also with the rule NLU switched off – only a name the 3D plan knows is
        // taken, so the decision is made already, and a model would take seconds to write the same state
        if (isShowRequest(question)) {
            const shown = await this.showIn3d(question, source);
            if (shown !== null) {
                return shown;
            }
        }
        // "Ruf Anna an", "Schick mir ein Bild der Haustür", "Zeige die Einfahrt auf dem Fernseher": the commands of
        // the shared catalog that other adapters offer (HELP.md); only names those adapters list are taken
        const quick = await this.quickCommand(question);
        if (quick !== null) {
            return quick;
        }
        // "Spiel Bohemian Rhapsody von Queen" before YouTube and the device NLU: a song on a Spotify device, or on
        // the TV when the sentence names one, says "auf YouTube" or there is no Spotify player. Music and YouTube
        // run also with the rule NLU switched off: they only act on the players of their tables, and pi-agent has no
        // tools for them.
        const music =
            this.musicPlayers.length || this.youtubePlayers.length
                ? parseMusicCommand(question, this.musicPlayers, this.youtubePlayers)
                : null;
        const musicService = music ? this.musicServiceFor(music) : null;
        // "spiel die Piano Guys" was only guessed: the YouTube parser, the device NLU and smart-text2command first
        const guessed = music?.guess && musicService === 'spotify' ? music : null;
        if (music && musicService && !music.guess) {
            const what = `${music.kind} "${music.query}"${music.artist ? ` by "${music.artist}"` : ''}`;
            this.log.info(`Music request understood locally: ${what} on ${musicService} (source='${source}').`);
            this.journal?.note({ tier: 'nlu', detail: `music ${musicService} ${music.kind}` });
            const start = Date.now();
            const res = await this.playMusicRequest(music, music.player, musicService);
            this.journal?.step({
                stage: 'music',
                title: `Music ${what}${music.player ? ` on "${music.player}"` : ''} (${musicService})`,
                ms: Date.now() - start,
                data: { parsed: music, result: res },
            });
            return res.text;
        }
        if (this.musicPlayers.length && !guessed) {
            this.journal?.step({ stage: 'music', title: 'Not a music command' });
        }
        // "Spiele den Kanal X ab" first: the device NLU would find the TV in "… auf dem Fernseher" and
        // answer with its power state.
        const yt = this.youtubePlayers.length ? parseYouTubeCommand(question, this.youtubePlayers) : null;
        if (yt) {
            this.log.info(`YouTube request understood locally: ${yt.kind} "${yt.query}" (source='${source}').`);
            this.journal?.note({ tier: 'nlu', detail: `youtube ${yt.kind}` });
            const start = Date.now();
            const res = await this.playYouTube(yt.query, yt.kind, yt.player);
            this.journal?.step({
                stage: 'youtube',
                title: `YouTube ${yt.kind} "${yt.query}"${yt.player ? ` on "${yt.player}"` : ''}`,
                ms: Date.now() - start,
                data: { parsed: yt, result: res },
            });
            return res.text;
        }
        if (this.youtubePlayers.length) {
            this.journal?.step({ stage: 'youtube', title: 'Not a YouTube command' });
        }
        // Tier 0: rule-based NLU (device commands) — fastest, offline, free.
        if (!this.config.useLocalNlu) {
            this.journal?.step({ stage: 'nlu', title: 'Rule-based NLU is switched off (useLocalNlu)' });
            return guessed ? this.playGuessedMusic(guessed, source) : null;
        }
        try {
            const handled = await this.tryLocalNlu(question, source);
            if (handled !== null) {
                this.log.info(`Answered by rule-based NLU (source='${source}').`);
                return handled;
            }
        } catch (e) {
            this.log.debug(`NLU skipped: ${(e as Error).message}`);
            this.journal?.step({
                stage: 'nlu',
                level: 'warn',
                title: `NLU gave up, the request goes on: ${(e as Error).message}`,
                data: errorInfo(e),
            });
        }
        // Device commands by smart-text2command: after the rules, which keep timers, alarms, time and weather
        if (this.smartT2c) {
            const start = Date.now();
            const outcome = await this.smartT2c.ask(question, source, baseLanguage(this.answerLanguage()));
            const t2c = await this.useSmartT2c(outcome, source, Date.now() - start, false);
            if (t2c !== null || !guessed) {
                return t2c;
            }
        }
        return guessed ? this.playGuessedMusic(guessed, source) : null;
    }

    /**
     * "Spiel die Piano Guys": no kind word, so only an artist, playlist, album or track named like it is played;
     * anything else ("spiel mit dem Hund") goes on to the next step.
     */
    private async playGuessedMusic(music: MusicCommand, source: string): Promise<string | null> {
        const start = Date.now();
        const req: MusicRequest = { ...music, strict: true };
        const res = await this.playMusicRequest(req, music.player, 'spotify');
        // taken only when something is named like it; a satellite without a player first has to show that it is music
        let taken = res.ok || typeof res.uri === 'string';
        if (!taken && res.reason === 'NO_PLAYER_HERE') {
            const probe = this.musicPlayers[0];
            try {
                taken =
                    (await searchMusic(req, (command, message) => this.askMusicOf(probe, command, message))).length > 0;
            } catch {
                taken = false;
            }
        }
        this.journal?.step({
            stage: 'music',
            title: taken
                ? `Music "${music.query}" (no kind word, found by name)`
                : `Not a music command: nothing is named "${music.query}"`,
            ms: Date.now() - start,
            data: { parsed: music, result: res },
        });
        if (!taken) {
            return null;
        }
        this.log.info(`Music request guessed locally: "${music.query}" (source='${source}').`);
        this.journal?.note({ tier: 'nlu', detail: 'music spotify auto' });
        return res.text;
    }

    /**
     * What smart-text2command answered, as the answer of the pipeline; null when it did not take the request (or the
     * reply to its question), which then goes on to the next tier. Its question ends with [[LISTEN]], so a satellite
     * opens the microphone for the answer, and the next utterance of the source goes to it first
     * (see {@link produceAnswer}).
     */
    private async useSmartT2c(outcome: T2cOutcome, source: string, ms: number, reply: boolean): Promise<string | null> {
        const instance = this.smartT2c?.instance || 'smart-text2command';
        if (outcome.kind === 'pass') {
            this.log.debug(
                `${instance} did not take ${reply ? 'the reply to its question' : 'the request'} (source='${source}'): ${outcome.reason}.`,
            );
            this.journal?.step({
                stage: 'smartT2c',
                title: reply
                    ? `${instance}: the reply does not answer its question (${outcome.reason}), it is a new request`
                    : `${instance}: not understood (${outcome.reason}), the request goes on`,
                ms,
                data: outcome.result,
            });
            return null;
        }
        const result = outcome.result;
        const intent = result.intent ? ` ${result.intent}` : '';
        this.journal?.note({ tier: 'smartT2c', detail: [instance, result.intent].filter(Boolean).join(' · ') });
        this.journal?.step({
            stage: 'smartT2c',
            title:
                outcome.kind === 'question'
                    ? `${instance} asks back${intent}: ${result.clarification?.key || '?'}`
                    : `${instance}: ${result.status}${intent}`,
            ms,
            data: result,
        });
        if (outcome.kind === 'question') {
            this.log.info(`${instance} asks back (source='${source}'): ${outcome.text}`);
            return `${outcome.text} [[LISTEN]]`;
        }
        this.log.info(`Answered by ${instance} (source='${source}').`);
        // A switch command it handed over needs no sentence, like one of the rules (see tryLocalNlu)
        if (outcome.control && this.config.confirmWithTone && (await this.playConfirmationTone(source))) {
            this.journal?.step({
                stage: 'smartT2c',
                title: 'Confirmed with a tone instead of words',
                data: { answer: outcome.text },
            });
            return '';
        }
        return outcome.text || this.doneText();
    }

    private async produceAnswer(
        question: string,
        history: ConversationTurn[],
        source = '',
        cloudOnly: CloudOnly = null,
    ): Promise<string> {
        this.log.debug(`answer: source='${source}', context=${history.length} turn(s)`);
        const { images, video } = this.attachments();
        if (!question.trim() && video) {
            // A video without a question: nothing looks at videos yet
            this.log.info(`Video from '${source}' (${videoLocation(video)}) not looked at: not supported yet.`);
            this.journal?.note({ tier: 'none' });
            this.journal?.step({ stage: 'none', title: 'A video without a question: videos are not looked at yet' });
            return videoNotSupportedText(this.answerLanguage());
        }
        // A ringing timer/alarm is silenced by a stop word ("stop"/"halt"/"aufhören"/…) — checked first so
        // it always wins over the normal pipeline while something is ringing.
        if (this.rings.length && isStopCommand(question)) {
            const n = this.stopRinging();
            this.log.info(`Ring stopped by voice (${n} session(s)).`);
            this.journal?.note({ tier: 'stop' });
            this.journal?.step({ stage: 'stop', title: `Stop word: silenced ${n} ringing timer/alarm(s)` });
            const lang = this.answerLanguage();
            return lang === 'ru' ? 'Хорошо.' : lang === 'de' ? 'Ok.' : 'Okay.';
        }
        // An open question from `askUser` claims the next utterance of that source as its answer — before
        // any tier sees it, because the NLU would read a bare "yes"/"the kitchen" as a command of its own.
        // We stay silent (empty reply): whoever asked decides what to say about the answer.
        if (this.pending.has(source)) {
            const asked = this.pending.question(source);
            if (this.pending.deliver(source, question)) {
                this.log.info(`Answer to "${asked}" from source '${source || 'any'}': ${question}`);
                this.journal?.note({ tier: 'askReply', detail: asked || undefined });
                this.journal?.step({
                    stage: 'askReply',
                    title: `Reply to the open question "${asked}"`,
                    data: { question: asked, reply: question },
                });
                return '';
            }
        }
        // "Dialogmodus an/aus": before the tiers, which would take it for a device ("Modus") or ask the cloud model
        const dialog = this.switchDialog(question, source);
        if (dialog !== null) {
            return dialog;
        }
        if (images.length && !this.agent && !this.piAgent) {
            this.log.info(`Pictures from '${source}' not looked at: no cloud model is configured.`);
            this.journal?.note({ tier: 'none' });
            this.journal?.step({
                stage: 'none',
                level: 'warn',
                title: 'Pictures came with the request, but no cloud model is configured to look at them',
            });
            return noVisionText(this.answerLanguage());
        }
        if (cloudOnly) {
            const why =
                cloudOnly === 'script'
                    ? 'it is about a script'
                    : cloudOnly === 'scriptReply'
                      ? 'it answers a question of the cloud model about a script'
                      : 'pictures came with it, only the cloud model can see them';
            this.log.info(`Routines, NLU and local LLM skipped (source='${source}'): ${why}.`);
            this.journal?.step({
                stage: 'nlu',
                title: `Routines, NLU and local LLM skipped: ${why}`,
                data: { reason: cloudOnly },
            });
            this.smartT2c?.forget(source);
        } else if (this.requestOrigin.getStore()?.freeTalk) {
            // "Hey Bro, wie alt können Katzen werden?": nothing of the house — routines, the rules and smart-t2c
            // would take "Katzen" for a device or "werden" for a command
            this.log.info(`Free question (source='${source}'): routines and commands of the house skipped.`);
            this.journal?.step({
                stage: 'nlu',
                title: 'Routines and commands of the house skipped: a free question',
                data: { reason: 'freeTalk' },
            });
        } else if (longTextWords(question)) {
            // A prompt of another adapter or a long letter is no command: the rules found "Seite 21_Alarm" in the
            // system summary of the admin's Mio and set an alarm for 2 o'clock
            const words = longTextWords(question);
            this.log.info(
                `Long text (source='${source}', ${words} words): routines and commands of the house skipped.`,
            );
            this.journal?.step({
                stage: 'nlu',
                title: `Routines and commands of the house skipped: ${words} words are no command`,
                data: { reason: 'long', words },
            });
            this.smartT2c?.forget(source);
        } else {
            // smart-text2command asked this source back ("Which room?"): the utterance is the answer — before the
            // routines and the rules, which would read "the kitchen" or "50 percent" as a request of its own
            if (this.smartT2c?.hasQuestion(source)) {
                const start = Date.now();
                const outcome = await this.smartT2c.reply(question, source);
                const replied = await this.useSmartT2c(outcome, source, Date.now() - start, true);
                if (replied !== null) {
                    return replied;
                }
            }
            const local = await this.answerLocally(question, source);
            if (local !== null) {
                return local;
            }
        }
        // Current weather from the configured adapter — prepended to the user turn of BOTH LLM tiers so
        // "how's the weather?" is answered from real data (the local model has no tools and would otherwise
        // invent a forecast; the cloud model saves a get_weather round-trip). Cached, see buildWeatherContext.
        const weather = [await this.buildWeatherContext(), await this.buildRainContext()].filter(Boolean).join('\n');
        // Tier 1a: local LLM — answers general questions offline; emits HANDOFF for anything needing tools.
        // With a cloud LLM it only goes first when asked to (`localLlmFirst`): on a Raspberry Pi a small model
        // needs 10–25 s, often only to hand off, and the cloud then starts from zero. By default it is the
        // fallback for when the cloud fails (see below).
        // Skipped inside an ongoing conversation (history present): the tool-free local model gets no history,
        // so it would answer a follow-up like "yes" context-free and swallow it — let the cloud LLM (which has
        // the thread and the tools) handle follow-ups instead. Without a cloud LLM there is nobody to hand
        // follow-ups to, so the local model takes them too.
        // A script request does not even fall back to it: a model without tools cannot write a script.
        const useLocal = !cloudOnly && !!(this.config.useLocalLlm && this.localLlm);
        const cloud = !!(this.agent || this.piAgent);
        const localFirst = useLocal && (!cloud || !!this.config.localLlmFirst);
        if (localFirst && (!history.length || !cloud)) {
            const ans = await this.askLocalLlm(question, weather, source);
            if (ans) {
                return ans;
            }
        } else if (localFirst) {
            this.log.debug('Local LLM skipped (follow-up in an ongoing conversation → cloud LLM).');
            this.journal?.step({
                stage: 'localLlm',
                title: 'Local LLM skipped: follow-up in an ongoing conversation goes to the cloud LLM',
            });
        } else if (useLocal) {
            this.journal?.step({
                stage: 'localLlm',
                title: 'Local LLM not asked first: it is the fallback for when the cloud LLM fails (localLlmFirst)',
            });
        }
        // Tier 2: cloud LLM with full tool access. Inject a compact device list into the system prompt so
        // the model can act without a first `list_devices` round-trip (kept cached via prompt caching).
        if (this.piAgent) {
            return this.askPiAgent(this.piAgent, question, weather, source, useLocal && !localFirst);
        }
        if (!this.agent) {
            // Provider "none": no tier further down. Say so instead of failing — over voice an error is
            // read out as a technical message.
            this.log.info(`No local tier could answer and no LLM provider is configured (source='${source}').`);
            this.journal?.note({ tier: 'none' });
            this.journal?.step({
                stage: 'none',
                level: 'warn',
                title: 'Nothing local understood the request and no LLM provider is configured',
            });
            return this.localOnlyFallback();
        }
        // A free conversation gets no device list and no tools: it has nothing to do with the house
        const freeTalk = !!this.requestOrigin.getStore()?.freeTalk;
        const ctx = freeTalk ? '' : await this.buildDeviceContext();
        const mem = this.buildMemoryContext();
        // Only ask the model to emit the follow-up marker when satellites can actually re-open the mic.
        const followUp = this.config.voiceEnabled ? this.followUpHint() : '';
        const done = freeTalk ? '' : this.doneHint();
        const style = freeTalk ? this.freeTalkPrompt() : this.config.systemPrompt || '';
        const gender = this.genderHint();
        const parts = [style, this.languageHint(), gender, followUp, done, mem, ctx].filter(Boolean);
        const sys = parts.length ? parts.join('\n\n') : undefined;
        this.log.info(
            `Cloud LLM [${this.agent.model || 'auto'}] (source='${source}', context=${history.length} turn(s)${mem ? ', memory' : ''}${weather ? ', weather' : ''}${this.presence?.configured ? ', presence' : ''}) — ${freeTalk ? 'free question, no tools…' : 'running tool loop…'}`,
        );
        // Prepend the current date/time (and the weather line, if a source is configured) to the user turn —
        // cache-safe, see buildTimeContext. The stored history keeps the untouched question. A spoken request
        // also gets the length limit, after the question: in the system prompt it would bust the prompt cache
        // every time voice and text requests alternate.
        const time = this.buildTimeContext();
        const lengthHint = this.spokenLengthHint();
        const genderLine = this.replyGenderHint();
        // The pictures themselves go along; only a video needs a word, the model gets nothing of it
        const questionForLlm = [
            time,
            weather,
            question,
            attachmentNote(0, !!video),
            this.replyLanguageHint(question),
            genderLine,
            lengthHint,
        ]
            .filter(Boolean)
            .join('\n\n');
        this.journal?.note({
            tier: 'cloud',
            detail: `${this.llm?.provider || this.config.provider || 'openai'} · ${this.agent.model || 'auto'}`,
        });
        // What went into the prompt, piece by piece. The device list is only counted: the model's opening
        // step carries the whole system prompt, and with it the list.
        const deviceLines = ctx ? ctx.split('\n').length - 1 : 0;
        this.journal?.step({
            stage: 'context',
            title: `Prompt: ${freeTalk ? 'free questions, no tools' : `${deviceLines} devices`}${mem ? ', memory' : ''}${weather ? ', weather' : ''}${followUp ? ', follow-up marker' : ''}${lengthHint ? ', length limit' : ''}`,
            data: {
                systemPrompt: style,
                freeTalk: freeTalk || undefined,
                genderHint: gender || undefined,
                genderLine: genderLine || undefined,
                followUpHint: followUp || undefined,
                doneHint: done || undefined,
                lengthHint: lengthHint || undefined,
                memory: mem || undefined,
                devices: deviceLines,
                time,
                weather: weather || undefined,
                images: images.length || undefined,
                video: video ? videoLocation(video) : undefined,
            },
        });
        try {
            return await this.agent.ask(questionForLlm, sys, history, images, !freeTalk);
        } catch (e) {
            // Offline, quota, outage: the local model is the fallback — unless it was already asked above.
            if (useLocal && !localFirst) {
                this.log.warn(`Cloud LLM failed (${(e as Error).message}) — asking the local LLM instead.`);
                this.journal?.step({
                    stage: 'localLlm',
                    level: 'warn',
                    title: `Cloud LLM failed (${(e as Error).message}) — asking the local LLM instead`,
                });
                const ans = await this.askLocalLlm(question, weather, source);
                if (ans) {
                    return ans;
                }
            }
            throw e;
        }
    }

    /**
     * Cloud tier through the adapter pi-agent: one pi-agent conversation per source. The style, the
     * follow-up marker, the memory and the device list are the instructions of that conversation (pi-agent
     * re-configures it only when they change); time, weather and presence change every turn and go in front
     * of the question. The history stays in pi-agent, so nothing of {@link ConversationStore} is sent.
     */
    private async askPiAgent(
        harness: PiAgentHarness,
        question: string,
        weather: string,
        source: string,
        localFallback: boolean,
    ): Promise<string> {
        const followUp = this.config.voiceEnabled ? this.followUpHint() : '';
        // A free conversation: its own pi-agent conversation, told to leave the house alone, without the device list.
        // pi-agent keeps its tools (they cannot be switched off per request), the instructions say not to use them.
        const freeTalk = !!this.requestOrigin.getStore()?.freeTalk;
        // The device list maps names to state ids, so pi-agent can act without searching first. It is the
        // first to go when the instructions get too long — pi-agent can still search.
        const { text: instructions, dropped } = freeTalk
            ? composeInstructions(
                  [this.freeTalkPrompt(), this.languageHint(), this.genderHint(), followUp, this.spokenLengthHint()],
                  [this.buildMemoryContext()],
              )
            : composeInstructions(
                  [
                      this.config.systemPrompt || '',
                      this.languageHint(),
                      this.genderHint(),
                      followUp,
                      this.doneHint(),
                      this.spokenLengthHint(),
                  ],
                  [this.buildMemoryContext(), await this.buildDeviceContext()],
              );
        if (dropped) {
            this.log.debug(`pi-agent: ${dropped} context block(s) left out, the instructions would be too long.`);
        }
        // An older pi-agent drops the pictures: the note at least tells the model that there were some
        const { images, video } = this.attachments();
        const text = [
            this.buildTimeContext(),
            weather,
            freeTalk ? '' : this.buildPresenceContext(),
            question,
            attachmentNote(images.length, !!video),
            this.replyLanguageHint(question),
            this.replyGenderHint(),
        ]
            .filter(Boolean)
            .join('\n\n');
        this.log.info(
            `Cloud tier ${harness.instance} (source='${source}') — asking pi-agent${freeTalk ? ' a free question' : ''}…`,
        );
        this.journal?.note({ tier: 'cloud', detail: harness.instance });
        try {
            // pi-agent asks its questions to confirm a write ("… Say yes or no.") in this language, not in the system
            // language: a satellite listening in Russian does not hear a German "Ja"
            const language =
                this.requestOrigin.getStore()?.listenLanguage ||
                String(this.config.voiceLanguage || this.language || '');
            // From a satellite: where pi-agent can speak later on its own (a reminder, the end of a background
            // task) — its `tts` state says it there.
            const satellite = this.requestOrigin.getStore()?.satellite || '';
            const tts = satellite ? `${this.namespace}.satellites.${satellite}.tts` : '';
            const answer = await harness.ask({
                text,
                conversation: this.conversationKey(source),
                instructions,
                language,
                images,
                satellite,
                tts,
                once: !!this.requestOrigin.getStore()?.once,
            });
            const spokenIn = harness.languageOf(answer);
            if (spokenIn) {
                // the voice of the satellite may not speak it: the TTS takes a voice of this language
                this.journal?.step({
                    stage: 'cloud',
                    title: `${harness.instance} answered in '${spokenIn}'`,
                    data: { language: spokenIn },
                });
            }
            return answer;
        } catch (e) {
            if (localFallback) {
                this.log.warn(`pi-agent failed (${(e as Error).message}) — asking the local LLM instead.`);
                const ans = await this.askLocalLlm(question, weather, source);
                if (ans) {
                    return ans;
                }
            }
            throw e;
        }
    }

    /**
     * Ask the local model, bounded by `localLlmTimeoutSec`. Returns its answer, or null when it handed off,
     * timed out or failed — the caller then goes on to the next tier.
     */
    private async askLocalLlm(question: string, weather: string, source: string): Promise<string | null> {
        if (!this.localLlm) {
            return null;
        }
        const timeoutMs = Math.max(1, Number(this.config.localLlmTimeoutSec) || LOCAL_LLM_TIMEOUT_SEC) * 1000;
        const name = this.localLlmName();
        // The local model has no tools: without these lines it would invent the weather and guess who is
        // at home.
        const facts = [weather, this.buildPresenceContext()].filter(Boolean).join('\n\n');
        const prompt = facts ? `${facts}\n\n${question}` : question;
        const busy = this.localLlm.running;
        const data = { model: name, timeoutMs, system: this.localLlm.systemPrompt(), prompt };
        const start = Date.now();
        try {
            const ans = await this.localLlm.ask(prompt, timeoutMs);
            const ms = Date.now() - start;
            this.recordLocalRun(busy ? 'busy' : ans && !isHandoff(ans) ? 'answered' : 'handoff', ms);
            if (ans && !isHandoff(ans)) {
                this.log.info(`Answered by local LLM (source='${source}').`);
                this.journal?.note({ tier: 'localLlm', detail: name });
                this.journal?.step({
                    stage: 'localLlm',
                    title: `Local LLM ${name}: answered`,
                    ms,
                    data: { ...data, answer: ans },
                });
                return ans;
            }
            this.log.debug('Local LLM handed off.');
            this.journal?.step({
                stage: 'localLlm',
                title: busy
                    ? `Local LLM ${name}: busy with another question → handed off`
                    : `Local LLM ${name}: handed off`,
                ms,
                data: { ...data, answer: ans },
            });
        } catch (e) {
            this.recordLocalRun(/timed out/i.test((e as Error).message) ? 'timeout' : 'error', Date.now() - start);
            this.log.info(`Local LLM gave no answer: ${(e as Error).message}`);
            this.journal?.step({
                stage: 'localLlm',
                level: 'warn',
                title: `Local LLM ${name}: ${(e as Error).message}`,
                ms: Date.now() - start,
                data: { ...data, error: errorInfo(e) },
            });
        }
        return null;
    }

    /** Reply when nothing local understood the request and there is no cloud LLM (provider "none"). */
    private localOnlyFallback(): string {
        const lang = this.answerLanguage();
        if (lang === 'ru') {
            return `Извини, этого я не ${this.bySelf('ru', 'поняла', 'понял')}. Без облачной языковой модели я понимаю только простые команды для устройств, таймеры и будильники.`;
        }
        if (lang === 'de') {
            return 'Das habe ich leider nicht verstanden. Ohne Cloud-Sprachmodell verstehe ich nur einfache Gerätebefehle, Timer und Wecker.';
        }
        return "Sorry, I didn't understand that. Without a cloud language model I only understand simple device commands, timers and alarms.";
    }

    /**
     * Compact device listing for the LLM system prompt: "Name (Room, type): stateId, …" per device,
     * so the model can call set_state/get_states directly without a `list_devices` round-trip. Honors
     * the read ACL (hides read-disabled devices) and reuses the cached NLU device model.
     */
    private async buildDeviceContext(): Promise<string> {
        let devices: NluDevice[];
        let otherNames: Map<string, string[]>;
        try {
            // the names of the voice language; those of the other languages follow ("Торшер / Stehlampe")
            const { model, others } = await this.namedModels(this.nameLanguages()[0]);
            devices = model.devices;
            otherNames = otherLanguageNames(model, others);
        } catch {
            return '';
        }
        const acl = this.config.deviceAcl || {};
        const lines: string[] = [];
        for (const d of devices) {
            const ids = [...new Set(Object.values(d.controls))];
            if (!ids.length) {
                continue;
            }
            if (acl[deviceKey(ids)]?.read === false) {
                continue; // hidden from the LLM
            }
            const room = d.room ? `${d.room}, ` : '';
            const names = [d.name, ...((d.key && otherNames.get(d.key)) || [])].join(' / ');
            lines.push(`- ${names} (${room}${d.type}): ${this.describeControls(d)}`);
        }
        const lang = String(this.config.voiceLanguage || this.language || 'en');
        lines.push(...this.satelliteVolumeLines(lang));
        if (!lines.length) {
            return '';
        }
        const header =
            lang === 'ru'
                ? 'Известные устройства — «имя (комната, тип): элемент stateId [вид]; …». Используй эти stateId напрямую с set_state/get_states; вызывай list_devices только если нужного устройства здесь нет. Если у устройства есть выключатель [on/off] и уровень [number], то «включи» — это выключатель = true (уровень — только если его назвали): один уровень устройство не включает.'
                : lang === 'de'
                  ? 'Bekannte Geräte — "Name (Raum, Typ): Element stateId [Art]; …". Nutze diese stateIds direkt mit set_state/get_states; rufe list_devices nur, wenn ein Gerät hier fehlt. Hat ein Gerät einen Schalter [on/off] und einen Level [number], heißt "einschalten" Schalter = true (den Level nur, wenn er genannt wurde): der Level allein schaltet das Gerät nicht ein.'
                  : 'Known devices — "name (room, type): element stateId [kind]; …". Use these stateIds directly with set_state/get_states; only call list_devices if a needed device is missing here. If a device has a switch [on/off] and a level [number], "turn on" means switch = true (the level only if one was asked for): the level alone does not switch the device on.';
        return `${header}\n${lines.join('\n')}`;
    }

    /**
     * The controls of a device for the LLM: element, state id and what it is. A bare list of ids did not tell the
     * level from the switch next to it, and the model set only the level of a light, so it stayed off.
     */
    private describeControls(d: NluDevice): string {
        const seen = new Set<string>();
        const parts: string[] = [];
        for (const [key, id] of Object.entries(d.controls)) {
            if (seen.has(id)) {
                continue;
            }
            seen.add(id);
            const kind =
                d.writable[key] === false
                    ? 'read-only'
                    : d.types[key] === 'boolean'
                      ? 'on/off'
                      : d.types[key] === 'number'
                        ? 'number'
                        : '';
            parts.push(kind ? `${key} ${id} [${kind}]` : `${key} ${id}`);
        }
        return parts.join('; ');
    }

    /**
     * The playback volume of every voice satellite as a line of the device list. Without it, "Lautstärke auf 50
     * Prozent" that the rules miss reaches the LLM (or pi-agent) with only the media devices of the room in view, and
     * the model turns those up instead of the speaker that heard the request. The scales differ per transport.
     */
    private satelliteVolumeLines(lang: string): string[] {
        const label = (satId: string): string =>
            lang === 'ru'
                ? `Громкость голосового спутника ${satId}`
                : lang === 'de'
                  ? `Lautstärke des Sprachsatelliten ${satId}`
                  : `Volume of the voice satellite ${satId}`;
        const lines: string[] = [];
        const seen = new Set<string>();
        for (const [satId, instance] of this.nativeSatFrom) {
            seen.add(satId);
            lines.push(`- ${label(satId)} (${satId}, level.volume 0-100): ${instance}.volume`);
        }
        for (const [satId, device] of this.satDeviceById) {
            if (seen.has(satId)) {
                continue;
            }
            const player = this.esphome?.entities(device).find(e => e.kind === 'mediaPlayer');
            if (player) {
                seen.add(satId);
                const id = `${this.namespace}.satellites.${satId}.controls.${player.objectId}.volume`;
                lines.push(`- ${label(satId)} (${satId}, level.volume 0-1): ${id}`);
            }
        }
        for (const satId of this.satVolumeEnsured) {
            if (!seen.has(satId)) {
                lines.push(
                    `- ${label(satId)} (${satId}, level.volume 0-100): ${this.namespace}.satellites.${satId}.volume`,
                );
            }
        }
        return lines;
    }

    /**
     * List a port we listen on in the host's used-resources registry (js-controller ≥ 8), so the admin shows it
     * as occupied when someone configures another instance. `common.declareUsedResources` is set because the
     * controller would otherwise derive a TCP port from `native.port` — ours is the UDP satellite port and is
     * usually not open at all. Nothing to free on shutdown: the host unblocks our entries when the process exits
     * and drops them on the next start. Best effort — the registry is a hint, it must never keep a server down.
     */
    private declarePort(type: 'tcpPort' | 'udpPort', port: number, bind: string, family?: 4 | 6): void {
        const api = this as unknown as {
            supportsFeature(feature: string): boolean;
            registerUsedResource?(
                type: 'tcpPort' | 'udpPort',
                data: { port: number; bind?: string; family?: 4 | 6 },
            ): Promise<void>;
        };
        if (!api.registerUsedResource || !api.supportsFeature('CONTROLLER_USED_RESOURCES')) {
            return;
        }
        // A wildcard bind is left out: "not named" means every address, which is what 0.0.0.0/:: occupies.
        const data: { port: number; bind?: string; family?: 4 | 6 } = { port };
        if (bind && bind !== '0.0.0.0' && bind !== '::') {
            data.bind = bind;
        }
        if (family) {
            data.family = family;
        }
        api.registerUsedResource(type, data).catch(e =>
            this.log.debug(`could not register ${type} ${port}: ${(e as Error).message}`),
        );
    }

    /**
     * Open the conversation journal (shown in the admin chat). Every new or finished entry is mirrored to
     * `journal.last` as JSON — the chat subscribes to it, which is what makes the view live.
     */
    private async setupJournal(): Promise<void> {
        const hours = Math.max(0, Math.min(168, Number(this.config.journalHours ?? 24) || 0));
        const file = path.join(this.instanceDataDir(), 'journal.json');
        // Also in io-package `instanceObjects`; created here for instances that predate it.
        await this.setObjectNotExistsAsync('journal', {
            type: 'channel',
            common: { name: 'Conversation journal' },
            native: {},
        });
        await this.setObjectNotExistsAsync('journal.last', {
            type: 'state',
            common: {
                name: 'Latest journal entry (JSON; written when a request starts and when it is answered)',
                type: 'string',
                role: 'json',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        this.journal = new Journal({
            hours,
            file,
            log: this.log,
            onChange: entry => {
                this.setStateAsync('journal.last', { val: JSON.stringify(entry), ack: true }).catch(() => {});
            },
        });
        if (hours) {
            await this.journal.load();
        } else {
            // Switched off: do not keep what was recorded while it was on.
            await fs.promises.rm(file, { force: true }).catch(() => {});
            await fs.promises.rm(traceDirFor(file), { recursive: true, force: true }).catch(() => {});
        }
    }

    /**
     * Wrap the MCP connection so every state the pipeline reads or writes lands in the journal entry — and a
     * call the NLU makes directly, with its result, in the request's trace.
     */
    private journalMcp(mcp: InProcessMcp): InProcessMcp {
        return {
            listTools: () => mcp.listTools(),
            callTool: (name, args) =>
                this.journal
                    ? this.journal.stateCall(name, args, () => mcp.callTool(name, args))
                    : mcp.callTool(name, args),
            close: () => mcp.close(),
        };
    }

    /** Wrap an LLM tool so its calls (arguments, result, duration) land in the journal entry and its trace. */
    private journalTool(tool: Tool): Tool {
        return {
            ...tool,
            run: args => (this.journal ? this.journal.toolCall(tool.name, args, () => tool.run(args)) : tool.run(args)),
        };
    }

    /** Short name of the local model for the journal ("Qwen2.5 1.5B (Q4_K_M)"). */
    private localLlmName(): string {
        return modelDisplayName(this.activeLocalModel().file);
    }

    /**
     * The local model to load: the one picked in the "Local models" tab, else the file of the legacy
     * `localLlmModelUrl` (or the built-in default) — that is where older versions stored it.
     */
    private activeLocalModel(): { file: string; url: string } {
        const chosen = (this.config.localLlmModel || '').trim();
        if (chosen) {
            return { file: chosen, url: presetForFile(chosen)?.url || '' };
        }
        const url = normalizeModelUrl(this.config.localLlmModelUrl || '') || DEFAULT_LOCAL_MODEL_URL;
        return { file: modelFileName(url) || 'model.gguf', url };
    }

    /** Directory of the local models (configured or `<data dir>/models`). */
    private localModelDir(override?: unknown): string {
        const dir = typeof override === 'string' ? override : this.config.localLlmModelDir || '';
        return (this.models || new ModelManager(this.instanceDataDir(), this.log)).resolveDir(dir);
    }

    /** Writable per-instance data dir via the adapter-core function (with a fallback for old runtimes). */
    private instanceDataDir(): string {
        try {
            return getAbsoluteInstanceDataDir(this);
        } catch {
            return path.join(getAbsoluteDefaultDataDir(), this.namespace);
        }
    }

    /** Create the `localLlm.status`/`localLlm.progress` states (once) for the GUI progress display. */
    private async ensureLocalLlmStates(): Promise<void> {
        await this.setObjectNotExistsAsync('localLlm', {
            type: 'channel',
            common: { name: 'Local LLM' },
            native: {},
        });
        await this.setObjectNotExistsAsync('localLlm.status', {
            type: 'state',
            common: {
                name: 'Local LLM status',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: 'idle',
            },
            native: {},
        });
        await this.setObjectNotExistsAsync('localLlm.model', {
            type: 'state',
            common: {
                name: 'Active local model',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.setObjectNotExistsAsync('localLlm.progress', {
            type: 'state',
            common: {
                name: 'Local LLM download progress',
                type: 'number',
                role: 'value',
                unit: '%',
                min: 0,
                max: 100,
                read: true,
                write: false,
                def: 0,
            },
            native: {},
        });
    }

    /** Update the local-LLM status (and optionally the download percent) states. */
    private setLlmStatus(status: string, progress?: number): void {
        this.setStateAsync('localLlm.status', { val: status, ack: true }).catch(() => {});
        if (progress !== undefined) {
            this.setStateAsync('localLlm.progress', { val: progress, ack: true }).catch(() => {});
        }
    }

    /** Parse a `download NN%` line into the progress state (throttled to whole-percent changes; no log spam). */
    private onLocalLlmProgress(line: string): void {
        const m = /download\s+(\d+)%/i.exec(line);
        if (m) {
            const pct = parseInt(m[1], 10);
            if (pct !== this.lastLlmPct) {
                this.lastLlmPct = pct;
                this.setLlmStatus('downloading', pct);
                if (pct % 25 === 0) {
                    this.log.debug(`local model download ${pct}%`);
                }
            }
            return;
        }
        this.log.debug(`local-llm: ${line}`);
    }

    /**
     * Lazily load the local LLM (Tier 1a) when enabled + installed. Downloads the active model first when
     * it is missing and its source is known (preset, `models.json`, legacy URL). Runs in the background —
     * the download can take a while — so callers should not await it on the hot path.
     */
    private async ensureLocalLlm(): Promise<void> {
        if (this.localLlm) {
            this.setLlmStatus('ready', 100); // already loaded (e.g. warmed up at start) — reflect that
            return;
        }
        if (this.localLlmLoading) {
            return this.localLlmLoading; // a load is in flight; it manages the status itself
        }
        const dataDir = this.instanceDataDir();
        await this.ensureLocalLlmStates();
        if (!isLocalLlmInstalled(dataDir)) {
            this.setLlmStatus('not installed');
            this.log.info(
                'Local LLM is enabled but not installed yet — click "Install local model" in the adapter settings.',
            );
            return;
        }
        const models = this.models || (this.models = new ModelManager(dataDir, this.log));
        let dir: string;
        try {
            dir = this.localModelDir();
        } catch (e) {
            this.setLlmStatus('error');
            this.log.warn(`Local LLM: ${(e as Error).message}`);
            return;
        }
        const active = this.activeLocalModel();
        const modelPath = models.modelPath(dir, active.file);
        const preset = presetForFile(active.file);
        this.setStateAsync('localLlm.model', { val: modelDisplayName(active.file), ack: true }).catch(() => {});

        this.lastLlmPct = -1;
        this.localLlmLoading = (async () => {
            if (!fs.existsSync(modelPath)) {
                const known = (await models.list(dir)).find(m => m.file === active.file);
                const url = active.url || known?.url || '';
                if (!url) {
                    throw new Error(
                        `model ${active.file} is not in ${dir} — download it in the "Local models" tab or pick another one`,
                    );
                }
                this.setLlmStatus('downloading', 0);
                await this.downloadLocalModel(url, dir);
            }
            this.setLlmStatus('loading');
            const llm = new LocalLlm({
                dataDir,
                modelPath,
                systemPrompt: this.config.systemPrompt || '',
                maxTokens: Math.min(this.config.maxTokens || LOCAL_LLM_MAX_TOKENS, LOCAL_LLM_MAX_TOKENS),
                noThoughts: !!preset?.thinking || /qwen3/i.test(active.file),
                log: this.log,
            });
            await llm.load();
            await models.recordLoad(active.file, llm.loadMs);
            this.localLlm = llm;
            this.setLlmStatus('ready', 100);
            this.log.info(`Local model ${modelDisplayName(active.file)} ready.`);
        })()
            .catch(e => {
                this.setLlmStatus('error');
                this.log.warn(`Local LLM load failed: ${(e as Error).message}`);
            })
            .finally(() => {
                this.localLlmLoading = null;
            });
        return this.localLlmLoading;
    }

    /** Downloads a model through the manager and resolves when it is on disk (progress → `localLlm.*`). */
    private downloadLocalModel(url: string, dir: string): Promise<void> {
        return new Promise((resolve, reject) => {
            this.models!.startDownload(
                url,
                dir,
                (_file, error) => (error ? reject(error) : resolve()),
                info => {
                    if (info.total) {
                        this.onLocalLlmProgress(`download ${Math.round((100 * info.received) / info.total)}%`);
                    }
                },
            ).catch(reject);
        });
    }

    /**
     * sendTo commands of the "Local models" tab. `dir` in a message is the directory from the (maybe unsaved)
     * form, so the list follows the field before saving. Returns false for other commands.
     */
    private async handleLocalModelMessage(obj: ioBroker.Message): Promise<boolean> {
        const cmds = [
            'getLocalModels',
            'listLocalModels',
            'addLocalModel',
            'cancelLocalModelDownload',
            'deleteLocalModel',
            'resetLocalModelStats',
            'benchmarkLocalModel',
        ];
        if (!cmds.includes(obj.command)) {
            return false;
        }
        const reply = (result: unknown): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result as any, obj.callback);
            }
        };
        const msg = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as Record<string, any>;
        const models = this.models || (this.models = new ModelManager(this.instanceDataDir(), this.log));
        try {
            const dir = this.localModelDir(msg.dir);
            const active = (typeof msg.active === 'string' && msg.active) || this.activeLocalModel().file;
            switch (obj.command) {
                case 'getLocalModels': {
                    // selectSendTo of the "Active model" field
                    const list = await models.list(dir);
                    const options = list.map(m => ({
                        label: `${m.name}, ${formatBytes(m.sizeBytes)}`,
                        value: m.file,
                    }));
                    const chosen = (this.config.localLlmModel || '').trim();
                    if (chosen && !list.some(m => m.file === chosen)) {
                        options.push({ label: `${modelDisplayName(chosen)}: not downloaded`, value: chosen });
                    }
                    reply(options);
                    break;
                }
                case 'listLocalModels': {
                    const list = await models.list(dir);
                    reply({
                        dir,
                        active,
                        loaded: this.localLlm ? this.activeLocalModel().file : '',
                        engineInstalled: isLocalLlmInstalled(this.instanceDataDir()),
                        models: list,
                        totalBytes: list.reduce((sum, m) => sum + m.sizeBytes, 0),
                        disk: await models.disk(dir),
                        downloads: models.listDownloads(),
                        presets: MODEL_PRESETS,
                        benchmarkRunning: this.benchmarkRunning,
                        language: this.config.voiceLanguage || this.language || 'en',
                    });
                    break;
                }
                case 'addLocalModel': {
                    const preset = MODEL_PRESETS.find(p => p.id === msg.preset);
                    const url = preset ? preset.url : String(msg.url || '');
                    const info: DownloadInfo = await models.startDownload(url, dir);
                    reply({ result: info });
                    break;
                }
                case 'cancelLocalModelDownload':
                    reply({ result: models.cancelDownload(String(msg.file || '')) });
                    break;
                case 'deleteLocalModel':
                    // the saved active model and the one picked in the unsaved form are both protected
                    if (msg.file === this.activeLocalModel().file && this.localLlm) {
                        throw new Error('the model is loaded; select another model and save first');
                    }
                    await models.delete(dir, String(msg.file || ''), active);
                    reply({ result: true });
                    break;
                case 'resetLocalModelStats':
                    await models.resetStats(msg.file ? String(msg.file) : undefined);
                    reply({ result: true });
                    break;
                case 'benchmarkLocalModel':
                    reply({ result: await this.benchmarkLocalModel() });
                    break;
            }
        } catch (e) {
            reply({ error: (e as Error).message });
        }
        return true;
    }

    /**
     * Runs the benchmark (home questions → hand-off, facts → right answer) on the loaded model. Only the
     * loaded one: a second model next to it would need its RAM twice — on a Raspberry Pi that is too much.
     */
    private async benchmarkLocalModel(): Promise<unknown> {
        const llm = this.localLlm;
        if (!llm) {
            throw new Error('no local model is loaded');
        }
        if (this.benchmarkRunning) {
            throw new Error('a benchmark is already running');
        }
        this.benchmarkRunning = true;
        const file = this.activeLocalModel().file;
        const timeoutMs = Math.max(1, Number(this.config.localLlmTimeoutSec) || LOCAL_LLM_TIMEOUT_SEC) * 1000;
        const cases = benchmarkCases(this.config.voiceLanguage || this.language || 'en');
        this.log.info(`Benchmark of local model ${modelDisplayName(file)}: ${cases.length} questions`);
        try {
            const result = await runBenchmark(
                cases,
                async question => {
                    // wait while a real question is answered — the benchmark must not take its place
                    for (let i = 0; i < 600 && llm.running; i++) {
                        await new Promise(r => setTimeout(r, 100));
                    }
                    const answer = await llm.ask(question, timeoutMs);
                    const run = llm.lastRun;
                    return {
                        answer,
                        ms: run?.ms ?? 0,
                        tokens: run?.tokens,
                        genMs: run?.genMs,
                        firstTokenMs: run?.firstTokenMs,
                    };
                },
                (done, total) => this.setLlmStatus('benchmark', Math.round((100 * done) / total)),
            );
            await this.models!.recordBenchmark(file, result);
            this.log.info(
                `Benchmark of local model ${modelDisplayName(file)}: ${result.correct}/${result.cases} correct, ` +
                    `${result.tokensPerSec} tokens/s, ${result.avgMs} ms per answer`,
            );
            return result;
        } finally {
            this.benchmarkRunning = false;
            this.setLlmStatus(this.localLlm ? 'ready' : 'error', 100);
        }
    }

    /** Adds one question to the statistics of the active model. */
    private recordLocalRun(outcome: RunOutcome, ms: number): void {
        const run = outcome === 'answered' || outcome === 'handoff' ? this.localLlm?.lastRun : null;
        void this.models?.recordRun(this.activeLocalModel().file, {
            outcome,
            ms,
            tokens: run?.tokens,
            genMs: run?.genMs,
            firstTokenMs: run?.firstTokenMs,
            promptTokens: run?.promptTokens,
        });
    }

    /**
     * Run the rule-based NLU; returns a response string if it produced executable intents, else null.
     * A combined command ("Schalte A an und setze B auf 30 %", "Schalte A und B an") yields several
     * intents: they are all checked up front and only then executed in order, so an utterance is never
     * half-executed here and then handed to the LLM, which would repeat the parts already done.
     */
    private async tryLocalNlu(question: string, source = ''): Promise<string | null> {
        if (!this.mcp) {
            return null;
        }
        // Timer intents match device-independently (parse() checks them first), so build the NLU even
        // when no devices are known and always try timers before bailing out.
        const start = Date.now();
        // Names in the language of the request; those of the other languages ("Stehlampe" for «Торшер») are synonyms.
        // With smart-text2command no devices: see roomsOnlyModel.
        const { language: names, model, others } = this.smartT2c ? this.roomsOnlyModel() : await this.namedModels();
        const { rooms, devices } = model;
        const aliases = [...this.getNluAliases(names), ...otherLanguageAliases(model, others)];
        const intents = new Nlu(rooms, devices, aliases, {
            weather: !!(this.config.weatherInstance || '').trim(),
            rainSensor: !!(this.config.rainSensor || '').trim(),
        }).parseAll(question);
        // With smart-text2command the rules keep only timers, alarms, time, weather and volume. A device command goes
        // to it as a whole, also as a part of a combined one (half of it here and the rest there would be guesswork).
        if (this.smartT2c && intents.some(i => !ASSISTANT_ACTIONS.has(i.action))) {
            this.journal?.step({
                stage: 'nlu',
                title: `NLU: ${intents.map(i => i.action).join(' + ')} — device commands are left to ${this.smartT2c.instance}`,
                ms: Date.now() - start,
                data: { intents },
            });
            return null;
        }
        const blockers = intents.map(i => this.nluBlocker(i, devices.length));
        this.journal?.step({
            stage: 'nlu',
            title: !intents.length
                ? `NLU: nothing recognised (${devices.length} devices, ${rooms.length} rooms known)`
                : blockers.some(Boolean)
                  ? `NLU: ${intents.map(i => i.action).join(' + ')} — cannot run here: ${blockers.filter(Boolean).join('; ')}`
                  : `NLU: ${intents.map(describeIntent).join(' + ')}`,
            level: intents.length && blockers.some(Boolean) ? 'warn' : undefined,
            ms: Date.now() - start,
            data: {
                devices: devices.length,
                rooms,
                aliases: aliases.length ? aliases : undefined,
                intents: intents.map((intent, i) => ({ ...intent, blockedBecause: blockers[i] || undefined })),
            },
        });
        if (!intents.length || blockers.some(Boolean)) {
            return null; // nothing matched, or one part cannot run here → let the LLM answer the whole thing
        }
        this.journal?.note({ tier: 'nlu', detail: intents.map(i => i.action).join(' + ') });
        const answers: string[] = [];
        let failed = false;
        for (const intent of intents) {
            const started = Date.now();
            try {
                const answer = await this.executeNluIntent(intent, source);
                answers.push(answer);
                this.journal?.step({
                    stage: 'nlu',
                    title: `Executed ${describeIntent(intent)}`,
                    ms: Date.now() - started,
                    data: { answer },
                });
            } catch (e) {
                failed = true;
                this.journal?.step({
                    stage: 'nlu',
                    level: 'error',
                    title: `${describeIntent(intent)} failed: ${(e as Error).message}${answers.length ? '' : ' → the LLM takes over'}`,
                    ms: Date.now() - started,
                    data: errorInfo(e),
                });
                // Nothing executed yet → hand the whole utterance to the LLM. Afterwards a state has already
                // been written and the LLM would repeat it, so report the failed part instead of bailing out.
                if (!answers.length) {
                    throw e;
                }
                this.log.warn(`NLU intent '${intent.action}' failed: ${(e as Error).message}`);
                answers.push(this.nluFailureText(intent));
            }
        }
        if (intents.length > 1) {
            this.log.debug(`NLU handled a combined command (${intents.length} parts).`);
        }
        const answer = answers.filter(Boolean).join(' ');
        // A switch command that worked needs no sentence: a beep says the same thing a second earlier.
        // Only for voice (a chat reads its answer), only for control intents (a query's answer IS the
        // information), and only when nothing failed (an error has to be spoken).
        if (
            this.config.confirmWithTone &&
            answer &&
            !failed &&
            // a command for later says when it will run — a beep would hide that
            intents.every(i => CONTROL_ACTIONS.has(i.action) && !isDeferred(i)) &&
            (await this.playConfirmationTone(source))
        ) {
            this.log.debug(`NLU confirmed with a tone instead of "${answer}".`);
            this.journal?.step({ stage: 'nlu', title: 'Confirmed with a tone instead of words', data: { answer } });
            return '';
        }
        return answer;
    }

    /**
     * Why this intent cannot run locally ('' = it can). Checked for **every** part of a combined command
     * before anything is executed: a missing manager, no known devices or disabled writes send the whole
     * utterance to the LLM (which can explain why) instead of silently doing nothing — or only half of it.
     */
    private nluBlocker(intent: NluIntent, deviceCount: number): string {
        switch (intent.action) {
            case 'timerSet':
            case 'timerQuery':
            case 'timerCancel':
                return this.timers ? '' : 'timers are not running';
            case 'alarmSet':
            case 'alarmQuery':
            case 'alarmCancel':
                return this.alarms ? '' : 'alarms are not running';
            case 'timeQuery':
            case 'dateQuery':
                return '';
            case 'weatherQuery':
                if (intent.rain) {
                    return '';
                }
                return (this.config.weatherInstance || '').trim() ? '' : 'no weather instance configured';
            case 'volumeSet':
                return this.voice || this.esphome || this.nativeSatFrom.size ? '' : 'no satellites';
            default:
                // Device intents; writes additionally require the coarse "allow control" toggle.
                if (!deviceCount) {
                    return 'no devices known';
                }
                if (isDeferred(intent) && !(this.config.calendarInstance || '').trim()) {
                    return 'a command for later needs a calendar (fullcalendar) instance in the settings';
                }
                return ['on', 'off', 'level', 'color'].includes(intent.action) && !this.config.allowWriteStates
                    ? 'writing states is not allowed (allowWriteStates)'
                    : '';
        }
    }

    /** Execute one intent that {@link nluBlocker} accepted, and return its spoken answer. */
    private async executeNluIntent(intent: NluIntent, source: string): Promise<string> {
        switch (intent.action) {
            case 'timerSet':
            case 'timerQuery':
            case 'timerCancel':
                return this.executeTimerIntent(intent, source);
            case 'alarmSet':
            case 'alarmQuery':
            case 'alarmCancel':
                return this.executeAlarmIntent(intent, source);
            case 'timeQuery':
            case 'dateQuery':
                return this.executeTimeIntent(intent);
            case 'weatherQuery':
                return this.executeWeatherIntent(intent);
            case 'volumeSet':
                return this.executeVolumeIntent(intent, source);
            default:
                return isDeferred(intent) ? this.executeDeferredIntent(intent) : this.executeIntent(intent);
        }
    }

    /**
     * Send a message to the calendar instance (fullcalendar). Its answer `{error}` becomes an exception.
     *
     * @param command `addEvent`, `listEvents`, `deleteEvent`, …
     * @param message the parameters
     */
    /** `sendTo` an instance that must be running; rejects when it is not or does not answer in `timeoutMs`. */
    private async askInstance(
        instance: string,
        command: string,
        message: Record<string, unknown>,
        timeoutMs: number,
    ): Promise<unknown> {
        const alive = await this.getForeignStateAsync(`system.adapter.${instance}.alive`);
        if (!alive?.val) {
            throw new Error(`${instance} is not running`);
        }
        return this.sendToAsync(instance, command, message as ioBroker.MessagePayload, { timeout: timeoutMs });
    }

    /**
     * Settings button: install pi-agent or voice on this host if needed, create an instance if there is
     * none, and put it into the form (`native`). Takes minutes on a Raspberry Pi; the log shows the steps.
     */
    private async installHelperAdapter(message: unknown): Promise<Record<string, unknown>> {
        const adapterName = (message as { adapter?: unknown } | null)?.adapter;
        const name = typeof adapterName === 'string' ? adapterName : '';
        const field = HELPER_ADAPTERS.get(name);
        if (!field) {
            return { error: `Cannot install "${name}"` };
        }
        if (!this.host) {
            return { error: 'The host of this instance is unknown' };
        }
        const adapter: InstallerAdapter = {
            sendToHost: (host, command, msg) => this.sendToHost(host, command, msg),
            getForeignObjectAsync: id => this.getForeignObjectAsync(id),
            getObjectViewAsync: (design, search, params) => this.getObjectViewAsync(design, search, params),
            log: this.log,
        };
        this.installer ??= new AdapterInstaller(adapter, this.host);
        try {
            const { instance, installed } = await this.installer.ensure(name);
            return { native: { [field]: instance }, result: installed ? 'installed' : 'existing', args: [instance] };
        } catch (e) {
            this.log.warn(`Installing ${name}: ${(e as Error).message}`);
            return { error: (e as Error).message };
        }
    }

    private async calendarCall<T extends object>(command: string, message: Record<string, unknown>): Promise<T> {
        const instance = (this.config.calendarInstance || '').trim().replace(/^system\.adapter\./, '');
        if (!instance) {
            throw new Error('No calendar instance configured in the assistant settings');
        }
        const alive = await this.getForeignStateAsync(`system.adapter.${instance}.alive`);
        if (!alive?.val) {
            throw new Error(`The calendar ${instance} is not running`);
        }
        const res = (await this.sendToAsync(instance, command, message, { timeout: 10000 })) as
            (T & { error?: string }) | undefined;
        if (!res) {
            throw new Error(`The calendar ${instance} did not answer`);
        }
        if (res.error) {
            throw new Error(res.error);
        }
        return res;
    }

    /**
     * Whether the per-device ACL forbids writing this state: an explicit entry, else the default of the device
     * type (locks are read-only). States outside the device list are not restricted (like `set_state`).
     */
    private async writeForbidden(stateId: string): Promise<boolean> {
        const { devices } = await this.getNluDevices();
        const device = devices.find(d => Object.values(d.controls).includes(stateId));
        if (!device) {
            return false;
        }
        const entry = this.config.deviceAcl?.[deviceKey(Object.values(device.controls))];
        return entry ? entry.write === false : device.type === 'lock';
    }

    /** "22:30", "morgen um 22:30", "30.10. um 7:00" — when a planned command runs, for the spoken answer */
    private describeWhen(time: Date, lang: string): string {
        const pad = (n: number): string => String(n).padStart(2, '0');
        const clock = `${time.getHours()}:${pad(time.getMinutes())}`;
        const now = new Date();
        const days = Math.round(
            (new Date(time.getFullYear(), time.getMonth(), time.getDate()).getTime() -
                new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) /
                86_400_000,
        );
        const date = `${pad(time.getDate())}.${pad(time.getMonth() + 1)}.`;
        if (lang === 'ru') {
            return days === 0 ? `в ${clock}` : days === 1 ? `завтра в ${clock}` : `${date} в ${clock}`;
        }
        if (lang === 'de') {
            return days === 0 ? `um ${clock}` : days === 1 ? `morgen um ${clock}` : `am ${date} um ${clock}`;
        }
        return days === 0 ? `at ${clock}` : days === 1 ? `tomorrow at ${clock}` : `on ${date} at ${clock}`;
    }

    /**
     * A device command for later ("Licht in 2 Stunden aus", "выключи свет через 2 часа"): one event in the calendar
     * (fullcalendar) per write — the calendar shows it, survives restarts and can be cancelled there.
     */
    private async executeDeferredIntent(intent: NluIntent): Promise<string> {
        const device = intent.device;
        if (!device || !intent.stateId) {
            throw new Error('deferred intent without a device');
        }
        const lang = this.answerLanguage();
        const pick = (rus: string, ger: string, eng: string): string =>
            lang === 'ru' ? rus : lang === 'de' ? ger : eng;
        const room = intent.room || device.room;
        const where = room ? ` (${room})` : '';
        const dev = device.name;
        if (await this.writeForbidden(intent.stateId)) {
            return pick(
                `${dev}${where} только для чтения.`,
                `${dev}${where} ist schreibgeschützt.`,
                `${dev}${where} is read-only.`,
            );
        }

        let time: Date;
        if (intent.delaySec !== undefined) {
            time = new Date(Date.now() + intent.delaySec * 1000);
        } else {
            const { hour, minute, day } = intent.at!;
            const now = new Date();
            time = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (day ?? 0), hour, minute, 0, 0);
            if (time.getTime() <= now.getTime()) {
                if (day !== undefined) {
                    return pick(
                        `${this.describeWhen(time, lang)} уже прошло.`,
                        `${this.describeWhen(time, lang).replace(/^um /, '')} ist schon vorbei.`,
                        `${this.describeWhen(time, lang).replace(/^at /, '')} has already passed.`,
                    );
                }
                time.setDate(time.getDate() + 1); // "um 7 Uhr" after 7 o'clock: tomorrow
            }
        }

        const name = `${dev}${where}`;
        await this.calendarCall('addEvent', { oid: intent.stateId, value: intent.value, start: time.getTime(), name });
        // a dimmer with its own switch: the switch goes into the calendar, too
        if (intent.also) {
            await this.calendarCall('addEvent', {
                oid: intent.also.stateId,
                value: intent.also.value,
                start: time.getTime(),
                name,
            });
        }
        this.log.info(
            `Planned in the calendar: ${intent.stateId} = ${JSON.stringify(intent.value)} at ${time.toString()}`,
        );

        const when = this.describeWhen(time, lang);
        switch (intent.action) {
            case 'on':
                return pick(
                    `Хорошо, ${when} включу: ${dev}${where}.`,
                    `Okay, ${dev}${where} wird ${when} eingeschaltet.`,
                    `Okay, ${dev}${where} will be turned on ${when}.`,
                );
            case 'off':
                return pick(
                    `Хорошо, ${when} выключу: ${dev}${where}.`,
                    `Okay, ${dev}${where} wird ${when} ausgeschaltet.`,
                    `Okay, ${dev}${where} will be turned off ${when}.`,
                );
            case 'level':
                return pick(
                    `Хорошо, ${when} поставлю ${dev}${where} на ${String(intent.value)} %.`,
                    `Okay, ${dev}${where} wird ${when} auf ${String(intent.value)} % gestellt.`,
                    `Okay, ${dev}${where} will be set to ${String(intent.value)} % ${when}.`,
                );
            default:
                return pick(
                    `Хорошо, запланировано ${when}: ${dev}${where}.`,
                    `Okay, für ${dev}${where} ${when} eingeplant.`,
                    `Okay, planned for ${dev}${where} ${when}.`,
                );
        }
    }

    /**
     * LLM tools for the calendar (fullcalendar): plan a state change for later, list what is planned, cancel it.
     * Planning respects the same write rules as `set_state` (the coarse switch and the per-device ACL).
     */
    private buildCalendarTools(): Tool[] {
        const fail = (e: unknown): string => JSON.stringify({ ok: false, error: (e as Error).message });
        const tools: Tool[] = [
            {
                name: 'list_scheduled',
                description:
                    'List the planned events of the calendar (state changes at a time, also recurring ones), in local time of the house. Optional "days" ahead (default 1 = the next 24 hours) or a "from"/"to" range as local time "YYYY-MM-DDTHH:mm".',
                parameters: {
                    type: 'object',
                    properties: {
                        days: { type: 'number', description: 'How many days ahead, default 1' },
                        from: { type: 'string', description: 'Start, local time YYYY-MM-DDTHH:mm' },
                        to: { type: 'string', description: 'End, local time YYYY-MM-DDTHH:mm' },
                    },
                    additionalProperties: false,
                },
                run: async (args): Promise<string> => {
                    try {
                        const res = await this.calendarCall<{ events: unknown[] }>('listEvents', {
                            days: typeof args.days === 'number' ? args.days : 1,
                            from: args.from,
                            to: args.to,
                            max: 50,
                        });
                        return JSON.stringify({ ok: true, events: res.events });
                    } catch (e) {
                        return fail(e);
                    }
                },
            },
        ];
        if (!this.config.allowWriteStates) {
            return tools;
        }
        tools.push(
            {
                name: 'schedule_state',
                description:
                    'Plan a state change for later in the calendar: write "value" to state "id" after "in_minutes" or at "at" (local time of the house, "YYYY-MM-DDTHH:mm"). Use it for "in 2 hours", "at 10 pm", "tomorrow morning" — never set_state for something meant for later. With "duration_minutes" the state gets "end_value" after that time (for a boolean the opposite by default). Tell the user the planned time.',
                parameters: {
                    type: 'object',
                    properties: {
                        id: { type: 'string', description: 'State ID' },
                        value: { type: ['boolean', 'number', 'string'], description: 'Value to write' },
                        in_minutes: { type: 'number', description: 'Delay in minutes from now' },
                        at: { type: 'string', description: 'Local time YYYY-MM-DDTHH:mm' },
                        duration_minutes: { type: 'number', description: 'Optional: write end_value this much later' },
                        end_value: { type: ['boolean', 'number', 'string'], description: 'Value after the duration' },
                        name: {
                            type: 'string',
                            description: 'Short title for the calendar, e.g. "Licht Wohnzimmer aus"',
                        },
                    },
                    required: ['id', 'value'],
                    additionalProperties: false,
                },
                run: async (args): Promise<string> => {
                    try {
                        const id = typeof args.id === 'string' ? args.id : '';
                        if (await this.writeForbidden(id)) {
                            return JSON.stringify({
                                ok: false,
                                error: `Writing "${id}" is not allowed: the device is read-only in the assistant settings.`,
                            });
                        }
                        if (args.in_minutes === undefined && !args.at) {
                            return JSON.stringify({ ok: false, error: 'Give "in_minutes" or "at"' });
                        }
                        const res = await this.calendarCall<{ id: string; start: string }>('addEvent', {
                            oid: id,
                            value: args.value,
                            in: typeof args.in_minutes === 'number' ? Math.round(args.in_minutes * 60) : undefined,
                            start: args.in_minutes === undefined ? args.at : undefined,
                            duration:
                                typeof args.duration_minutes === 'number'
                                    ? Math.round(args.duration_minutes * 60)
                                    : undefined,
                            endValue: args.end_value,
                            name: typeof args.name === 'string' ? args.name : undefined,
                        });
                        return JSON.stringify({ ok: true, eventId: res.id, start: res.start });
                    } catch (e) {
                        return fail(e);
                    }
                },
            },
            {
                name: 'cancel_scheduled',
                description:
                    'Delete a planned event from the calendar, by its "id" from list_scheduled or schedule_state.',
                parameters: {
                    type: 'object',
                    properties: { id: { type: 'string', description: 'Event ID' } },
                    required: ['id'],
                    additionalProperties: false,
                },
                run: async (args): Promise<string> => {
                    try {
                        await this.calendarCall('deleteEvent', { id: typeof args.id === 'string' ? args.id : '' });
                        return JSON.stringify({ ok: true });
                    } catch (e) {
                        return fail(e);
                    }
                },
            },
        );
        return tools;
    }

    /**
     * Speak the weather straight from the configured adapter. Throws when the report has nothing for the
     * asked day (or the adapter has no mapper), so the question goes on to the LLM and its tool instead. "Is it
     * raining?" is answered from the rain sensor; one without a usable value leaves it to the weather adapter.
     */
    private async executeWeatherIntent(intent: NluIntent): Promise<string> {
        if (intent.rain) {
            const raining = await this.readRainSensor();
            if (raining !== null) {
                return buildRainAnswer(raining, this.answerLanguage());
            }
        }
        const res = await this.readWeather(this.config.weatherInstance || '');
        if (!res.report) {
            throw new Error(res.error || 'no weather report');
        }
        const lang = this.answerLanguage();
        const text = buildWeatherAnswer(res.report, lang, intent.when);
        if (!text) {
            throw new Error(`the weather report has no data for '${intent.when || 'now'}'`);
        }
        return text;
    }

    /**
     * Change the playback volume of a satellite: the one in the named room, else the one that heard the
     * command. Each transport has its own knob — the native satellite's `volume` state, the media player
     * of an ESPHome device, the `volume` message of a UDP satellite.
     */
    private async executeVolumeIntent(intent: NluIntent, source: string): Promise<string> {
        const lang = this.answerLanguage();
        const satId = intent.room ? this.resolveSatelliteId(intent.room) : this.announceTargetForSource(source);
        const absolute = typeof intent.value === 'number' ? intent.value : null;
        const delta = intent.delta || 0;
        const next = (current: number): number => Math.min(100, Math.max(0, Math.round(absolute ?? current + delta)));
        // 1 процент, 2 процента, 5 процентов (11–14 take the last form).
        const ruPercent = (n: number): string =>
            n % 100 > 10 && n % 100 < 20
                ? 'процентов'
                : n % 10 === 1
                  ? 'процент'
                  : n % 10 >= 2 && n % 10 <= 4
                    ? 'процента'
                    : 'процентов';
        const confirm = (level: number): string =>
            lang === 'ru'
                ? `Громкость ${level} ${ruPercent(level)}.`
                : lang === 'de'
                  ? `Lautstärke ${level} Prozent.`
                  : `Volume ${level} percent.`;
        if (satId) {
            const device = this.satDeviceById.get(satId) || satId;
            const instance = this.nativeSatFrom.get(satId);
            if (instance) {
                const stateId = `${instance}.volume`;
                const current = Number((await this.getForeignStateAsync(stateId))?.val ?? 50);
                const level = next(Number.isFinite(current) ? current : 50);
                await this.setForeignStateAsync(stateId, level);
                return confirm(level);
            }
            const player = this.esphome?.entities(device).find(e => e.kind === 'mediaPlayer');
            if (player) {
                const current = ((player.value as MediaPlayerValue | undefined)?.volume ?? 0.5) * 100;
                const level = next(current);
                if (this.esphome!.setEntity(device, player.objectId, level / 100)) {
                    return confirm(level);
                }
            }
            // A UDP satellite works out a relative step itself (it knows its level) and reports the result.
            if (this.voice?.has(device)) {
                this.voice.volume(device, absolute !== null ? { level: absolute } : { delta });
                if (absolute !== null) {
                    return confirm(next(0));
                }
                return lang === 'ru'
                    ? delta > 0
                        ? `${this.bySelf('ru', 'Сделала', 'Сделал')} громче.`
                        : `${this.bySelf('ru', 'Сделала', 'Сделал')} тише.`
                    : lang === 'de'
                      ? delta > 0
                          ? 'Etwas lauter.'
                          : 'Etwas leiser.'
                      : delta > 0
                        ? 'A bit louder.'
                        : 'A bit quieter.';
            }
        }
        return lang === 'ru'
            ? 'Я не знаю, громкость какой колонки изменить.'
            : lang === 'de'
              ? 'Ich weiß nicht, bei welchem Lautsprecher ich die Lautstärke ändern soll.'
              : "I don't know which speaker's volume to change.";
    }

    /** Localized "this part did not work" sentence for a failed part of a combined command. */
    private nluFailureText(intent: NluIntent): string {
        const lang = this.answerLanguage();
        const what = intent.device?.name ? ` (${intent.device.name})` : '';
        return lang === 'ru'
            ? `Одну команду${what} выполнить не удалось.`
            : lang === 'de'
              ? `Ein Befehl${what} hat nicht funktioniert.`
              : `One command${what} did not work.`;
    }

    /**
     * The configured NLU synonym dictionary filtered to the current interaction language (entries with no
     * language apply to every language). Passed to {@link Nlu} so spoken/typed variants are rewritten to
     * the canonical device/room/action wording before matching.
     */
    private getNluAliases(language?: string): { from: string; to: string }[] {
        const iso = String(language || this.config.voiceLanguage || this.language || 'en')
            .split('-')[0]
            .toLowerCase();
        return (this.config.nluAliases || [])
            .filter(a => a?.from && a?.to && (!a.language || String(a.language).split('-')[0].toLowerCase() === iso))
            .map(a => ({ from: a.from, to: a.to }));
    }

    /**
     * Vocabulary hints for STT biasing: the room and device names (in the interaction language), so the
     * speech engine better recognizes those proper nouns — exactly the words the NLU then needs to match.
     * Reuses the cached NLU device model; engines that support soft biasing (Whisper/Azure) consume it.
     *
     * @param language language the recognition listens in (the one of the wake word); default the voice language
     */
    private async buildSttHints(language?: string): Promise<string[]> {
        try {
            const known = language && this.nameLanguages().find(code => code === ioBrokerLanguage(language));
            const { rooms, devices } = await this.getNluDevices(known || undefined, true);
            const set = new Set<string>();
            for (const r of rooms) {
                if (r) {
                    set.add(r);
                }
            }
            for (const d of devices) {
                if (d.name) {
                    set.add(d.name);
                }
            }
            return [...set];
        } catch (e) {
            this.log.debug(`STT hints unavailable: ${(e as Error).message}`);
            return [];
        }
    }

    /**
     * Device model for the NLU: friendly name, room, type and controls (controlType → state id), with the names of
     * one language. Cached per language for {@link NLU_DEVICES_TTL_MS}. While a new one is being built, the last one
     * answers — unless an enum or name change came after it was built: then the request waits for the new one, which
     * all requests arriving meanwhile share.
     *
     * `anyAge`: the last model will do even after such a change (speech recognition hints: a name more or less only
     * biases the recognition, and it must not wait).
     *
     * @param language language of the names; default the voice language
     * @param anyAge the last model will do whatever changed since
     */
    private getNluDevices(language?: string, anyAge = false): Promise<NamedModel> {
        if (!this.mcp) {
            return Promise.resolve({ rooms: [], devices: [] });
        }
        // Names in the language they are said in, so a Russian command matches Russian names
        const nluLang = language || this.nameLanguages()[0];
        const now = Date.now();
        let entry = this.nluDevices.get(nluLang);
        if (!entry || now - entry.at >= NLU_DEVICES_TTL_MS) {
            const built: { at: number; result: Promise<NamedModel>; done?: boolean } = {
                at: now,
                result: this.buildNluDevices(nluLang as ioBroker.Languages),
            };
            this.nluDevices.set(nluLang, built);
            void built.result.then(r => {
                built.done = true;
                if (r.devices.length) {
                    this.lastNluDevices.set(nluLang, { at: built.at, model: r });
                } else if (this.nluDevices.get(nluLang) === built) {
                    // An empty model is usually a failed build (the manager not ready yet) — don't keep it for a minute.
                    this.nluDevices.delete(nluLang);
                }
            });
            entry = built;
        }
        const last = this.lastNluDevices.get(nluLang);
        if (!entry.done && last && (anyAge || last.at >= this.nluChangedAt)) {
            return Promise.resolve(last.model);
        }
        return entry.result;
    }

    /**
     * Languages the names of devices and rooms are kept in: the voice language first, then the language of the system
     * and those of the wake words. A house named in German and Russian can be talked to in both.
     */
    private nameLanguages(): string[] {
        const primary = String(this.config.voiceLanguage || this.language || 'en');
        const wake = [...this.wakeWordProfiles().values()].map(profile => profile.language);
        return nameLanguages(primary, [this.language || '', ...wake]);
    }

    /** The language the current request names its devices in (the question's, else its wake word's, else the voice language). */
    private requestNameLanguage(): string {
        const store = this.requestOrigin.getStore();
        return requestNameLanguage(this.nameLanguages(), store?.language || '', store?.listenLanguage || '');
    }

    /**
     * The device model in `language` and those of the other name languages ({@link nameLanguages}), built in parallel.
     *
     * @param language language of the names of the first model; default the one of the current request
     */
    private async namedModels(
        language?: string,
    ): Promise<{ language: string; model: NamedModel; others: NamedModel[] }> {
        const first = language || this.requestNameLanguage();
        const rest = this.nameLanguages().filter(code => code !== first);
        const [model, ...others] = await Promise.all([first, ...rest].map(code => this.getNluDevices(code)));
        return { language: first, model, others };
    }

    /**
     * The model of the rules in front of smart-text2command: no devices, only the rooms of the last model built (for
     * "louder in the salon"), without waiting for a build. The rules keep only their own requests there (timers,
     * alarms, time, weather, volume), and those they find by their words; anything else goes to smart-text2command,
     * which knows the devices itself. Building the device model for that took 8.7 s on vitanova (2026-12-14), before
     * smart-text2command was even asked. Asking it first instead does not work: it answers "wie spät ist es" and
     * "Lautstärke auf 5" with a question about devices. The price: a device named with one of those words ("таймер
     * полива") is taken for a request of the rules.
     */
    private roomsOnlyModel(): { language: string; model: NamedModel; others: NamedModel[] } {
        const language = this.requestNameLanguage();
        const rooms = this.lastNluDevices.get(language)?.model.rooms ?? [];
        return { language, model: { rooms, devices: [] }, others: [] };
    }

    private async buildNluDevices(nluLang: ioBroker.Languages): Promise<{ rooms: string[]; devices: NluDevice[] }> {
        if (!this.mcp) {
            return { rooms: [], devices: [] };
        }
        try {
            const res = await this.mcp.callTool('list_devices', { language: nluLang });
            const parsed = JSON.parse(res.text) as {
                data?: {
                    rooms?: {
                        roomName: string;
                        devicesInRoom?: {
                            deviceName?: string;
                            deviceType?: string;
                            controls?: Record<string, { stateId?: string; writable?: boolean }>;
                        }[];
                    }[];
                };
            };
            const rooms = new Set<string>();
            const devices: NluDevice[] = [];
            for (const room of parsed.data?.rooms || []) {
                const roomName = room.roomName === 'No room' ? '' : String(room.roomName ?? '');
                if (roomName) {
                    rooms.add(roomName);
                }
                for (const dev of room.devicesInRoom || []) {
                    if (dev.deviceType === 'button') {
                        continue; // write-only trigger — not a device the NLU should match
                    }
                    const controls: Record<string, string> = {};
                    const writable: Record<string, boolean> = {};
                    const types: Record<string, string> = {};
                    const roles: Record<string, string> = {};
                    const stateIds: string[] = [];
                    for (const [ct, c] of Object.entries(dev.controls || {})) {
                        if (c?.stateId) {
                            controls[ct] = c.stateId;
                            writable[ct] = !!c.writable;
                            types[ct] = (c as { ioBrokerValueType?: string }).ioBrokerValueType || '';
                            roles[ct] = (c as { role?: string }).role || '';
                            stateIds.push(c.stateId);
                        }
                    }
                    if (!stateIds.length) {
                        continue;
                    }
                    // The type detector sometimes exposes only a numeric `<base>.SET` level and omits the
                    // sibling on/off switch. Enrich the model with the ioBroker alias/iot convention switch
                    // (`<base>.ON_SET` / `<base>.ON`) so on/off and "set to X%" can power the device on.
                    if (!Object.keys(controls).some(k => types[k] === 'boolean')) {
                        for (const [k, id] of Object.entries(controls)) {
                            if (types[k] === 'number' && /\.SET$/.test(id)) {
                                const onId = await this.probeSiblingSwitch(id);
                                if (onId) {
                                    controls.on = onId;
                                    types.on = 'boolean';
                                    writable.on = true;
                                    roles.on = 'switch';
                                    break;
                                }
                            }
                        }
                    }
                    const name = await this.resolveDeviceName(
                        deviceKey(stateIds),
                        String(dev.deviceName ?? ''),
                        nluLang,
                    );
                    devices.push({
                        name,
                        key: deviceKey(stateIds),
                        room: roomName,
                        type: String(dev.deviceType ?? ''),
                        controls,
                        writable,
                        types,
                        roles,
                    });
                }
            }
            return { rooms: [...rooms], devices };
        } catch (e) {
            this.log.debug(`getNluDevices failed: ${(e as Error).message}`);
            return { rooms: [], devices: [] };
        }
    }

    /**
     * Find the writable boolean on/off sibling of a `<base>.SET` level state (ioBroker alias/iot convention:
     * `<base>.ON_SET`, or `<base>.ON`). Cached (incl. negative results) so it probes each state at most once.
     * Returns the sibling state id, or '' if there is none.
     */
    private async probeSiblingSwitch(setId: string): Promise<string> {
        if (!/\.SET$/.test(setId)) {
            return '';
        }
        const cached = this.siblingSwitch.get(setId);
        if (cached !== undefined) {
            return cached;
        }
        let result = '';
        for (const suffix of ['.ON_SET', '.ON']) {
            const onId = setId.replace(/\.SET$/, suffix);
            try {
                const obj = await this.getForeignObjectAsync(onId);
                const c = obj?.common as { type?: string; write?: boolean } | undefined;
                if (c && c.type === 'boolean' && c.write !== false) {
                    result = onId;
                    break;
                }
            } catch {
                /* sibling not present — try the next suffix */
            }
        }
        this.siblingSwitch.set(setId, result);
        return result;
    }

    /** Execute an NLU intent directly via the ioBroker API and return a short spoken-style response. */
    private async executeIntent(intent: NluIntent): Promise<string> {
        const mcp = this.mcp;
        if (!mcp) {
            throw new Error('mcp not ready');
        }
        // Aggregate query ("which windows are open") — reads many devices, not a single one.
        if (intent.action === 'listByState') {
            return this.executeListByState(intent);
        }
        // Category query ("how is the air in here") — same idea, but reports measurements.
        if (intent.action === 'categoryQuery') {
            return this.executeCategoryQuery(intent);
        }
        const device = intent.device;
        if (!device) {
            return '';
        }
        // Respond in the assistant's interaction language (voice language, else system).
        const lang = this.answerLanguage();
        const ru = lang === 'ru';
        const de = lang === 'de';
        const pick = (rus: string, ger: string, eng: string): string => (ru ? rus : de ? ger : eng);
        const room = intent.room || device.room;
        // Appositive room qualifier "(<Raum>)" — grammatically safe in every language and reads fine aloud.
        const where = room ? ` (${room})` : '';
        const dev = device.name;

        // Per-device ACL (key = primary state id, same as the ACL editor / read+write guards).
        const key = deviceKey(Object.values(device.controls));

        if (intent.action === 'query') {
            if (this.config.deviceAcl?.[key]?.read === false) {
                return pick(
                    `${dev}${where} нельзя прочитать.`,
                    `${dev}${where} kann nicht gelesen werden.`,
                    `${dev}${where} cannot be read.`,
                );
            }
            this.log.debug(`NLU query ${device.name}: get_states ${intent.stateId}`);
            const res = await mcp.callTool('get_states', { ids: [intent.stateId] });
            let value: unknown;
            try {
                const parsed = JSON.parse(res.text) as { data?: { states?: { value?: unknown }[] } };
                value = parsed.data?.states?.[0]?.value;
            } catch {
                value = undefined;
            }
            // Append the state's unit (e.g. °C) so the spoken answer is "minus 4,1 °C" instead of a raw number.
            let unit = '';
            try {
                const obj = await this.getForeignObjectAsync(intent.stateId || '');
                unit = (obj?.common as { unit?: string } | undefined)?.unit || '';
            } catch {
                /* no unit */
            }
            const text = openClosedText(device, intent.stateId, value, lang) || this.describeValue(value, lang, unit);
            return `${dev}${where}: ${text}.`;
        }

        if (this.config.deviceAcl?.[key]?.write === false) {
            return pick(
                `${dev}${where} только для чтения.`,
                `${dev}${where} ist schreibgeschützt.`,
                `${dev}${where} is read-only.`,
            );
        }

        this.log.debug(
            `NLU control ${device.name} (${intent.action}): set_state ${intent.stateId} = ${JSON.stringify(intent.value)}`,
        );
        await mcp.callTool('set_state', { id: intent.stateId, value: intent.value });
        if (!(await this.writeConfirmed(intent.stateId, intent.value))) {
            return pick(
                `${dev}${where} не ответило.`,
                `${dev}${where} hat nicht reagiert.`,
                `${dev}${where} did not respond.`,
            );
        }
        // Secondary write: also flip the device's on/off switch when setting a level (e.g. dimmer that needs
        // an explicit power-on besides the level). Same device → covered by the write-ACL check above.
        if (intent.also) {
            this.log.debug(
                `NLU control ${device.name} (also): set_state ${intent.also.stateId} = ${intent.also.value}`,
            );
            await mcp.callTool('set_state', { id: intent.also.stateId, value: intent.also.value });
        }

        if (intent.action === 'on') {
            return pick(`${dev}${where} включено.`, `${dev}${where} wurde eingeschaltet.`, `${dev}${where} turned on.`);
        }
        if (intent.action === 'off') {
            return pick(
                `${dev}${where} выключено.`,
                `${dev}${where} wurde ausgeschaltet.`,
                `${dev}${where} turned off.`,
            );
        }
        if (intent.action === 'level') {
            return pick(
                `${dev}${where} установлено на ${intent.value}%.`,
                `${dev}${where} auf ${intent.value}% gesetzt.`,
                `${dev}${where} set to ${intent.value}%.`,
            );
        }
        return pick(
            `Цвет ${dev}${where} установлен.`,
            `Farbe von ${dev}${where} gesetzt.`,
            `Color of ${dev}${where} set.`,
        );
    }

    /**
     * Aggregate query "which windows are open": read every window's state and name the open ones
     * (respecting the per-device read ACL). Answers in the interaction language (de/en/ru).
     */
    private async executeListByState(intent: NluIntent): Promise<string> {
        const mcp = this.mcp;
        if (!mcp) {
            throw new Error('mcp not ready');
        }
        const lang = this.answerLanguage();
        const ru = lang === 'ru';
        const de = lang === 'de';
        const pick = (rus: string, ger: string, eng: string): string => (ru ? rus : de ? ger : eng);

        // Each window's readable state (skip read-disabled devices), deduped.
        const acl = this.config.deviceAcl || {};
        const list = (intent.devices || [])
            .map(d => {
                const ids = Object.values(d.controls);
                return { name: d.name, room: d.room, key: deviceKey(ids), stateId: ids[0] };
            })
            .filter(w => w.stateId && acl[w.key]?.read !== false);
        if (!list.length) {
            return pick('Окна не найдены.', 'Keine Fenster gefunden.', 'No windows found.');
        }

        let states: { id?: string; value?: unknown }[] = [];
        try {
            const res = await mcp.callTool('get_states', { ids: list.map(w => w.stateId) });
            states =
                (JSON.parse(res.text) as { data?: { states?: { id?: string; value?: unknown }[] } }).data?.states || [];
        } catch {
            states = [];
        }
        const valueById = new Map(states.map(s => [s.id, s.value]));
        // A window/contact sensor reports open as a truthy value.
        const isOpen = (v: unknown): boolean => v === true || v === 'true' || v === 1 || v === 'open';
        const open = list.filter(w => isOpen(valueById.get(w.stateId)));

        if (!open.length) {
            return pick('Все окна закрыты.', 'Alle Fenster sind geschlossen.', 'All windows are closed.');
        }
        const names = open.map(w => (w.room ? `${w.name} (${w.room})` : w.name)).join(', ');
        return pick(`Открыты: ${names}.`, `Offen: ${names}.`, `Open: ${names}.`);
    }

    /**
     * Answer a question about a kind of measurement: read every device of that kind (optionally in one
     * room) and name the values. One device gives a short sentence, several give a list — "wie warm ist
     * es überall" is one question, not five.
     *
     * Air quality additionally gets a word for the number, because an IAQ of 85 means nothing to anyone
     * (the scale and the wording come from the Python original, `core/hannah/iobroker.py` `_iaq_label`).
     */
    private async executeCategoryQuery(intent: NluIntent): Promise<string> {
        const mcp = this.mcp;
        if (!mcp) {
            throw new Error('mcp not ready');
        }
        const lang = this.answerLanguage();
        const ru = lang === 'ru';
        const de = lang === 'de';
        const pick = (rus: string, ger: string, eng: string): string => (ru ? rus : de ? ger : eng);

        const acl = this.config.deviceAcl || {};
        const list = (intent.devices || [])
            .map(d => {
                const ids = Object.values(d.controls);
                return { name: d.name, room: d.room, key: deviceKey(ids), stateId: ids[0] };
            })
            .filter(d => d.stateId && acl[d.key]?.read !== false);
        if (!list.length) {
            return pick('Нет подходящих датчиков.', 'Keine passenden Sensoren gefunden.', 'No matching sensors found.');
        }

        let states: { id?: string; value?: unknown }[] = [];
        try {
            const res = await mcp.callTool('get_states', { ids: list.map(d => d.stateId) });
            states =
                (JSON.parse(res.text) as { data?: { states?: { id?: string; value?: unknown }[] } }).data?.states || [];
        } catch {
            states = [];
        }
        const valueById = new Map(states.map(st => [st.id, st.value]));

        const parts: string[] = [];
        for (const device of list) {
            const value = valueById.get(device.stateId);
            if (value === undefined || value === null) {
                continue; // a sensor without a reading adds nothing to a spoken answer
            }
            let unit = '';
            try {
                const obj = await this.getForeignObjectAsync(device.stateId);
                unit = (obj?.common as { unit?: string } | undefined)?.unit || '';
            } catch {
                /* no unit */
            }
            let text = this.describeValue(value, lang, unit);
            if (intent.category === 'airQuality') {
                const label = iaqLabel(value, unit, lang);
                if (label) {
                    text = `${text} (${label})`;
                }
            }
            // In one room the room name is already given; across rooms it is the useful half.
            const where = intent.room ? device.name : device.room || device.name;
            parts.push(`${where}: ${text}`);
        }
        if (!parts.length) {
            return pick('Нет данных.', 'Dazu liegen keine Werte vor.', 'There are no readings for that.');
        }
        const where = intent.room ? ` (${intent.room})` : '';
        const heading = CATEGORY_LABELS[intent.category || '']?.[ru ? 'ru' : de ? 'de' : 'en'] || '';
        return `${heading}${where}: ${parts.join(', ')}.`;
    }

    /** Human-readable rendering of a state value for NLU query responses (spoken aloud). */
    private describeValue(value: unknown, lang: string, unit = ''): string {
        const ru = lang === 'ru';
        const de = lang === 'de';
        const pick = (rus: string, ger: string, eng: string): string => (ru ? rus : de ? ger : eng);
        if (value === true) {
            return pick('включено', 'an', 'on');
        }
        if (value === false) {
            return pick('выключено', 'aus', 'off');
        }
        if (value === null || value === undefined) {
            return pick('неизвестно', 'unbekannt', 'unknown');
        }
        const withUnit = (s: string): string => (unit ? `${s} ${unit}` : s);
        if (typeof value === 'number') {
            // Round to 2 decimals (kills float noise) and use a decimal comma in German/Russian.
            const rounded = Math.round(value * 100) / 100;
            return withUnit(ru || de ? String(rounded).replace('.', ',') : String(rounded));
        }
        if (typeof value === 'string') {
            return withUnit(value);
        }
        return JSON.stringify(value);
    }

    // ── Timers / reminders (roadmap #2) ─────────────────────────────────────

    /**
     * Create the timer manager and wire it to the ioBroker state tree: `onChange` mirrors the active
     * timers into `timers.*` (+ per-timer `timers.items.<id>.*`) and `onFire` announces the expiry. States
     * carry the absolute `fireAt` timestamp only — no per-second countdown writes — so nothing updates
     * periodically; a vis/script derives the live "remaining" from `fireAt`. Stale per-timer objects from a
     * previous run are dropped before restoring the persisted list.
     */
    private async setupTimers(): Promise<void> {
        this.timers = new TimerManager({
            now: () => Date.now(),
            log: this.log,
            onFire: t => {
                this.mirrorTimer(t, 'finished');
                this.onTimerFired(t);
            },
            onChange: list => {
                this.mirrorTimerList(list);
                void this.renderTimers(list).catch(e => this.log.debug(`renderTimers: ${e}`));
            },
        });
        // Cancel controls: the global "cancel all" and each per-timer `.cancel` button.
        this.subscribeStates('timers.cancelAll');
        this.subscribeStates('timers.items.*');
        // Drop any per-timer objects left over from before the restart; restore then recreates the live ones.
        await this.delObjectAsync('timers.items', { recursive: true }).catch(() => {});
        this.timerObjIds.clear();
        await this.restoreTimers();
    }

    /**
     * Push the active timer list to the ESPHome satellites, which show a running timer on their own LED
     * ring and ring it themselves (feature flag TIMERS). The device keeps its own copy, so it only needs
     * the transitions: a timer it has not seen is `started`, one that vanished without firing was
     * `cancelled`, and {@link mirrorTimer} reports `finished` from the fire callback.
     *
     * A timer is mirrored to the satellite it was set from, or broadcast when it came from elsewhere
     * (chat, telegram, a script) — otherwise setting a timer by text would leave every speaker silent.
     */
    private mirrorTimerList(list: TimerInfo[]): void {
        if (!this.esphome) {
            return;
        }
        const live = new Map(list.map(t => [t.id, t]));
        for (const [id, previous] of this.mirroredTimers) {
            if (!live.has(id)) {
                this.mirrorTimer(previous, 'cancelled');
            }
        }
        for (const timer of list) {
            this.mirrorTimer(timer, this.mirroredTimers.has(timer.id) ? 'updated' : 'started');
        }
        this.mirroredTimers = live;
    }

    /** Send one timer transition to the satellite it belongs to (or all, when its origin is not one). */
    private mirrorTimer(timer: TimerInfo, type: TimerEvent['type']): void {
        if (!this.esphome) {
            return;
        }
        const known = this.esphome.devices();
        const target = known.includes(timer.source) ? timer.source : null;
        const event: TimerEvent = {
            type,
            id: timer.id,
            name: timer.label || '',
            totalSeconds: timer.duration,
            secondsLeft: Math.max(0, Math.round((timer.fireAt - Date.now()) / 1000)),
            active: type === 'started' || type === 'updated',
        };
        this.esphome.timerEvent(target, event);
        if (type === 'cancelled' || type === 'finished') {
            this.mirroredTimers.delete(timer.id);
        }
    }

    /** Restore timers persisted in `timers.list` across a restart (future ones rescheduled, expired dropped). */
    private async restoreTimers(): Promise<void> {
        if (!this.timers) {
            return;
        }
        let arr: TimerInfo[] = [];
        try {
            const st = await this.getStateAsync('timers.list');
            if (typeof st?.val === 'string' && st.val) {
                arr = JSON.parse(st.val) as TimerInfo[];
            }
        } catch (e) {
            this.log.debug(`restoreTimers parse failed: ${(e as Error).message}`);
        }
        if (!Array.isArray(arr) || !arr.length) {
            await this.renderTimers([]); // reset the summary states to "no timers"
            return;
        }
        const { restored, dropped } = this.timers.restore(arr);
        if (restored) {
            this.log.info(`Restored ${restored} timer(s) after restart.`);
        }
        if (dropped) {
            this.log.info(`Dropped ${dropped} timer(s) that expired while the adapter was down.`);
        }
    }

    /** Mirror the active-timer list into the summary states and the per-timer `timers.items.<id>` objects. */
    private async renderTimers(list: TimerInfo[]): Promise<void> {
        const next = list[0]; // sorted soonest-first by the manager
        await this.setStateAsync('timers.count', { val: list.length, ack: true });
        await this.setStateAsync('timers.list', { val: JSON.stringify(list), ack: true });
        await this.setStateAsync('timers.nextExpiry', { val: next ? next.fireAt : 0, ack: true });
        await this.setStateAsync('timers.nextLabel', { val: next?.label || '', ack: true });

        const wanted = new Set(list.map(t => t.id));
        for (const id of [...this.timerObjIds]) {
            if (!wanted.has(id)) {
                await this.delObjectAsync(`timers.items.${id}`, { recursive: true }).catch(() => {});
                this.timerObjIds.delete(id);
            }
        }
        if (list.length) {
            await this.setObjectNotExistsAsync('timers.items', {
                type: 'channel',
                common: { name: 'Active timers' },
                native: {},
            });
        }
        for (const t of list) {
            await this.ensureTimerObject(t);
        }
    }

    /**
     * Create (once) and update the `timers.items.<id>.*` states for a single timer. Only absolute values
     * (`fireAt`, `duration`) are written — the live countdown is derived from `fireAt` by the consumer, so
     * these states are written once per timer, not on a periodic tick.
     */
    private async ensureTimerObject(t: TimerInfo): Promise<void> {
        const base = `timers.items.${t.id}`;
        if (!this.timerObjIds.has(t.id)) {
            await this.setObjectNotExistsAsync(base, {
                type: 'channel',
                common: { name: t.label || 'Timer' },
                native: {},
            });
            const mk = (sub: string, common: ioBroker.StateCommon): Promise<unknown> =>
                this.setObjectNotExistsAsync(`${base}.${sub}`, { type: 'state', common, native: {} });
            await mk('label', { name: 'Label', type: 'string', role: 'text', read: true, write: false });
            await mk('room', { name: 'Room', type: 'string', role: 'text', read: true, write: false });
            await mk('duration', {
                name: 'Duration',
                type: 'number',
                role: 'value.interval',
                unit: 's',
                read: true,
                write: false,
            });
            await mk('fireAt', { name: 'Fires at', type: 'number', role: 'value.time', read: true, write: false });
            await mk('cancel', {
                name: 'Cancel this timer',
                type: 'boolean',
                role: 'button',
                read: false,
                write: true,
                def: false,
            });
            this.timerObjIds.add(t.id);
        }
        await this.setStateAsync(`${base}.label`, { val: t.label, ack: true });
        await this.setStateAsync(`${base}.room`, { val: t.room, ack: true });
        await this.setStateAsync(`${base}.duration`, { val: t.duration, ack: true });
        await this.setStateAsync(`${base}.fireAt`, { val: t.fireAt, ack: true });
    }

    /**
     * The `source` a timer of a satellite gets (the device name, like a timer set there by voice), from the satellite
     * a script named: '' when it named none, null when the name is unknown.
     */
    private timerSatellite(name: unknown): string | null {
        if (typeof name !== 'string' || !name.trim()) {
            return '';
        }
        const id = this.resolveSatelliteId(name);
        return id ? this.satDeviceById.get(id) || id : null;
    }

    /** A timer expired: record it, play the jingle (if any) and speak the announcement on the origin satellite. */
    private onTimerFired(t: TimerInfo): void {
        this.log.info(`Timer fired: "${t.label || '(no label)'}"${t.room ? ` (${t.room})` : ''}`);
        this.setStateAsync('timers.lastFired', { val: t.label || t.id, ack: true }).catch(() => {});
        // A text a script gave for this timer (a reminder) is said even when timer announcements are off
        const announce = !!t.announce || this.config.timerAnnounce !== false;
        const target = this.announceTargetForSource(t.source);
        this.fireEffects(this.config.timerSound || '', announce, t.announce || this.timerAnnounceMessage(t), target);
    }

    /** Build the spoken expiry message ("Timer abgelaufen: die Nudeln.") in the interaction language. */
    private timerAnnounceMessage(t: TimerInfo): string {
        const lang = String(this.config.voiceLanguage || this.language || 'en');
        const ru = lang === 'ru';
        const de = lang === 'de';
        const pick = (rus: string, ger: string, eng: string): string => (ru ? rus : de ? ger : eng);
        if (t.label) {
            return pick(`Таймер сработал: ${t.label}.`, `Timer abgelaufen: ${t.label}.`, `Timer finished: ${t.label}.`);
        }
        const dur = formatDuration(t.duration, lang);
        return pick(`Таймер на ${dur} сработал.`, `Timer über ${dur} ist abgelaufen.`, `Your ${dur} timer is done.`);
    }

    /**
     * Resolve a request source (satellite device name / 'chat' / '') to an announcement target id, so a
     * timer rings on the satellite it was set from. Returns null (→ broadcast to all) when the source is
     * the chat/text interface or the originating satellite is no longer known.
     */
    private announceTargetForSource(source: string): string | null {
        if (!source || source === 'chat' || source === 'wyoming') {
            return null;
        }
        for (const [id, device] of this.satDeviceById) {
            if (device === source) {
                return id;
            }
        }
        if (this.satDeviceById.has(source) || this.nativeSatFrom.has(source)) {
            return source;
        }
        return null;
    }

    /**
     * Resolve an announcement target to satellite state ids: `null` means every satellite (an empty name
     * or `all`), an empty array means the name is unknown — the caller decides whether that is an error
     * (`askUser`) or a warning (an announcement).
     *
     * A concrete satellite or room wins over a configured group of the same name, so naming a group after
     * a room can never make that room's speaker unreachable (the rule comes from the Python original,
     * `core/main.py:717`).
     */
    private resolveTargets(target: string | null | undefined): string[] | null {
        if (isBroadcast(target)) {
            return null;
        }
        const wanted = String(target).trim();
        const direct = this.resolveSatelliteId(wanted);
        if (direct) {
            return [direct];
        }
        const group = findTarget(wanted, this.announceTargets);
        if (!group) {
            return [];
        }
        const ids = [...new Set(group.members.map(m => this.resolveSatelliteId(m)).filter((id): id is string => !!id))];
        if (!ids.length) {
            this.log.warn(`Target '${group.name}' has no known satellite among: ${group.members.join(', ')}`);
        } else if (ids.length < group.members.length) {
            this.log.debug(`Target '${group.name}' → ${ids.join(', ')} (some members are not known satellites)`);
        }
        return ids;
    }

    /**
     * Resolve what a caller named — a satellite state id (`satellites.kitchen`, `kitchen`), a room name or
     * a device name — to a known satellite state id, or null if we have never seen it. Rooms resolve like
     * ids because a satellite's state id *is* its sanitised room name (see {@link satelliteStateId}).
     */
    private resolveSatelliteId(nameOrId: string): string | null {
        const raw = (nameOrId || '').trim();
        if (!raw) {
            return null;
        }
        const bare = raw.replace(`${this.namespace}.`, '').replace(/^satellites\./, '');
        const id = this.satelliteStateId(bare, '');
        if (this.satDeviceById.has(id) || this.nativeSatFrom.has(id)) {
            return id;
        }
        // Not an id — maybe the device name behind one.
        return this.announceTargetForSource(raw);
    }

    /**
     * Ask the user something and wait for the answer: speak the question on the target satellite(s), have
     * them re-open the microphone, and resolve with whatever is said next there — the utterance is routed
     * to the caller instead of to the NLU/LLM (see {@link PendingQuestions}).
     *
     * `target`/`room` pick a satellite (omit both → every satellite, first answer wins). `source` instead
     * arms a text channel (e.g. `'chat'`, `'telegram:Max'`) without speaking anything: there the caller
     * sends the question itself and we only claim the reply.
     *
     * This is what the proactive triggers (roadmap A2) will use, and it is available to scripts:
     * `sendTo('assistant.0', 'askUser', { question: 'Fenster schließen?', room: 'Küche' }, cb)`.
     */
    private async askUser(msg: {
        question?: string;
        text?: string;
        target?: string;
        room?: string;
        source?: string | string[];
        timeoutMs?: number;
    }): Promise<{ question?: string; answer?: string; timeout?: boolean; error?: string }> {
        const question = String(msg.question ?? msg.text ?? '').trim();
        if (!question) {
            return { error: 'no question provided' };
        }
        const timeoutMs = Math.max(1000, Number(msg.timeoutMs) || ASK_TIMEOUT_MS);

        // Text channel: arm the named sources only — the caller does its own output.
        const sources = (Array.isArray(msg.source) ? msg.source : msg.source ? [msg.source] : [])
            .map(s => String(s).trim())
            .filter(Boolean);
        if (sources.length) {
            this.log.info(`askUser (waiting on ${sources.join(', ')}, ${timeoutMs} ms): ${question}`);
            const answer = await this.pending.ask(sources, question, timeoutMs);
            return answer === null ? { question, timeout: true } : { question, answer };
        }

        // Voice: resolve the target before arming, so a typo doesn't leave a question hanging. A group
        // or a person resolves to several satellites — the question is asked on all of them and the
        // first answer counts, which is what asking a room full of speakers means.
        const target = (msg.target || msg.room || '').trim();
        const targetIds = this.resolveTargets(target);
        if (targetIds && !targetIds.length) {
            return { error: `unknown satellite, room or group '${target}'` };
        }
        const keys = targetIds ? targetIds.map(id => this.satDeviceById.get(id) || id) : [ANY_SOURCE];
        this.log.info(
            `askUser → ${targetIds ? targetIds.join(', ') : 'all satellites'} (${timeoutMs} ms): ${question}`,
        );
        if (!(await this.announceToSatellites(question, target || null, { listen: true }))) {
            return { error: 'question not asked — no satellite reachable' };
        }
        // Armed only now, on purpose: the answer cannot arrive before the device has played the question,
        // so arming earlier would just risk claiming an utterance that was never meant as the answer.
        const answer = await this.pending.ask(keys, question, timeoutMs);
        if (answer === null) {
            this.log.info(`askUser: no answer within ${timeoutMs} ms.`);
            return { question, timeout: true };
        }
        return { question, answer };
    }

    /**
     * Wait for the device to confirm a write, if the user asked for that (`verifyWrites`). ioBroker's
     * convention is that a command is written with `ack:false` and the device echoes the value back with
     * `ack:true` once it really happened — so without this check the assistant reports success for a
     * lamp that never answered.
     *
     * Polled rather than subscribed: a one-off poll of one state is cheap, while a temporary
     * subscription would have to be registered, routed through `onStateChange` and torn down again for
     * every single command. Returns true when it is confirmed — and also when verification is switched
     * off or impossible, because a check that cannot run must not turn into a false alarm.
     */
    private async writeConfirmed(stateId: string | undefined, expected: unknown): Promise<boolean> {
        if (!this.config.verifyWrites || !stateId) {
            return true;
        }
        const start = Date.now();
        const deadline = start + ACK_TIMEOUT_MS;
        let last: ioBroker.State | null | undefined;
        while (Date.now() < deadline) {
            await this.delay(ACK_POLL_MS);
            last = await this.getForeignStateAsync(stateId).catch(() => null);
            if (last?.ack && valuesMatch(last.val, expected)) {
                this.log.debug(`write to ${stateId} confirmed by the device.`);
                this.journal?.step({
                    stage: 'state',
                    title: `${stateId} confirmed by the device`,
                    ms: Date.now() - start,
                    data: { expected, state: last },
                });
                return true;
            }
        }
        this.journal?.step({
            stage: 'state',
            level: 'warn',
            title: `${stateId}: no confirmation within ${ACK_TIMEOUT_MS} ms`,
            ms: Date.now() - start,
            data: { expected, state: last },
        });
        this.log.warn(
            `No confirmation for ${stateId} within ${ACK_TIMEOUT_MS} ms ` +
                `(last: ${JSON.stringify(last?.val)}, ack=${String(last?.ack)}). ` +
                'If this device never acknowledges, switch "Verify device feedback" off.',
        );
        return false;
    }

    /**
     * Play the confirmation beep on the satellite a command came from. Returns false when there is nowhere
     * to play it (a text channel, or no satellite reachable) — the caller then speaks the reply instead,
     * because a confirmation nobody hears is worse than one that costs a TTS call.
     */
    private async playConfirmationTone(source: string): Promise<boolean> {
        if (this.esphome?.dialog(source)) {
            return true; // in dialog mode the satellite plays it as the reply and listens again after it
        }
        const target = this.announceTargetForSource(source);
        if (!target) {
            return false; // chat/telegram/unknown origin: there is no speaker to beep on
        }
        const routine = this.requestOrigin.getStore()?.routine;
        if (routine) {
            routine.beep = true; // the routine beeps once at its end
            return true;
        }
        const { pcm, sampleRate } = confirmationTone();
        // Priority: this is the answer to something the user just asked for, not an unsolicited noise.
        const delivered = await this.deliverPcm(pcm, sampleRate, target, true);
        return delivered > 0;
    }

    /** Execute a timer intent (set/query/cancel) from the NLU and return a spoken-style reply. */
    private executeTimerIntent(intent: NluIntent, source: string): string {
        const mgr = this.timers;
        if (!mgr) {
            return '';
        }
        const lang = this.answerLanguage();
        const ru = lang === 'ru';
        const de = lang === 'de';
        const pick = (rus: string, ger: string, eng: string): string => (ru ? rus : de ? ger : eng);

        if (intent.action === 'timerSet') {
            const info = mgr.add({
                label: intent.label || '',
                room: intent.room || '',
                source,
                duration: intent.durationSec || 0,
            });
            const dur = formatDuration(info.duration, lang);
            const tail = info.label ? ` (${info.label})` : '';
            return pick(
                `Таймер на ${dur} установлен${tail}.`,
                `Timer auf ${dur} gestellt${tail}.`,
                `Timer set for ${dur}${tail}.`,
            );
        }

        if (intent.action === 'timerCancel') {
            let victims = mgr.list();
            if (intent.room) {
                victims = victims.filter(t => t.room === intent.room);
            }
            if (intent.label) {
                const l = intent.label.toLowerCase();
                const byLabel = victims.filter(t => t.label && t.label.toLowerCase().includes(l));
                if (byLabel.length) {
                    victims = byLabel;
                }
            }
            if (!victims.length) {
                return pick('Активных таймеров нет.', 'Es laufen keine Timer.', 'There are no timers running.');
            }
            for (const t of victims) {
                mgr.cancel(t.id);
            }
            if (victims.length === 1) {
                return pick('Таймер отменён.', 'Timer abgebrochen.', 'Timer cancelled.');
            }
            return pick(
                `Отменено таймеров: ${victims.length}.`,
                `${victims.length} Timer abgebrochen.`,
                `Cancelled ${victims.length} timers.`,
            );
        }

        // timerQuery
        let list = mgr.list();
        if (intent.room) {
            list = list.filter(t => t.room === intent.room);
        }
        if (!list.length) {
            return pick('Активных таймеров нет.', 'Es laufen keine Timer.', 'There are no timers running.');
        }
        const now = Date.now();
        const parts = list.map(t => {
            const rem = formatDuration(Math.max(0, Math.round((t.fireAt - now) / 1000)), lang);
            return t.label
                ? pick(`${t.label}: ещё ${rem}`, `${t.label}: noch ${rem}`, `${t.label}: ${rem} left`)
                : pick(`ещё ${rem}`, `noch ${rem}`, `${rem} left`);
        });
        return `${parts.join(', ')}.`;
    }

    /** LLM tools for timers (set/list/cancel), appended to the MCP tool set so the cloud model can use them. */
    private buildTimerTools(): Tool[] {
        const summarize = (t: TimerInfo): Record<string, unknown> => ({
            id: t.id,
            label: t.label,
            room: t.room,
            durationSec: t.duration,
            fireAt: t.fireAt,
            remainingSec: Math.max(0, Math.round((t.fireAt - Date.now()) / 1000)),
        });
        return [
            {
                name: 'set_timer',
                description:
                    'Start a countdown timer / reminder that announces on the satellite when it expires. duration is in whole seconds; label and room are optional.',
                parameters: {
                    type: 'object',
                    properties: {
                        duration: { type: 'number', description: 'Duration in seconds (> 0)' },
                        label: { type: 'string', description: 'Optional label, e.g. "pasta"' },
                        room: { type: 'string', description: 'Optional room' },
                    },
                    required: ['duration'],
                    additionalProperties: false,
                },
                run: (args): Promise<string> => {
                    if (!this.timers) {
                        return Promise.resolve(JSON.stringify({ ok: false, error: 'timers unavailable' }));
                    }
                    const duration = Math.round(Number(args.duration) || 0);
                    if (duration <= 0) {
                        return Promise.resolve(JSON.stringify({ ok: false, error: 'duration must be > 0 seconds' }));
                    }
                    const info = this.timers.add({
                        label: String((args.label as string) || ''),
                        room: String((args.room as string) || ''),
                        source: '',
                        duration,
                    });
                    return Promise.resolve(JSON.stringify({ ok: true, data: summarize(info) }));
                },
            },
            {
                name: 'list_timers',
                description: 'List the currently running countdown timers with their remaining time.',
                parameters: { type: 'object', properties: {}, additionalProperties: false },
                run: (): Promise<string> =>
                    Promise.resolve(JSON.stringify({ ok: true, data: (this.timers?.list() || []).map(summarize) })),
            },
            {
                name: 'cancel_timer',
                description: 'Cancel a running timer by its id, or all timers when no id is given.',
                parameters: {
                    type: 'object',
                    properties: {
                        id: { type: 'string', description: 'Timer id from list_timers; omit to cancel all' },
                    },
                    additionalProperties: false,
                },
                run: (args): Promise<string> => {
                    if (!this.timers) {
                        return Promise.resolve(JSON.stringify({ ok: false, error: 'timers unavailable' }));
                    }
                    if (args.id && typeof args.id === 'string') {
                        const ok = this.timers.cancel(args.id);
                        return Promise.resolve(JSON.stringify({ ok, data: { cancelled: ok ? 1 : 0 } }));
                    }
                    const n = this.timers.cancelAll();
                    return Promise.resolve(JSON.stringify({ ok: true, data: { cancelled: n } }));
                },
            },
        ];
    }

    // ── Alarms / wake-ups at a fixed clock time (roadmap #2) ────────────────

    /**
     * Create the alarm manager and mirror it into `alarms.*` (+ per-alarm `alarms.items.<id>.*`). Like the
     * timers, states carry only the absolute `nextFireAt` — nothing is written periodically. Stale per-alarm
     * objects from a previous run are dropped before restoring the persisted list.
     */
    private async setupAlarms(): Promise<void> {
        this.alarms = new AlarmManager({
            now: () => Date.now(),
            log: this.log,
            onFire: a => this.onAlarmFired(a),
            onChange: list => void this.renderAlarms(list).catch(e => this.log.debug(`renderAlarms: ${e}`)),
        });
        this.subscribeStates('alarms.cancelAll');
        this.subscribeStates('alarms.items.*');
        await this.delObjectAsync('alarms.items', { recursive: true }).catch(() => {});
        this.alarmObjIds.clear();
        await this.restoreAlarms();
    }

    /** Restore alarms persisted in `alarms.list` across a restart (recompute next fire; drop missed one-shots). */
    private async restoreAlarms(): Promise<void> {
        if (!this.alarms) {
            return;
        }
        let arr: AlarmInfo[] = [];
        try {
            const st = await this.getStateAsync('alarms.list');
            if (typeof st?.val === 'string' && st.val) {
                arr = JSON.parse(st.val) as AlarmInfo[];
            }
        } catch (e) {
            this.log.debug(`restoreAlarms parse failed: ${(e as Error).message}`);
        }
        if (!Array.isArray(arr) || !arr.length) {
            await this.renderAlarms([]);
            return;
        }
        const { restored, dropped } = this.alarms.restore(arr);
        if (restored) {
            this.log.info(`Restored ${restored} alarm(s) after restart.`);
        }
        if (dropped) {
            this.log.info(`Dropped ${dropped} one-shot alarm(s) that were due while the adapter was down.`);
        }
    }

    /** Mirror the alarm list into the summary states and the per-alarm `alarms.items.<id>` objects. */
    private async renderAlarms(list: AlarmInfo[]): Promise<void> {
        const upcoming = list.filter(a => a.enabled && a.nextFireAt);
        const next = upcoming[0];
        await this.setStateAsync('alarms.count', { val: list.length, ack: true });
        await this.setStateAsync('alarms.list', { val: JSON.stringify(list), ack: true });
        await this.setStateAsync('alarms.nextAlarm', { val: next ? next.nextFireAt : 0, ack: true });
        await this.setStateAsync('alarms.nextLabel', {
            val: next ? next.label || formatClock(next.hour, next.minute) : '',
            ack: true,
        });

        const wanted = new Set(list.map(a => a.id));
        for (const id of [...this.alarmObjIds]) {
            if (!wanted.has(id)) {
                await this.delObjectAsync(`alarms.items.${id}`, { recursive: true }).catch(() => {});
                this.alarmObjIds.delete(id);
            }
        }
        if (list.length) {
            await this.setObjectNotExistsAsync('alarms.items', {
                type: 'channel',
                common: { name: 'Alarms' },
                native: {},
            });
        }
        for (const a of list) {
            await this.ensureAlarmObject(a);
        }
    }

    /** Create (once) and update the `alarms.items.<id>.*` states for a single alarm. */
    private async ensureAlarmObject(a: AlarmInfo): Promise<void> {
        const base = `alarms.items.${a.id}`;
        if (!this.alarmObjIds.has(a.id)) {
            await this.setObjectNotExistsAsync(base, {
                type: 'channel',
                common: { name: a.label || `Alarm ${formatClock(a.hour, a.minute)}` },
                native: {},
            });
            const mk = (sub: string, common: ioBroker.StateCommon): Promise<unknown> =>
                this.setObjectNotExistsAsync(`${base}.${sub}`, { type: 'state', common, native: {} });
            await mk('label', { name: 'Label', type: 'string', role: 'text', read: true, write: false });
            await mk('room', { name: 'Room', type: 'string', role: 'text', read: true, write: false });
            await mk('time', { name: 'Time (HH:MM)', type: 'string', role: 'text', read: true, write: false });
            await mk('weekdays', {
                name: 'Weekdays (0=Sun..6=Sat, empty=once)',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            });
            await mk('nextFireAt', { name: 'Next fire', type: 'number', role: 'value.time', read: true, write: false });
            await mk('enabled', {
                name: 'Enabled',
                type: 'boolean',
                role: 'switch.enable',
                read: true,
                write: true,
                def: true,
            });
            await mk('delete', {
                name: 'Delete this alarm',
                type: 'boolean',
                role: 'button',
                read: false,
                write: true,
                def: false,
            });
            this.alarmObjIds.add(a.id);
        }
        await this.setStateAsync(`${base}.label`, { val: a.label, ack: true });
        await this.setStateAsync(`${base}.room`, { val: a.room, ack: true });
        await this.setStateAsync(`${base}.time`, { val: formatClock(a.hour, a.minute), ack: true });
        await this.setStateAsync(`${base}.weekdays`, { val: a.weekdays.join(','), ack: true });
        await this.setStateAsync(`${base}.nextFireAt`, { val: a.nextFireAt, ack: true });
        await this.setStateAsync(`${base}.enabled`, { val: a.enabled, ack: true });
    }

    /** An alarm fired: record it, play the jingle (if any) and speak the announcement on the origin satellite. */
    private onAlarmFired(a: AlarmInfo): void {
        this.log.info(`Alarm fired: "${a.label || formatClock(a.hour, a.minute)}"${a.room ? ` (${a.room})` : ''}`);
        this.setStateAsync('alarms.lastFired', { val: a.label || formatClock(a.hour, a.minute), ack: true }).catch(
            () => {},
        );
        const announce = this.config.alarmAnnounce !== false;
        const lang = String(this.config.voiceLanguage || this.language || 'en');
        const ru = lang === 'ru';
        const de = lang === 'de';
        const pick = (rus: string, ger: string, eng: string): string => (ru ? rus : de ? ger : eng);
        const clock = formatClock(a.hour, a.minute);
        const spoken = formatSpokenTime(a.hour, a.minute, lang);
        const msg = a.label
            ? pick(`Будильник: ${a.label}.`, `Wecker: ${a.label}.`, `Alarm: ${a.label}.`)
            : pick(`Будильник, ${clock}.`, `Wecker, es ist ${spoken}.`, `Alarm, it is ${clock}.`);
        const target = this.announceTargetForSource(a.source);
        this.fireEffects(this.config.alarmSound || '', announce, msg, target);
    }

    /** Execute an alarm intent (set/query/cancel) from the NLU and return a spoken-style reply. */
    private executeAlarmIntent(intent: NluIntent, source: string): string {
        const mgr = this.alarms;
        if (!mgr) {
            return '';
        }
        const lang = this.answerLanguage();
        const ru = lang === 'ru';
        const de = lang === 'de';
        const pick = (rus: string, ger: string, eng: string): string => (ru ? rus : de ? ger : eng);

        if (intent.action === 'alarmSet') {
            const info = mgr.add({
                label: intent.label || '',
                room: intent.room || '',
                source,
                hour: intent.hour ?? 0,
                minute: intent.minute ?? 0,
                weekdays: intent.weekdays || [],
            });
            const clock = formatClock(info.hour, info.minute);
            const rec = formatWeekdays(info.weekdays, lang);
            const when = rec ? ` (${rec})` : '';
            return pick(
                `Будильник на ${clock}${when} установлен.`,
                `Wecker auf ${formatSpokenTime(info.hour, info.minute, lang)}${when} gestellt.`,
                `Alarm set for ${clock}${when}.`,
            );
        }

        if (intent.action === 'alarmCancel') {
            let victims = mgr.list();
            if (intent.room) {
                victims = victims.filter(a => a.room === intent.room);
            }
            if (intent.label) {
                const l = intent.label.toLowerCase();
                const byLabel = victims.filter(a => a.label && a.label.toLowerCase().includes(l));
                if (byLabel.length) {
                    victims = byLabel;
                }
            }
            if (!victims.length) {
                return pick('Будильников нет.', 'Es sind keine Wecker gestellt.', 'There are no alarms set.');
            }
            for (const a of victims) {
                mgr.cancel(a.id);
            }
            if (victims.length === 1) {
                return pick('Будильник удалён.', 'Wecker gelöscht.', 'Alarm deleted.');
            }
            return pick(
                `Удалено будильников: ${victims.length}.`,
                `${victims.length} Wecker gelöscht.`,
                `Deleted ${victims.length} alarms.`,
            );
        }

        // alarmQuery
        let list = mgr.list();
        if (intent.room) {
            list = list.filter(a => a.room === intent.room);
        }
        if (!list.length) {
            return pick('Будильников нет.', 'Es sind keine Wecker gestellt.', 'There are no alarms set.');
        }
        const parts = list.map(a => {
            const clock = formatClock(a.hour, a.minute);
            const rec = formatWeekdays(a.weekdays, lang);
            const off = a.enabled ? '' : pick(' (выкл.)', ' (aus)', ' (off)');
            const base = a.label ? `${a.label}: ${clock}` : clock;
            return rec ? `${base} ${rec}${off}` : `${base}${off}`;
        });
        return `${parts.join(', ')}.`;
    }

    /** LLM tools for alarms (set/list/cancel), appended to the MCP tool set. */
    private buildAlarmTools(): Tool[] {
        const summarize = (a: AlarmInfo): Record<string, unknown> => ({
            id: a.id,
            label: a.label,
            room: a.room,
            time: formatClock(a.hour, a.minute),
            weekdays: a.weekdays,
            enabled: a.enabled,
            nextFireAt: a.nextFireAt,
        });
        return [
            {
                name: 'set_alarm',
                description:
                    'Set an alarm / wake-up at a fixed clock time that announces on the satellite. hour 0-23, minute 0-59; weekdays is an optional array (0=Sunday..6=Saturday) for a recurring alarm (empty = one-shot at the next occurrence); label and room are optional.',
                parameters: {
                    type: 'object',
                    properties: {
                        hour: { type: 'number', description: 'Hour 0-23' },
                        minute: { type: 'number', description: 'Minute 0-59' },
                        weekdays: {
                            type: 'array',
                            items: { type: 'number' },
                            description: '0=Sunday..6=Saturday; omit/empty for a one-shot alarm',
                        },
                        label: { type: 'string' },
                        room: { type: 'string' },
                    },
                    required: ['hour', 'minute'],
                    additionalProperties: false,
                },
                run: (args): Promise<string> => {
                    if (!this.alarms) {
                        return Promise.resolve(JSON.stringify({ ok: false, error: 'alarms unavailable' }));
                    }
                    const hour = Number(args.hour);
                    const minute = Number(args.minute);
                    if (!Number.isFinite(hour) || !Number.isFinite(minute)) {
                        return Promise.resolve(JSON.stringify({ ok: false, error: 'hour and minute are required' }));
                    }
                    const weekdays = Array.isArray(args.weekdays) ? (args.weekdays as unknown[]).map(Number) : [];
                    const info = this.alarms.add({
                        label: String((args.label as string) || ''),
                        room: String((args.room as string) || ''),
                        source: '',
                        hour,
                        minute,
                        weekdays,
                    });
                    return Promise.resolve(JSON.stringify({ ok: true, data: summarize(info) }));
                },
            },
            {
                name: 'list_alarms',
                description: 'List the configured alarms with their time, recurrence and next fire.',
                parameters: { type: 'object', properties: {}, additionalProperties: false },
                run: (): Promise<string> =>
                    Promise.resolve(JSON.stringify({ ok: true, data: (this.alarms?.list() || []).map(summarize) })),
            },
            {
                name: 'cancel_alarm',
                description: 'Delete an alarm by its id, or all alarms when no id is given.',
                parameters: {
                    type: 'object',
                    properties: {
                        id: { type: 'string', description: 'Alarm id from list_alarms; omit to delete all' },
                    },
                    additionalProperties: false,
                },
                run: (args): Promise<string> => {
                    if (!this.alarms) {
                        return Promise.resolve(JSON.stringify({ ok: false, error: 'alarms unavailable' }));
                    }
                    if (args.id && typeof args.id === 'string') {
                        const ok = this.alarms.cancel(args.id);
                        return Promise.resolve(JSON.stringify({ ok, data: { deleted: ok ? 1 : 0 } }));
                    }
                    const n = this.alarms.cancelAll();
                    return Promise.resolve(JSON.stringify({ ok: true, data: { deleted: n } }));
                },
            },
        ];
    }

    // ── Announcements by name (roadmap B2) ──────────────────────────────────

    /**
     * Tool that lets the model speak somewhere instead of answering: "tell Denis dinner is ready", "let
     * everyone upstairs know". Without it a model can read and switch states but has no way to make a
     * speaker say something, so the configured groups and people would only be reachable from scripts.
     *
     * The configured names go into the description, because the model cannot discover them otherwise.
     */
    private buildAnnounceTool(): Tool {
        const named = describeTargets(this.announceTargets);
        return {
            name: 'announce',
            description:
                `Speak a message out loud on a voice satellite — use it when the user asks you to tell ` +
                `somebody something, or to announce something in a room. Not for answering the user: your ` +
                `normal reply is already spoken. "target" is a room, a satellite name${
                    named ? `, or one of the configured ${named}` : ''
                }; leave it out to announce everywhere.`,
            parameters: {
                type: 'object',
                properties: {
                    text: { type: 'string', description: 'What to say, as one spoken sentence' },
                    target: { type: 'string', description: 'Room, satellite, group or person (empty = all)' },
                },
                required: ['text'],
                additionalProperties: false,
            },
            run: async (args): Promise<string> => {
                // The arguments come from the model, so a non-string is simply not a text.
                const text = typeof args.text === 'string' ? args.text.trim() : '';
                if (!text) {
                    return JSON.stringify({ ok: false, error: 'no text given' });
                }
                const target = typeof args.target === 'string' ? args.target.trim() : '';
                const spoken = await this.announceToSatellites(text, target || null);
                return spoken
                    ? JSON.stringify({ ok: true, data: { spoken } })
                    : JSON.stringify({
                          ok: false,
                          error: target
                              ? `nothing was played — '${target}' is no known satellite, room or group, or it is offline`
                              : 'nothing was played — no satellite is reachable',
                      });
            },
        };
    }

    // ── YouTube on the TV (youtube-remote players) ──────────────────────────

    /** The player a request means: the named one, else the one in the requesting room, else the first. */
    private youtubePlayerFor(name?: string): YouTubePlayer | null {
        return findPlayer(this.youtubePlayers, name, this.requestOrigin.getStore()?.room || '');
    }

    /**
     * Find the device of a row that names a youtube-remote instance. Done again before every command: the
     * device id comes from the TV's screen id, so pairing the TV again replaces the device while we run.
     * false = nothing is paired with that instance.
     */
    private async resolveYouTubePlayer(player: YouTubePlayer): Promise<boolean> {
        if (!player.instance) {
            return true;
        }
        let devices: YouTubeDevice[] = [];
        try {
            const objs = await this.getForeignObjectsAsync(`${player.instance}.*`, 'device');
            devices = Object.values(objs).map(o => ({ id: o._id, name: this.youtubeDeviceName(o) }));
        } catch (e) {
            this.log.debug(`YouTube: cannot read the devices of ${player.instance}: ${(e as Error).message}`);
        }
        const device = pickDevice(devices, player);
        player.base = device?.id || '';
        player.target = device ? `${device.id}.youtube` : '';
        if (device && !player.name) {
            player.name = device.name || player.instance;
        }
        return !!device;
    }

    /** Display name of an object, in the voice language if it is translated. */
    private youtubeDeviceName(obj: ioBroker.Object): string {
        const name = obj.common?.name;
        if (typeof name === 'string') {
            return name;
        }
        const lang = String(this.config.voiceLanguage || this.language || 'en') as ioBroker.Languages;
        return name?.[lang] || name?.en || obj._id.split('.').pop() || obj._id;
    }

    /**
     * Options of the "Player" column: every youtube-remote instance (it finds its TV itself), and for an
     * instance with several paired TVs also each of them, to pin a row to one.
     */
    private async getYouTubeInstances(): Promise<{ label: string; value: string }[]> {
        const options: { label: string; value: string }[] = [];
        let instances: string[] = [];
        try {
            const view = await this.getObjectViewAsync('system', 'instance', {
                startkey: 'system.adapter.youtube-remote.',
                endkey: 'system.adapter.youtube-remote.香',
            });
            instances = (view?.rows || []).map(r => r.id.replace(/^system\.adapter\./, '')).sort();
        } catch (e) {
            this.log.warn(`getYouTubeInstances failed: ${(e as Error).message}`);
        }
        for (const instance of instances) {
            const objs = await this.getForeignObjectsAsync(`${instance}.*`, 'device').catch(() => ({}));
            const devices = Object.values(objs)
                .map(o => ({ id: o._id, name: this.youtubeDeviceName(o) }))
                .sort((a, b) => a.id.localeCompare(b.id));
            const names = devices.map(d => d.name).join(', ');
            options.push({ label: names ? `${instance} (${names})` : `${instance} (no TV paired)`, value: instance });
            if (devices.length > 1) {
                for (const d of devices) {
                    options.push({ label: `${instance} › ${d.name}`, value: d.id });
                }
            }
        }
        return options;
    }

    /**
     * "Zeig Unterdeck": every open 3D view of ioBroker.home3d flies there. Only when the sentence names a floor, a
     * room or a device that an instance of home3d lists in `home3d.N.places` (or the whole house); null otherwise,
     * and the request goes on to the other tiers. Writes `home3d.N.show` of each such instance and waits briefly for
     * a 3D view to confirm it (ack with the name it shows).
     */
    private async showIn3d(question: string, source: string): Promise<string | null> {
        const states = await this.getForeignStatesAsync('home3d.*.places').catch(() => ({}));
        const hits: { ns: string; cmd: ShowCommand }[] = [];
        for (const [id, state] of Object.entries(states ?? {})) {
            const cmd = parseShowCommand(question, parsePlaces(state?.val));
            if (cmd) {
                hits.push({ ns: id.replace(/\.places$/, ''), cmd });
            }
        }
        if (!hits.length) {
            this.journal?.step({
                stage: 'home3d',
                title: `Not a place of the 3D plan (${Object.keys(states ?? {}).length} instance(s) with places)`,
            });
            return null;
        }
        const target = hits[0].cmd.target;
        this.log.info(`3D view request understood locally: show "${target}" (source='${source}').`);
        this.journal?.note({ tier: 'nlu', detail: `home3d show ${hits[0].cmd.kind}` });
        const start = Date.now();
        for (const { ns, cmd } of hits) {
            await this.setForeignStateAsync(`${ns}.show`, cmd.target, false);
        }
        // the 3D views confirm within a moment; none open: the value stays unconfirmed
        let shown: string | null = null;
        while (!shown && Date.now() - start < HOME3D_ACK_MS) {
            await this.delay(ACK_POLL_MS);
            for (const { ns } of hits) {
                const st = await this.getForeignStateAsync(`${ns}.show`).catch(() => null);
                if (st?.ack && st.ts >= start - 50 && typeof st.val === 'string' && st.val.trim()) {
                    shown = st.val.trim();
                    break;
                }
            }
        }
        this.journal?.step({
            stage: 'home3d',
            level: shown ? undefined : 'warn',
            title: shown ? `3D view shows "${shown}"` : `No 3D view confirmed "${target}"`,
            ms: Date.now() - start,
            data: { hits, shown },
        });
        return showReply(showLanguage(question, this.answerLanguage()), shown, target);
    }

    /**
     * Find `query` on YouTube and play it on a player, switching its TV on first. The search runs before
     * anything is switched: a TV woken for a channel that does not exist would be the worst outcome.
     *
     * A TV that has to boot takes 10–30 s, so in that case the reply comes right away and the rest runs
     * in the background ({@link playWhenTvIsOn}) — over voice, half a minute of silence reads as "did not
     * hear me". An already running TV is answered only after the player acknowledged the command.
     */
    private async playYouTube(
        query: string,
        kind: YouTubeKind | 'auto',
        playerName?: string,
    ): Promise<YouTubePlayResult> {
        const lang = this.answerLanguage();
        const player = this.youtubePlayerFor(playerName);
        if (!player) {
            const names = this.youtubePlayers.map(p => p.name).join(', ');
            return { ok: false, text: youtubeReply(lang, 'unknownPlayer', { query: playerName, names }) };
        }
        if (!(await this.resolveYouTubePlayer(player))) {
            return {
                ok: false,
                player: player.name,
                text: youtubeReply(lang, 'noDevice', { instance: player.instance }),
            };
        }
        if (!this.config.allowWriteStates) {
            return { ok: false, player: player.name, text: youtubeReply(lang, 'noControl') };
        }
        let hit: YouTubeHit | null = null;
        let alternatives: YouTubeHit[] = [];
        // Unsaid kind: what is named like a channel is the channel ("spiele Sailing OceanAir auf YouTube"),
        // anything else a video search — a video search for a channel name finds some video about it.
        const searchKind: YouTubeKind = kind === 'auto' ? 'video' : kind;
        const direct = directYouTubeTarget(query, searchKind);
        if (direct) {
            hit = { kind: searchKind, id: direct, title: query };
        } else {
            try {
                if (kind === 'auto') {
                    const channels = await searchYouTube(query, 'channel', { language: lang });
                    hit = channels.find(h => isNamedChannel(h, query)) || null;
                    alternatives = channels.filter(h => h !== hit).slice(0, 3);
                }
                if (!hit) {
                    const hits = await searchYouTube(query, searchKind, { language: lang });
                    hit = pickBest(hits, query);
                    alternatives = hits.filter(h => h !== hit).slice(0, 3);
                }
            } catch (e) {
                this.log.warn(`YouTube search for "${query}" failed: ${(e as Error).message}`);
                return { ok: false, player: player.name, text: youtubeReply(lang, 'searchFailed') };
            }
            if (!hit) {
                return {
                    ok: false,
                    player: player.name,
                    text: youtubeReply(lang, 'notFound', { kind: searchKind, query, gender: this.voiceGender(lang) }),
                };
            }
        }
        const title = spokenTitle(hit);
        this.log.info(`YouTube: ${kind} "${query}" → ${hit.kind} ${hit.id} (${hit.title}) on ${player.name}.`);
        const reply = { kind: hit.kind, title, player: player.name };
        if ((await this.tvPower(player)) === 'off') {
            try {
                await this.switchTvOn(player);
            } catch (e) {
                this.log.warn(`YouTube: cannot switch ${player.power} on: ${(e as Error).message}`);
            }
            void this.playWhenTvIsOn(player, hit);
            return {
                ok: true,
                hit,
                alternatives,
                player: player.name,
                poweringOn: true,
                text: youtubeReply(lang, 'poweringOn', reply),
            };
        }
        if (await this.sendToYouTubePlayer(player, hit.id)) {
            return { ok: true, hit, alternatives, player: player.name, text: youtubeReply(lang, 'playing', reply) };
        }
        const instance = player.base.split('.').slice(0, 2).join('.');
        const alive = (await this.getForeignStateAsync(`system.adapter.${instance}.alive`).catch(() => null))?.val;
        return {
            ok: false,
            hit,
            player: player.name,
            text: alive ? youtubeReply(lang, 'noConfirm', reply) : youtubeReply(lang, 'adapterDown', { instance }),
        };
    }

    /**
     * Whether the TV of a player is on. `unknown` when there is nothing to tell it by: no power state, or
     * one that is a button — pressing a toggle button on a TV that is already on would switch it off.
     */
    private async tvPower(player: YouTubePlayer): Promise<'on' | 'off' | 'unknown'> {
        if (!player.power) {
            return 'unknown';
        }
        const obj = await this.getForeignObjectAsync(player.power).catch(() => null);
        if (!obj) {
            this.log.warn(`YouTube player ${player.name}: power state ${player.power} does not exist.`);
            return 'unknown';
        }
        const common = obj.common as ioBroker.StateCommon;
        if (common.read === false || String(common.role || '').startsWith('button')) {
            this.log.debug(`YouTube player ${player.name}: ${player.power} is a button, the TV state is unknown.`);
            return 'unknown';
        }
        const state = await this.getForeignStateAsync(player.power).catch(() => null);
        return isPowerOn(state?.val) ? 'on' : 'off';
    }

    /** Write "on" to the power state, in the type the state has. */
    private async switchTvOn(player: YouTubePlayer): Promise<void> {
        const obj = await this.getForeignObjectAsync(player.power);
        const type = (obj?.common as ioBroker.StateCommon | undefined)?.type;
        const val: ioBroker.StateValue = type === 'number' ? 1 : type === 'string' ? 'on' : true;
        await this.setForeignStateAsync(player.power, { val, ack: false });
        this.journal?.stateAccess('set_state', { id: player.power, value: val });
        this.log.info(`YouTube: switching ${player.name} on (${player.power} = ${JSON.stringify(val)}).`);
    }

    /**
     * After the TV was switched on: wait until its power state confirms (an `ack` from the TV adapter — our
     * own write already says `true`), give the TV its boot time, then play. The YouTube app is often not
     * reachable over the lounge right after boot, so a command that is not acknowledged is sent once more.
     */
    private async playWhenTvIsOn(player: YouTubePlayer, hit: YouTubeHit): Promise<void> {
        try {
            const until = Date.now() + TV_POWER_TIMEOUT_MS;
            let on = false;
            while (!on && Date.now() < until) {
                await this.delay(1000);
                const st = await this.getForeignStateAsync(player.power).catch(() => null);
                on = !!st?.ack && isPowerOn(st.val);
            }
            if (!on) {
                this.log.warn(
                    `YouTube: ${player.power} did not report "on" within ${TV_POWER_TIMEOUT_MS / 1000} s — trying to play anyway.`,
                );
            }
            await this.delay(player.delaySec * 1000);
            let ok = await this.sendToYouTubePlayer(player, hit.id);
            if (!ok) {
                await this.delay(YOUTUBE_RETRY_MS);
                ok = await this.sendToYouTubePlayer(player, hit.id);
            }
            if (ok) {
                this.log.info(`YouTube: playing ${hit.id} (${hit.title}) on ${player.name}.`);
            } else {
                this.log.warn(
                    `YouTube: ${player.name} did not take ${hit.id} after power-on. If the TV needs longer to start, raise its start delay.`,
                );
            }
        } catch (e) {
            this.log.warn(`YouTube: playing on ${player.name} failed: ${(e as Error).message}`);
        }
    }

    /**
     * Hand a video/playlist/channel id to the player and wait for its acknowledgement: youtube-remote acks
     * `youtube` (back to '') only once the TV took the command, and leaves it unacknowledged on failure.
     */
    private async sendToYouTubePlayer(player: YouTubePlayer, id: string): Promise<boolean> {
        await this.setForeignStateAsync(player.target, { val: id, ack: false });
        this.journal?.stateAccess('set_state', { id: player.target, value: id });
        const until = Date.now() + YOUTUBE_ACK_TIMEOUT_MS;
        while (Date.now() < until) {
            await this.delay(250);
            if ((await this.getForeignStateAsync(player.target).catch(() => null))?.ack) {
                return true;
            }
        }
        return false;
    }

    /** A play result as tool / sendTo data: without the internal objects, with the alternatives as titles. */
    private youtubeResultData(res: YouTubePlayResult): Record<string, unknown> {
        return {
            ok: res.ok,
            text: res.text,
            ...(res.player ? { player: res.player } : {}),
            ...(res.hit ? { kind: res.hit.kind, id: res.hit.id, title: res.hit.title } : {}),
            ...(res.hit?.channel ? { channel: res.hit.channel } : {}),
            ...(res.poweringOn ? { poweringOn: true } : {}),
            ...(res.alternatives?.length
                ? { otherResults: res.alternatives.map(h => ({ id: h.id, title: h.title })) }
                : {}),
        };
    }

    /**
     * LLM tools for the YouTube players: `play_youtube` (search + power-on + play) and `youtube_player`
     * (pause, skip, volume, what is playing). The configured names go into the descriptions, the model
     * cannot discover them otherwise.
     */
    private buildYouTubeTools(): Tool[] {
        const names = this.youtubePlayers.map((p, i) => (i === 0 ? `${p.name} (default)` : p.name)).join(', ');
        const playerParam = {
            type: 'string',
            description: `Player name or room: ${names}. Leave it out for the player in the room the user is in, else the default.`,
        };
        const play: Tool = {
            name: 'play_youtube',
            description:
                'Play something from YouTube on the TV: finds the channel, video or playlist by name, switches ' +
                'the TV on if it is off and starts playing. Use this for every "play … on YouTube", ' +
                '"spiele den Kanal …", "zeig das Video …" — never write the player states yourself. kind ' +
                '"channel" plays the newest uploads of a channel. The reply text of the result can be said as is; ' +
                'otherResults are the next search hits, offer them if the user says it was the wrong one ' +
                '(pass the id as query to play one). A music clip ("spiel den Clip …"): query = title and artist, ' +
                'kind "video"; an album: kind "playlist".',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'Name of the channel, title of the video/playlist, a search phrase, or an id/URL',
                    },
                    kind: {
                        type: 'string',
                        enum: ['channel', 'video', 'playlist'],
                        description: 'Leave it out if the user did not say: a channel of that name wins, else videos',
                    },
                    player: playerParam,
                },
                required: ['query'],
                additionalProperties: false,
            },
            run: async (args): Promise<string> => {
                const query = typeof args.query === 'string' ? args.query.trim() : '';
                if (!query) {
                    return JSON.stringify({ ok: false, error: 'no query given' });
                }
                const kind =
                    args.kind === 'channel' || args.kind === 'playlist' || args.kind === 'video' ? args.kind : 'auto';
                const player = typeof args.player === 'string' ? args.player : undefined;
                return JSON.stringify(this.youtubeResultData(await this.playYouTube(query, kind, player)));
            },
        };
        const control: Tool = {
            name: 'youtube_player',
            description:
                'Control a YouTube player or ask what it plays: action play (resume), pause, next, previous, ' +
                'volume (with "volume" 0-100), mute, unmute, or status (title, channel, play state, TV power).',
            parameters: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['play', 'pause', 'next', 'previous', 'volume', 'mute', 'unmute', 'status'],
                    },
                    volume: { type: 'number', description: 'Volume 0-100, only for action volume' },
                    player: playerParam,
                },
                required: ['action'],
                additionalProperties: false,
            },
            run: async (args): Promise<string> => {
                const player = this.youtubePlayerFor(typeof args.player === 'string' ? args.player : undefined);
                if (!player) {
                    return JSON.stringify({ ok: false, error: `unknown player, known are: ${names}` });
                }
                if (!(await this.resolveYouTubePlayer(player))) {
                    return JSON.stringify({ ok: false, error: `no TV is paired with ${player.instance}` });
                }
                const action = typeof args.action === 'string' ? args.action : '';
                if (action === 'status') {
                    const ids = ['title', 'artist', 'state', 'connected', 'volume'].map(s => `${player.base}.${s}`);
                    const states: Record<string, ioBroker.State> = await this.getForeignStatesAsync(
                        `${player.base}.*`,
                    ).catch(() => ({}));
                    const val = (i: number): unknown => states[ids[i]]?.val ?? null;
                    const power = await this.tvPower(player);
                    return JSON.stringify({
                        ok: true,
                        data: {
                            player: player.name,
                            title: val(0),
                            channel: val(1),
                            state: ({ 0: 'paused', 1: 'playing', 2: 'stopped' } as Record<string, string>)[
                                String(val(2))
                            ],
                            connected: val(3),
                            volume: val(4),
                            ...(power !== 'unknown' ? { tv: power } : {}),
                        },
                    });
                }
                if (!this.config.allowWriteStates) {
                    return JSON.stringify({ ok: false, error: 'device control is disabled in the settings' });
                }
                let id: string;
                let value: ioBroker.StateValue;
                if (action === 'volume') {
                    const v = Number(args.volume);
                    if (!Number.isFinite(v)) {
                        return JSON.stringify({ ok: false, error: 'volume 0-100 needed' });
                    }
                    id = `${player.base}.volume`;
                    value = Math.min(100, Math.max(0, Math.round(v)));
                } else if (action === 'mute' || action === 'unmute') {
                    id = `${player.base}.muted`;
                    value = action === 'mute';
                } else if (['play', 'pause', 'next', 'previous'].includes(action)) {
                    id = `${player.base}.${action === 'previous' ? 'prev' : action}`;
                    value = true;
                } else {
                    return JSON.stringify({ ok: false, error: `unknown action '${action}'` });
                }
                await this.setForeignStateAsync(id, { val: value, ack: false });
                this.journal?.stateAccess('set_state', { id, value });
                return JSON.stringify({ ok: true, data: { player: player.name, [action]: value } });
            },
        };
        return [play, control];
    }

    // ── Music: Spotify through spotify-premium, songs on the TV through YouTube ──

    /**
     * Where a request without a said service plays: on the named player (a Spotify player first, then a TV), else
     * on Spotify if there is a Spotify player, else on the TV.
     */
    private musicServiceForPlayer(name?: string): MusicService {
        if (name && !findPlayer(this.musicPlayers, name) && findPlayer(this.youtubePlayers, name)) {
            return 'youtube';
        }
        return this.musicPlayers.length ? 'spotify' : 'youtube';
    }

    /** The service a parsed request goes to; null when that service has no player (the request goes on). */
    private musicServiceFor(cmd: MusicCommand): MusicService | null {
        const service = cmd.service || this.musicServiceForPlayer(cmd.player);
        const players = service === 'spotify' ? this.musicPlayers : this.youtubePlayers;
        return players.length ? service : null;
    }

    /**
     * Play music: on a Spotify Connect device through spotify-premium, or — for a TV — as a YouTube search
     * (a song is a video "title artist", an album a playlist). The answer is the data of the tool and sendTo.
     */
    private async playMusicRequest(
        req: MusicRequest,
        playerName?: string,
        service?: MusicService,
    ): Promise<{ ok: boolean; text: string } & Record<string, unknown>> {
        const target = service || this.musicServiceForPlayer(playerName);
        if (target === 'youtube') {
            if (!this.youtubePlayers.length) {
                return { ok: false, service: target, text: 'no YouTube player is configured' };
            }
            const yt = youtubeMusicQuery(req);
            const res = await this.playYouTube(yt.query, yt.kind, playerName);
            return { service: target, ...this.youtubeResultData(res), ok: res.ok, text: res.text };
        }
        if (!this.musicPlayers.length) {
            return { ok: false, service: target, text: 'no Spotify player is configured' };
        }
        const res = await this.playSpotify(req, playerName);
        return { service: target, ...musicResultData(res), ok: res.ok, text: res.text };
    }

    /** A message to the adapter of a music player: spotify-premium's own, or the commands of the shared catalog. */
    private askMusicOf(player: MusicPlayer, command: string, message: Record<string, unknown>): Promise<unknown> {
        return player.standard
            ? this.askMusicStandard(player.instance, command, message)
            : this.askSpotify(player.instance, command, message);
    }

    /** Find something on Spotify and play it on a music player. */
    private async playSpotify(req: MusicRequest, playerName?: string): Promise<MusicPlayResult> {
        const lang = this.answerLanguage();
        const origin = this.requestOrigin.getStore();
        // without a named player the device that was spoken to plays
        const player = playerFor(this.musicPlayers, playerName, {
            satellite: origin?.satellite || '',
            names: origin?.source ? [origin.source] : [],
            room: origin?.room || '',
        });
        if (!player) {
            const names = this.musicPlayers.map(p => p.name).join(', ');
            return playerName?.trim()
                ? { ok: false, text: musicReply(lang, 'unknownPlayer', { query: playerName, names }) }
                : { ok: false, reason: 'NO_PLAYER_HERE', text: musicReply(lang, 'notHere', { names }) };
        }
        if (!this.config.allowWriteStates) {
            return { ok: false, player: player.name, text: musicReply(lang, 'noControl') };
        }
        const res = await playMusic(req, player, {
            ask: (command, message) => this.askMusicOf(player, command, message),
            language: lang,
            gender: this.voiceGender(lang),
            sayPlayer: this.musicPlayers.length > 1,
        });
        const what = `${req.kind} "${req.query}"${req.artist ? ` by "${req.artist}"` : ''}`;
        if (res.ok) {
            this.log.info(
                `Music: ${what} → ${res.hit?.uri} (${res.hit?.name}) on ${player.name} (${player.instance}${res.device ? `, ${res.device}` : ''}).`,
            );
        } else {
            this.log.info(`Music: ${what} on ${player.name} (${player.instance}) failed: ${res.reason}.`);
        }
        return res;
    }

    // ── Shared commands of other adapters (HELP.md) ─────────────────────────────

    /** Ask `help` of every instance again, forget the lists, and find the music players of other adapters. */
    private async refreshStandards(): Promise<void> {
        if (!this.standards) {
            return;
        }
        await this.standards.refresh();
        this.standardLists.clear();
        await this.refreshDiscoveredMusic();
    }

    /**
     * Players of instances with `media.getPlayers`, `media.search` and `media.play` that are not in the settings
     * table: "Spiel Queen im Wohnzimmer" works for them through the same search and play as for Spotify.
     */
    private async refreshDiscoveredMusic(): Promise<void> {
        const registry = this.standards;
        if (!registry) {
            return;
        }
        // not the TVs of youtube-remote: their search finds videos, which the YouTube path plays
        const tvs = new Set(this.youtubePlayers.map(p => p.instance || p.base.split('.').slice(0, 2).join('.')));
        /** A player that is a row of the settings table already */
        const inTable = (instance: string, id: string, name: string): boolean =>
            this.configuredMusicPlayers.some(
                c => c.instance === instance && !!c.device && (c.device === id || fold(c.device) === fold(name)),
            );
        const found: MusicPlayer[] = [];
        for (const play of await registry.find('media.play')) {
            const getPlayers = registry.commandOf(play.instance, 'media.getPlayers');
            if (
                tvs.has(play.instance) ||
                play.adapter === 'youtube-remote' ||
                !getPlayers ||
                !registry.has(play.instance, 'media.search')
            ) {
                continue;
            }
            const answer = await this.askStandard(getPlayers, {});
            if (standardError(answer)) {
                continue;
            }
            for (const p of listOf(answer, 'players')) {
                if (!inTable(play.instance, p.id, p.name)) {
                    found.push({
                        name: p.name,
                        instance: play.instance,
                        device: p.id,
                        room: p.room || '',
                        standard: true,
                    });
                }
            }
        }
        const key = (list: MusicPlayer[]): string => list.map(p => `${p.name}@${p.instance}`).join(',');
        if (key(found) !== key(this.discoveredMusicPlayers)) {
            this.log.info(
                found.length
                    ? `Music players of other adapters: ${found.map(p => `${p.name} (${p.instance})`).join(', ')}.`
                    : 'No music players of other adapters any more.',
            );
        }
        this.discoveredMusicPlayers = found;
    }

    /**
     * A command of the shared catalog to another instance. A stopped instance or a missing answer comes back as
     * `{error, reason}` like an error of the adapter, so the callers handle one shape. Pictures stay out of the trace.
     */
    private async askStandard(
        cmd: StandardCommand,
        message: Record<string, unknown>,
        timeoutMs = STANDARD_TIMEOUT_MS,
    ): Promise<unknown> {
        const start = Date.now();
        const title = `${cmd.instance}: ${cmd.command}${cmd.standard.endsWith(`.${cmd.command}`) ? '' : ` (${cmd.standard})`}`;
        try {
            const answer = await this.askInstance(cmd.instance, cmd.command, message, timeoutMs);
            this.journal?.step({
                stage: 'standard',
                title,
                ms: Date.now() - start,
                ...(standardError(answer) ? { level: 'warn' as const } : {}),
                data: { message: redactPictures(message), answer: redactPictures(answer) },
            });
            return answer;
        } catch (e) {
            this.journal?.step({
                stage: 'standard',
                level: 'warn',
                title: `${title} failed`,
                ms: Date.now() - start,
                data: { message: redactPictures(message), error: (e as Error).message },
            });
            return { error: (e as Error).message, reason: 'NOT_CONNECTED' };
        }
    }

    /** What all instances with a list command name (cameras, screens, recipients), reused for a minute. */
    private async standardItems(standard: string, key: string): Promise<StandardItem[]> {
        const cached = this.standardLists.get(standard);
        if (cached && Date.now() - cached.ts < STANDARD_LIST_MS) {
            return cached.items;
        }
        const cmds = (await this.standards?.find(standard)) || [];
        const lists = await Promise.all(
            cmds.map(async cmd => {
                const answer = await this.askStandard(cmd, {});
                return standardError(answer) ? [] : listOf(answer, key).map(i => ({ ...i, instance: cmd.instance }));
            }),
        );
        const items = lists.flat();
        this.standardLists.set(standard, { ts: Date.now(), items });
        return items;
    }

    /**
     * Quick commands for the families of the shared catalog, without a model: "Ruf Anna an", "Schick mir ein Bild
     * der Haustür", "Zeige die Einfahrt auf dem Fernseher". Null when no instance offers the family or the names fit
     * nothing — the request goes on to the other tiers.
     */
    private async quickCommand(question: string): Promise<string | null> {
        if (!this.standards) {
            return null;
        }
        const call = parseCallCommand(question);
        if (call) {
            const res = await this.quickCall(call);
            if (res !== null) {
                return res;
            }
        }
        const picture = parsePictureCommand(question);
        if (picture) {
            const res = await this.quickPicture(picture);
            if (res !== null) {
                return res;
            }
        }
        const show = parseShowOnCommand(question);
        if (show) {
            const res = await this.quickShow(show);
            if (res !== null) {
                return res;
            }
        }
        return null;
    }

    /** "Ruf Anna an": `phone.call` of the first instance that knows the name (asterisk-docker, tr-064 …). */
    private async quickCall(call: CallCommand): Promise<string | null> {
        const phones = (await this.standards?.find('phone.call')) || [];
        if (!phones.length) {
            return null;
        }
        const lang = call.language;
        this.journal?.note({ tier: 'nlu', detail: 'phone.call' });
        const room = this.requestOrigin.getStore()?.room || '';
        const unknown: string[] = [];
        for (const phone of phones) {
            let to = call.to;
            let err = standardError(await this.askStandard(phone, { to, ...(room ? { room } : {}) }));
            if (err?.reason === 'NOT_FOUND' && err.candidates.length) {
                // "Позвони Анне": the adapter knows "Анна"
                const fits = err.candidates.filter(c => nameFits(to, c));
                if (fits.length > 1) {
                    return quickReply(lang, 'whichCallee', { names: fits });
                }
                if (fits.length === 1) {
                    to = fits[0];
                    err = standardError(await this.askStandard(phone, { to, ...(room ? { room } : {}) }));
                }
            }
            if (!err) {
                this.log.info(`Phone call to "${to}" through ${phone.instance}.`);
                return quickReply(lang, 'calling', { name: to });
            }
            if (err.reason === 'AMBIGUOUS') {
                return quickReply(lang, 'whichCallee', { names: err.candidates });
            }
            if (err.reason !== 'NOT_FOUND') {
                return quickReply(lang, 'callFailed', { name: to, error: err.error });
            }
            unknown.push(...err.candidates);
        }
        return quickReply(lang, 'unknownCallee', { name: call.to, names: [...new Set(unknown)].slice(0, 8) });
    }

    /** The current picture of a camera as a data URL (`camera.snapshot` of the instance that listed it). */
    private async cameraPicture(camera: StandardItem): Promise<{ data: string } | { error: string }> {
        const snap = this.standards?.commandOf(camera.instance, 'camera.snapshot');
        if (!snap) {
            return { error: `${camera.instance} cannot take a snapshot` };
        }
        const answer = await this.askStandard(snap, { camera: camera.id });
        const err = standardError(answer);
        if (err) {
            return { error: err.error };
        }
        const data = pictureOf(answer);
        return data ? { data } : { error: 'the answer carries no picture' };
    }

    /** The camera a request names; a reply when it names one that does not exist or several. */
    private async findCamera(
        said: string,
        cameraWord: boolean,
        lang: string,
    ): Promise<{ camera: StandardItem } | { reply: string } | null> {
        const cameras = await this.standardItems('camera.getCameras', 'cameras');
        const hits = said ? pickNamed(cameras, said) : cameras.length === 1 ? cameras : [];
        if (hits.length > 1) {
            return { reply: quickReply(lang, 'whichCamera', { names: hits.map(c => c.name) }) };
        }
        if (hits.length === 1) {
            return { camera: hits[0] };
        }
        return cameraWord && cameras.length
            ? { reply: quickReply(lang, 'unknownCamera', { name: said, names: cameras.map(c => c.name) }) }
            : null;
    }

    /**
     * Where a picture goes: "mir" = the chat the request came from (Telegram …), else the default recipient of the
     * first messenger; a name = a recipient of `message.getRecipients`.
     */
    private async messageTarget(
        recipient: string,
        sends: StandardCommand[],
        lang: string,
    ): Promise<{ cmd: StandardCommand; recipient: string; name: string } | { reply: string }> {
        const origin = this.requestOrigin.getStore();
        if (recipient === 'me') {
            const own = origin?.caller ? sends.find(c => c.instance === origin.caller) : undefined;
            return own
                ? { cmd: own, recipient: origin?.recipient || '', name: '' }
                : { cmd: sends[0], recipient: '', name: '' };
        }
        const known = await this.standardItems('message.getRecipients', 'recipients');
        const hit = pickNamed(known, recipient).find(r => sends.some(c => c.instance === r.instance));
        const cmd = hit && sends.find(c => c.instance === hit.instance);
        if (hit && cmd) {
            return { cmd, recipient: hit.id, name: hit.name };
        }
        if (known.length) {
            return {
                reply: quickReply(lang, 'unknownRecipient', {
                    name: recipient,
                    names: known.map(r => r.name).slice(0, 8),
                }),
            };
        }
        return { cmd: sends[0], recipient, name: recipient };
    }

    /** Send a camera picture with `message.send`; the reply to the user. */
    private async sendPicture(
        camera: StandardItem,
        target: { cmd: StandardCommand; recipient: string; name: string },
        lang: string,
    ): Promise<string> {
        const picture = await this.cameraPicture(camera);
        if ('error' in picture) {
            return quickReply(lang, 'pictureFailed', { what: camera.name, error: picture.error });
        }
        const err = standardError(
            await this.askStandard(
                target.cmd,
                { text: camera.name, file: picture.data, ...(target.recipient ? { recipient: target.recipient } : {}) },
                30000,
            ),
        );
        if (err) {
            return quickReply(lang, 'pictureFailed', { what: camera.name, error: err.error });
        }
        this.log.info(
            `Picture of "${camera.name}" (${camera.instance}) sent through ${target.cmd.instance}${target.recipient ? ` to "${target.recipient}"` : ''}.`,
        );
        return quickReply(lang, 'pictureSent', {
            name: target.name,
            what: camera.name,
            gender: this.voiceGender(lang),
        });
    }

    /** "Schick mir ein Bild der Haustür": `camera.snapshot` of the camera, `message.send` with the picture. */
    private async quickPicture(cmd: PictureCommand): Promise<string | null> {
        const registry = this.standards;
        if (!registry) {
            return null;
        }
        const sends = await registry.find('message.send');
        if (!sends.length || !(await registry.find('camera.snapshot')).length) {
            return null;
        }
        const lang = cmd.language;
        const found = await this.findCamera(cmd.camera, cmd.cameraWord, lang);
        if (!found) {
            return null;
        }
        this.journal?.note({ tier: 'nlu', detail: 'camera.snapshot → message.send' });
        if ('reply' in found) {
            return found.reply;
        }
        const target = await this.messageTarget(cmd.recipient, sends, lang);
        return 'reply' in target ? target.reply : this.sendPicture(found.camera, target, lang);
    }

    /** The screens of all `screen.show` instances; an instance without `screen.getScreens` is one screen. */
    private async screenList(shows: StandardCommand[]): Promise<StandardItem[]> {
        const listed = await this.standardItems('screen.getScreens', 'screens');
        const unlisted = shows
            .filter(s => !listed.some(l => l.instance === s.instance))
            .map(s => ({ id: '', name: s.adapter, raw: {}, instance: s.instance }));
        return [...listed.filter(l => shows.some(s => s.instance === l.instance)), ...unlisted];
    }

    /**
     * "Zeige die Einfahrt auf dem Fernseher": `screen.show` with a camera (live, or its picture when the screen only
     * takes pictures), a view of that screen or a text. "Zeig mir die Haustür" without a screen in a messenger chat
     * sends the picture into the chat.
     */
    private async quickShow(cmd: ShowOnCommand): Promise<string | null> {
        const registry = this.standards;
        if (!registry) {
            return null;
        }
        const lang = cmd.language;
        const shows = await registry.find('screen.show');
        const origin = this.requestOrigin.getStore();
        const sends = origin?.caller ? await registry.find('message.send') : [];
        const chat = !cmd.screen ? sends.find(c => c.instance === origin?.caller) : undefined;
        if (!shows.length && !chat) {
            return null;
        }
        const target = showTarget(cmd.what);
        if (target.kind === 'text' && !target.name) {
            return null;
        }
        let camera: StandardItem | null = null;
        if (target.kind === 'camera' || target.kind === 'unknown') {
            const found = await this.findCamera(target.name, target.kind === 'camera', lang);
            if (found && 'reply' in found) {
                this.journal?.note({ tier: 'nlu', detail: 'screen.show camera' });
                return found.reply;
            }
            camera = found?.camera || null;
        }
        if (chat && camera) {
            this.journal?.note({ tier: 'nlu', detail: 'camera.snapshot → message.send' });
            return this.sendPicture(camera, { cmd: chat, recipient: origin?.recipient || '', name: '' }, lang);
        }
        if (!shows.length) {
            return null;
        }
        const screens = await this.screenList(shows);
        // what a screen can show, null = it did not say
        const kindsOf = (s: StandardItem): string[] | null =>
            Array.isArray(s.raw.kinds) ? s.raw.kinds.filter((k): k is string => typeof k === 'string') : null;
        let candidates = screens;
        if (cmd.screen) {
            candidates = pickNamed(screens, cmd.screen);
            if (!candidates.length) {
                // "Zeige mir die Temperatur im Wohnzimmer" is no screen request; with a camera or a text it is
                return camera || target.kind !== 'unknown'
                    ? quickReply(lang, 'unknownScreen', { name: cmd.screen, names: screens.map(s => s.name) })
                    : null;
            }
        }
        // a view of one of the screens: "die Ansicht Wetter", or a name only a view has
        let view = '';
        if (!camera && target.kind !== 'text') {
            const withView = candidates.filter(s => {
                const views = Array.isArray(s.raw.views)
                    ? s.raw.views.filter((v): v is string => typeof v === 'string')
                    : [];
                const hit = pickNamed(
                    views.map(v => ({ id: v, name: v })),
                    target.name,
                )[0];
                if (hit && !view) {
                    view = hit.name;
                }
                return !!hit;
            });
            if (!view) {
                return null;
            }
            candidates = withView;
        }
        // without a named screen only those that can show it count (awtrix-light and LaMetric show text only)
        const needs = camera ? ['camera', 'image'] : view ? ['view'] : ['text'];
        if (!cmd.screen) {
            const able = candidates.filter(s => {
                const kinds = kindsOf(s);
                return !kinds || needs.some(k => kinds.includes(k));
            });
            if (able.length) {
                candidates = able;
            }
        }
        let screen = candidates.length === 1 ? candidates[0] : null;
        if (!screen && origin?.room) {
            const here = candidates.filter(s => !!s.room && nameFits(origin.room, s.room));
            screen = here.length === 1 ? here[0] : null;
        }
        this.journal?.note({ tier: 'nlu', detail: `screen.show ${camera ? 'camera' : view ? 'view' : 'text'}` });
        if (!screen) {
            return quickReply(lang, 'whichScreen', { names: candidates.map(s => s.name) });
        }
        if (!this.config.allowWriteStates) {
            return quickReply(lang, 'noControl');
        }
        const show = registry.commandOf(screen.instance, 'screen.show');
        if (!show) {
            return null;
        }
        const kinds = kindsOf(screen);
        const can = (kind: string): boolean => !kinds || kinds.includes(kind);
        const what = camera?.name || view || target.name;
        const where = screen.id ? { screen: screen.id } : {};
        const asImage = async (): Promise<Record<string, unknown> | string> => {
            const picture = await this.cameraPicture(camera!);
            return 'error' in picture
                ? quickReply(lang, 'showFailed', { name: screen.name, what, error: picture.error })
                : { kind: 'image', image: picture.data, title: camera!.name };
        };
        let message: Record<string, unknown> | string;
        if (camera) {
            message = can('camera')
                ? { kind: 'camera', camera: camera.id, instance: camera.instance, title: camera.name }
                : can('image')
                  ? await asImage()
                  : quickReply(lang, 'cannotShow', { name: screen.name });
        } else if (view) {
            message = can('view') ? { kind: 'view', view } : quickReply(lang, 'cannotShow', { name: screen.name });
        } else {
            message = can('text')
                ? { kind: 'text', text: target.name }
                : quickReply(lang, 'cannotShow', { name: screen.name });
        }
        if (typeof message === 'string') {
            return message;
        }
        let kind = String(message.kind);
        let err = standardError(await this.askStandard(show, { ...where, ...message }));
        // a screen that did not say what it can: the live picture failed, its snapshot may work
        if (err?.reason === 'NOT_SUPPORTED' && camera && !kinds) {
            const image = await asImage();
            if (typeof image === 'string') {
                return image;
            }
            kind = 'image';
            err = standardError(await this.askStandard(show, { ...where, ...image }));
        }
        if (err) {
            return err.reason === 'NOT_SUPPORTED'
                ? quickReply(lang, 'cannotShow', { name: screen.name })
                : quickReply(lang, 'showFailed', { name: screen.name, what, error: err.error });
        }
        this.log.info(`Shown on "${screen.name}" (${screen.instance}): ${kind} "${what}".`);
        return quickReply(lang, 'showing', { name: screen.name, what });
    }

    /**
     * The messages of {@link playMusic} (`search`, `getPlaylists`, `play` of spotify-premium) for a player of another
     * adapter: `media.search` (the title also as `title`), `media.getMedia {list: 'playlists'}` and `media.play`.
     */
    private async askMusicStandard(
        instance: string,
        command: string,
        message: Record<string, unknown>,
    ): Promise<unknown> {
        const standard = command === 'search' ? 'media.search' : command === 'play' ? 'media.play' : 'media.getMedia';
        const cmd = this.standards?.commandOf(instance, standard);
        if (!cmd) {
            if (command === 'getPlaylists') {
                return { playlists: [] };
            }
            throw new MusicError(`${instance} offers no ${standard}`, ADAPTER_DOWN);
        }
        const msg =
            command === 'getPlaylists'
                ? { list: 'playlists', ...(message.search ? { search: message.search } : {}) }
                : command === 'search' && typeof message.track === 'string'
                  ? { ...message, title: message.track }
                  : message;
        const answer = await this.askStandard(cmd, msg);
        const err = standardError(answer);
        if (err?.reason === 'NOT_CONNECTED') {
            throw new MusicError(err.error, ADAPTER_DOWN);
        }
        if (command === 'getPlaylists' && !err) {
            const items = (answer as { items?: unknown }).items;
            return { playlists: Array.isArray(items) ? items : [] };
        }
        return answer;
    }

    /**
     * A message to spotify-premium. Throws a {@link MusicError}: {@link ADAPTER_DOWN} for a missing or stopped
     * instance, {@link OUTDATED} for a version without messages (it would never answer).
     */
    private async askSpotify(instance: string, command: string, message: Record<string, unknown>): Promise<unknown> {
        const obj = await this.getForeignObjectAsync(`system.adapter.${instance}`).catch(() => null);
        if (!obj) {
            throw new MusicError(`${instance} does not exist`, ADAPTER_DOWN);
        }
        if (spotifyTooOld(obj.common?.version)) {
            throw new MusicError(
                `${instance} is ${obj.common?.version}: messages need ${SPOTIFY_MIN_VERSION} or newer`,
                OUTDATED,
            );
        }
        const alive = (await this.getForeignStateAsync(`system.adapter.${instance}.alive`).catch(() => null))?.val;
        if (!alive) {
            throw new MusicError(`${instance} is not running`, ADAPTER_DOWN);
        }
        const start = Date.now();
        try {
            const answer = await this.sendToAsync(instance, command, message as ioBroker.MessagePayload, {
                timeout: SPOTIFY_TIMEOUT_MS,
            });
            this.journal?.step({
                stage: 'music',
                title: `${instance}: ${command}`,
                ms: Date.now() - start,
                data: { message, answer },
            });
            return answer;
        } catch (e) {
            this.journal?.step({
                stage: 'music',
                level: 'warn',
                title: `${instance}: ${command} failed`,
                ms: Date.now() - start,
                data: { message, error: (e as Error).message },
            });
            throw new MusicError(`${instance} did not answer "${command}": ${(e as Error).message}`, 'TIMEOUT');
        }
    }

    /** Options of the column "Spotify instance": every spotify-premium instance. */
    private async getSpotifyInstances(): Promise<{ label: string; value: string }[]> {
        try {
            const view = await this.getObjectViewAsync('system', 'instance', {
                startkey: 'system.adapter.spotify-premium.',
                endkey: 'system.adapter.spotify-premium.香',
            });
            const spotify = (view?.rows || [])
                .map(r => ({
                    value: r.id.replace(/^system\.adapter\./, ''),
                    old: spotifyTooOld((r.value as ioBroker.InstanceObject | undefined)?.common?.version),
                }))
                .sort((a, b) => a.value.localeCompare(b.value))
                .map(r => ({ label: r.old ? `${r.value} (too old, please update)` : r.value, value: r.value }));
            // players of other adapters that search and play by the shared catalog (music-assistant, sonos, …)
            const others = this.standards
                ? (await this.standards.find('media.play'))
                      .filter(
                          c =>
                              c.adapter !== 'spotify-premium' &&
                              c.adapter !== 'youtube-remote' &&
                              this.standards!.has(c.instance, 'media.search') &&
                              this.standards!.has(c.instance, 'media.getPlayers'),
                      )
                      .map(c => ({ label: c.instance, value: c.instance }))
                : [];
            return [...spotify, ...others];
        } catch (e) {
            this.log.warn(`getSpotifyInstances failed: ${(e as Error).message}`);
            return [];
        }
    }

    /** Choices of the column "Satellite": the satellites under `satellites.*`, '' = none. */
    private async getSatelliteChoices(): Promise<{ label: string; value: string }[]> {
        const prefix = `${this.namespace}.satellites.`;
        try {
            const channels = await this.getForeignObjectsAsync(`${prefix}*`, 'channel');
            const list = Object.values(channels)
                .filter(o => !o._id.slice(prefix.length).includes('.'))
                .map(o => {
                    const value = o._id.slice(prefix.length);
                    const name = typeof o.common?.name === 'string' ? o.common.name : value;
                    return { label: name === value ? value : `${name} (${value})`, value };
                })
                .sort((a, b) => a.label.localeCompare(b.label));
            return [{ label: '—', value: '' }, ...list];
        } catch (e) {
            this.log.warn(`getSatelliteChoices failed: ${(e as Error).message}`);
            return [];
        }
    }

    /** Suggestions of the column "Device": the Spotify Connect devices that are online now. */
    private async getSpotifyDevices(instance: unknown): Promise<(string | { label: string; value: string })[]> {
        if (typeof instance !== 'string' || !/^[\w-]+\.\d+$/.test(instance)) {
            return [];
        }
        if (!instance.startsWith('spotify-premium.')) {
            // a player of another adapter: its id is what media.play takes
            const getPlayers = this.standards?.commandOf(instance, 'media.getPlayers');
            if (!getPlayers) {
                return [];
            }
            const answer = await this.askStandard(getPlayers, {});
            return standardError(answer)
                ? []
                : listOf(answer, 'players').map(p => ({ label: p.name, value: p.id || p.name }));
        }
        try {
            const answer = (await this.askSpotify(instance, 'getDevices', {})) as { devices?: { name?: string }[] };
            return (answer?.devices || []).map(d => String(d?.name || '')).filter(Boolean);
        } catch (e) {
            this.log.debug(`getSpotifyDevices(${instance}): ${(e as Error).message}`);
            return [];
        }
    }

    /**
     * LLM tools for the music players: `play_music` (search + play on Spotify, or a song on a TV through YouTube)
     * and `music_player` (pause, skip, volume, what is playing).
     */
    private buildMusicTools(): Tool[] {
        const names = this.musicPlayers.map((p, i) => (i === 0 ? `${p.name} (default)` : p.name)).join(', ');
        const tvs = this.youtubePlayers.map(p => p.name).join(', ');
        const onTv = tvs ? `On a TV (${tvs}) the song is searched and played on YouTube instead. ` : '';
        const play: Tool = {
            name: 'play_music',
            description:
                'Play music from Spotify: finds a song, album, artist or playlist (also the playlists of the user) ' +
                'and plays it on a Spotify Connect device. Use this for every "play the song …", "spiel … von …", ' +
                `"put on some …". Give the title as query and the artist separately. ${onTv}` +
                'The reply text of the result can be said as is; otherResults are the next hits, offer them if the ' +
                'user says it was the wrong one (pass the uri as query to play one).',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'Title of the song/album, name of the playlist or artist, or a spotify: uri',
                    },
                    artist: { type: 'string', description: 'The artist of a song or album, if said' },
                    kind: {
                        type: 'string',
                        enum: ['track', 'album', 'artist', 'playlist'],
                        description:
                            'Leave it out if the user did not say: an artist/playlist/album of that name wins, else songs',
                    },
                    player: {
                        type: 'string',
                        description: `Player name or room: ${names}${tvs ? `, or a TV: ${tvs}` : ''}. Leave it out for the player in the room the user is in, else the default.`,
                    },
                },
                required: ['query'],
                additionalProperties: false,
            },
            run: async (args): Promise<string> => {
                const req = musicRequestOf(args);
                if (!req) {
                    return JSON.stringify({ ok: false, error: 'no query given' });
                }
                const player = typeof args.player === 'string' && args.player.trim() ? args.player.trim() : undefined;
                return JSON.stringify(await this.playMusicRequest(req, player));
            },
        };
        const control: Tool = {
            name: 'music_player',
            description:
                'Control Spotify or ask what it plays: action play (resume), pause, next, previous, volume (with ' +
                '"volume" 0-100) or status (song, artist, album, playlist, device, volume). Acts on the Spotify ' +
                'device that is active.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['play', 'pause', 'next', 'previous', 'volume', 'status'] },
                    volume: { type: 'number', description: 'Volume 0-100, only for action volume' },
                    player: { type: 'string', description: `Player name or room: ${names}` },
                },
                required: ['action'],
                additionalProperties: false,
            },
            run: async (args): Promise<string> => {
                const player = findPlayer(
                    this.musicPlayers,
                    typeof args.player === 'string' ? args.player : undefined,
                    this.requestOrigin.getStore()?.room || '',
                );
                if (!player) {
                    return JSON.stringify({ ok: false, error: `unknown player, known are: ${names}` });
                }
                const ns = player.instance;
                if (!(await this.getForeignStateAsync(`system.adapter.${ns}.alive`).catch(() => null))?.val) {
                    return JSON.stringify({ ok: false, error: `${ns} is not running` });
                }
                const action = typeof args.action === 'string' ? args.action : '';
                if (action === 'status') {
                    const states: Record<string, ioBroker.State> = await this.getForeignStatesAsync(
                        `${ns}.player.*`,
                    ).catch(() => ({}));
                    const val = (id: string): unknown => states[`${ns}.player.${id}`]?.val ?? null;
                    return JSON.stringify({
                        ok: true,
                        data: {
                            player: player.name,
                            playing: val('isPlaying'),
                            song: val('trackName'),
                            artist: val('artistName'),
                            album: val('album'),
                            playlist: val('playlist.name') || undefined,
                            device: val('device.name'),
                            volume: val('device.volume'),
                        },
                    });
                }
                if (!this.config.allowWriteStates) {
                    return JSON.stringify({ ok: false, error: 'device control is disabled in the settings' });
                }
                let id: string;
                let value: ioBroker.StateValue = true;
                if (action === 'volume') {
                    const v = Number(args.volume);
                    if (!Number.isFinite(v)) {
                        return JSON.stringify({ ok: false, error: 'volume 0-100 needed' });
                    }
                    id = `${ns}.player.volume`;
                    value = Math.min(100, Math.max(0, Math.round(v)));
                } else if (action === 'play' || action === 'pause') {
                    id = `${ns}.player.${action}`;
                } else if (action === 'next' || action === 'previous') {
                    id = `${ns}.player.${action === 'next' ? 'skipPlus' : 'skipMinus'}`;
                } else {
                    return JSON.stringify({ ok: false, error: `unknown action '${action}'` });
                }
                await this.setForeignStateAsync(id, { val: value, ack: false });
                this.journal?.stateAccess('set_state', { id, value });
                return JSON.stringify({ ok: true, data: { player: player.name, [action]: value } });
            },
        };
        return [play, control];
    }

    // ── Presence: who is at home (roadmap B1) ───────────────────────────────

    /**
     * Build the presence tracker from the configured states, subscribe to them and mirror the result into
     * `presence.*`. The values are read once up front, because a presence state only reports when it
     * changes — without that, the assistant would believe nobody is home until the first person moves.
     */
    private async setupPresence(): Promise<void> {
        const entries = parsePresenceRows(this.config.presence);
        this.presence = new PresenceTracker({
            entries,
            log: this.log,
            onChange: list => void this.renderPresence(list).catch(e => this.log.debug(`renderPresence: ${e}`)),
            onArrival: who => {
                this.setStateAsync('presence.lastArrival', { val: who.name, ack: true }).catch(() => {});
            },
            onDeparture: who => {
                this.setStateAsync('presence.lastDeparture', { val: who.name, ack: true }).catch(() => {});
            },
        });
        if (!entries.length) {
            return;
        }
        for (const id of this.presence.stateIds()) {
            await this.subscribeForeignStatesAsync(id).catch(e =>
                this.log.warn(`presence: cannot watch '${id}': ${(e as Error).message}`),
            );
            const st = await this.getForeignStateAsync(id).catch(() => null);
            this.presence.update(id, st?.val ?? null);
        }
        await this.renderPresence(this.presence.list());
        this.log.info(
            `Presence: ${entries.length} source(s) configured, ${this.presence.home().length} at home right now.`,
        );
    }

    /** Mirror who is at home into `presence.{anyoneHome,count,list}`. */
    private async renderPresence(list: PresenceInfo[]): Promise<void> {
        const home = list.filter(p => p.home === true && p.kind !== 'pet');
        await this.setStateAsync('presence.anyoneHome', { val: home.length > 0, ack: true });
        await this.setStateAsync('presence.count', { val: home.length, ack: true });
        await this.setStateAsync('presence.list', { val: JSON.stringify(list), ack: true });
    }

    /**
     * Who is at home, as one line for the user turn — never for the (prompt-cached) system prompt: it
     * changes with every arrival and would bust the cache, device list included. Empty when no presence
     * source is configured or nothing is known yet.
     */
    private buildPresenceContext(): string {
        if (!this.presence?.configured) {
            return '';
        }
        return buildPresencePrompt(this.presence.list(), String(this.config.voiceLanguage || this.language || 'en'));
    }

    /**
     * Should an announcement that asked to be spoken only to an occupied house be held back? With no
     * presence source configured the answer is no — "nobody configured" must not read as "nobody home",
     * or the feature would silence every announcement the moment someone ticks the box.
     */
    private emptyHouse(): boolean {
        return this.presence?.configured === true && !this.presence.anyoneHome();
    }

    // ── System notifications (roadmap A3) ───────────────────────────────────

    /**
     * Speak a system notification. The text is cleaned of ioBroker's origin prefixes and — unless the
     * severity is `direct` or rewording is switched off — reworded by the LLM into one spoken sentence
     * with a tone matching the severity, because the raw texts are written for a log viewer.
     *
     * An `alert` is delivered as a **priority** announcement, so it is heard even on a satellite set to
     * Do-Not-Disturb; everything else respects DND. Returns how many channels it reached.
     */
    private async notify(
        raw: string,
        severity: Severity,
        target: string | null = null,
        onlyWhenHome = false,
    ): Promise<number> {
        const clean = cleanupNotificationText(raw);
        if (!clean) {
            return 0;
        }
        let text = clean;
        if (severity !== 'direct' && this.config.notifyRephrase !== false && this.agent) {
            text = await this.agent.rewordNotification(
                clean,
                toneFor(severity),
                this.config.voiceLanguage || this.language || '',
                this.config.systemPrompt,
            );
        }
        this.log.info(`Notification (${severity}): ${text}`);
        this.setStateAsync('notify.last', { val: text, ack: true }).catch(() => {});
        return this.announceToSatellites(text, target, { priority: bypassesDnd(severity), onlyWhenHome });
    }

    /**
     * Handle a notification routed here by the ioBroker notification-manager (`sendNotification` message,
     * advertised through `common.supportedMessages.notifications`). Answers `{ sent }`, which tells the
     * manager whether it may mark the notification as handled — so we only claim it when it was actually
     * spoken somewhere.
     *
     * The payload shape belongs to the notification-manager and is parsed defensively
     * ({@link flattenNotification}): a changed field degrades the spoken sentence, it never throws.
     */
    private async handleSystemNotification(message: unknown): Promise<{ sent: boolean }> {
        const flat = flattenNotification(message, String(this.config.voiceLanguage || this.language || 'en'));
        if (!flat.text) {
            this.log.warn('Notification from the notification-manager had nothing to speak.');
            return { sent: false };
        }
        this.log.debug(`Notification (${flat.severity}) from category '${flat.category}': ${flat.text}`);
        const delivered = await this.notify(flat.text, flat.severity);
        return { sent: delivered > 0 };
    }

    // ── Proactive triggers (roadmap A2) ─────────────────────────────────────

    /**
     * Build the trigger engine from the configured definitions, mirror it into `triggers.*` and subscribe
     * to exactly the foreign states the conditions reference — nothing broader, because a wildcard
     * subscription on a busy system would wake this adapter for every state in the house.
     */
    private async setupTriggers(): Promise<void> {
        this.triggers = new TriggerEngine({
            now: () => Date.now(),
            log: this.log,
            getState: async id => {
                const st = await this.getForeignStateAsync(id).catch(() => null);
                return st?.val ?? undefined;
            },
            execute: def => this.executeTrigger(def),
            onChange: status => void this.renderTriggers(status).catch(e => this.log.debug(`renderTriggers: ${e}`)),
        });
        this.subscribeStates('triggers.enabled');
        this.subscribeStates('triggers.items.*');
        // Per-trigger objects are rebuilt from the configuration, so drop whatever a previous run left.
        await this.delObjectAsync('triggers.items', { recursive: true }).catch(() => {});
        this.triggerObjIds.clear();

        const master = await this.getStateAsync('triggers.enabled');
        this.triggersEnabled = master?.val !== false;
        const persisted = await this.readTriggerStatus();
        this.triggers.load(this.getTriggerDefs());
        if (persisted.length) {
            this.triggers.restore(persisted);
        }
        await this.syncTriggerSubscriptions();
        // Remember the current values before the first change arrives, so a device that re-reports an
        // unchanged value right after the start does not look like a transition.
        await this.triggers.prime();
        const n = this.triggers.list().length;
        if (n) {
            this.log.info(
                `Triggers: ${n} loaded, watching ${this.triggerStateIds.size} state(s)${this.triggersEnabled ? '' : ' — all suppressed by triggers.enabled'}.`,
            );
        }
    }

    /** The configured triggers, with the table's JSON columns parsed (see {@link parseTriggerRows}). */
    private getTriggerDefs(): TriggerDef[] {
        return parseTriggerRows(this.config.triggers, {
            rephraseDefault: this.config.triggerRephrase === true,
            warn: message => this.log.warn(message),
        });
    }

    /** Subscribe to the states the loaded triggers watch, and drop subscriptions nothing watches any more. */
    private async syncTriggerSubscriptions(): Promise<void> {
        const wanted = new Set(this.triggers?.stateIds() ?? []);
        // A presence source may be the same state a trigger watches — dropping the subscription here would
        // silently stop the presence updates too.
        const keep = new Set(this.presence?.stateIds() ?? []);
        for (const id of [...this.triggerStateIds]) {
            if (!wanted.has(id)) {
                if (!keep.has(id)) {
                    await this.unsubscribeForeignStatesAsync(id).catch(() => {});
                }
                this.triggerStateIds.delete(id);
            }
        }
        for (const id of wanted) {
            if (!this.triggerStateIds.has(id)) {
                await this.subscribeForeignStatesAsync(id).catch(e =>
                    this.log.warn(`trigger: cannot watch '${id}': ${(e as Error).message}`),
                );
                this.triggerStateIds.add(id);
            }
        }
    }

    /** Live status (enabled flag, last fire) persisted in `triggers.list`, so a restart keeps both. */
    private async readTriggerStatus(): Promise<TriggerStatus[]> {
        try {
            const st = await this.getStateAsync('triggers.list');
            if (typeof st?.val === 'string' && st.val) {
                const arr = JSON.parse(st.val);
                return Array.isArray(arr) ? (arr as TriggerStatus[]) : [];
            }
        } catch (e) {
            this.log.debug(`readTriggerStatus failed: ${(e as Error).message}`);
        }
        return [];
    }

    /** Mirror the trigger status into the summary states and the per-trigger `triggers.items.<id>` objects. */
    private async renderTriggers(status: TriggerStatus[]): Promise<void> {
        await this.setStateAsync('triggers.count', { val: status.length, ack: true });
        await this.setStateAsync('triggers.list', { val: JSON.stringify(status), ack: true });

        const wanted = new Set(status.map(t => t.id));
        for (const id of [...this.triggerObjIds]) {
            if (!wanted.has(id)) {
                await this.delObjectAsync(`triggers.items.${id}`, { recursive: true }).catch(() => {});
                this.triggerObjIds.delete(id);
            }
        }
        if (status.length) {
            await this.setObjectNotExistsAsync('triggers.items', {
                type: 'channel',
                common: { name: 'Triggers' },
                native: {},
            });
        }
        for (const t of status) {
            await this.ensureTriggerObject(t);
        }
    }

    /** Create (once) and update the `triggers.items.<id>.*` states for a single trigger. */
    private async ensureTriggerObject(t: TriggerStatus): Promise<void> {
        const base = `triggers.items.${t.id}`;
        if (!this.triggerObjIds.has(t.id)) {
            await this.setObjectNotExistsAsync(base, {
                type: 'channel',
                common: { name: t.name || t.id },
                native: {},
            });
            const mk = (sub: string, common: ioBroker.StateCommon): Promise<unknown> =>
                this.setObjectNotExistsAsync(`${base}.${sub}`, { type: 'state', common, native: {} });
            await mk('name', { name: 'Name', type: 'string', role: 'text', read: true, write: false });
            await mk('lastFired', { name: 'Last fired', type: 'number', role: 'value.time', read: true, write: false });
            await mk('nextFireAt', {
                name: 'Next scheduled fire (time triggers)',
                type: 'number',
                role: 'value.time',
                read: true,
                write: false,
            });
            await mk('pendingUntil', {
                name: 'Pending delay runs at (0 = nothing pending)',
                type: 'number',
                role: 'value.time',
                read: true,
                write: false,
            });
            await mk('enabled', {
                name: 'Enabled',
                type: 'boolean',
                role: 'switch.enable',
                read: true,
                write: true,
                def: true,
            });
            await mk('fire', {
                name: 'Run this trigger now (ignores cooldown and delay)',
                type: 'boolean',
                role: 'button',
                read: false,
                write: true,
                def: false,
            });
            this.triggerObjIds.add(t.id);
        }
        await this.setStateAsync(`${base}.name`, { val: t.name, ack: true });
        await this.setStateAsync(`${base}.lastFired`, { val: t.lastFired, ack: true });
        await this.setStateAsync(`${base}.nextFireAt`, { val: t.nextFireAt, ack: true });
        await this.setStateAsync(`${base}.pendingUntil`, { val: t.pendingUntil, ack: true });
        await this.setStateAsync(`${base}.enabled`, { val: t.enabled, ack: true });
    }

    /**
     * Run a trigger: either ask the user and act on the answer, or run its actions. The master switch
     * (`triggers.enabled`) is checked here rather than in the engine, so the schedule keeps running and
     * only the visible/audible effect is suppressed.
     */
    private async executeTrigger(def: TriggerDef): Promise<void> {
        if (!this.triggersEnabled) {
            this.log.debug(`trigger '${def.id}' suppressed — triggers.enabled is off`);
            return;
        }
        this.setStateAsync('triggers.lastFired', { val: def.name || def.id, ack: true }).catch(() => {});
        if (def.ask) {
            await this.askTrigger(def);
            return;
        }
        for (const action of effectiveActions(def)) {
            await this.runTriggerAction(def, action);
        }
    }

    /**
     * Where a trigger speaks or asks. Empty (or Hannah's `all`, which people copy from its examples) means
     * every satellite; a configured room we do not know is worth a warning, because announcing everywhere
     * instead of in one room is the kind of surprise that should not stay silent in the log.
     */
    private triggerTarget(def: TriggerDef, room: string | undefined): string | null {
        if (isBroadcast(room)) {
            return null;
        }
        const wanted = String(room).trim();
        const ids = this.resolveTargets(wanted);
        if (ids && !ids.length) {
            this.log.warn(`trigger '${def.id}': '${wanted}' is no known satellite, room or group — using all of them`);
            return null;
        }
        return wanted;
    }

    /** Ask the trigger's question, then let the first matching response rule decide what happens. */
    private async askTrigger(def: TriggerDef): Promise<void> {
        const question = await this.triggerText(def, def.ask || '');
        const target = this.triggerTarget(def, def.room);
        const result = await this.askUser({ question, target: target || undefined });
        if (result.error) {
            this.log.warn(`trigger '${def.id}': could not ask — ${result.error}`);
            return;
        }
        if (result.timeout || !result.answer) {
            this.log.info(`trigger '${def.id}': no answer — nothing done`);
            return;
        }
        const rules = def.onResponse || [];
        let fallback: TriggerResponseRule | undefined;
        for (const rule of rules) {
            const want = (rule.match || '').trim();
            if (!want) {
                fallback ??= rule; // a rule without a category is the "didn't understand" case
                continue;
            }
            if (!this.agent) {
                this.log.warn(`trigger '${def.id}': no LLM to match the answer against '${want}'`);
                break;
            }
            if (await this.agent.classify(result.answer, want)) {
                this.log.info(`trigger '${def.id}': answer matched '${want}'`);
                await this.runTriggerAction(def, rule);
                return;
            }
        }
        if (fallback) {
            await this.runTriggerAction(def, fallback);
        } else {
            this.log.info(`trigger '${def.id}': answer "${result.answer}" matched no rule`);
        }
    }

    /**
     * Speak a trigger's `say` and/or write its `setState` — shared by the actions and the response rules. Returns why
     * the state was not written ('' = all done); that is logged already.
     */
    private async runTriggerAction(
        def: TriggerDef,
        action: TriggerAction | TriggerResponseRule,
        fallbackTarget: string | null = null,
    ): Promise<string> {
        const say = (action.say || '').trim();
        if (say) {
            const room = 'room' in action ? action.room : def.room;
            // A routine speaks where it was asked for, unless the action names a room of its own.
            const target = this.triggerTarget(def, room) ?? fallbackTarget;
            await this.announceToSatellites(await this.triggerText(def, say), target);
        }
        const write = action.setState;
        if (write?.id) {
            // Deliberately gated: someone who switched device control off does not expect a trigger to
            // write states behind that setting.
            if (!this.config.allowWriteStates) {
                this.log.warn(
                    `trigger '${def.id}': not writing ${write.id} — device control is disabled in the settings`,
                );
                return `${write.id} not written: device control is disabled in the settings`;
            }
            try {
                await this.setForeignStateAsync(write.id, { val: write.value, ack: false });
                this.journal?.stateAccess('set_state', { id: write.id, value: write.value });
                this.log.info(`trigger '${def.id}': ${write.id} = ${JSON.stringify(write.value)}`);
            } catch (e) {
                this.log.warn(`trigger '${def.id}': cannot write ${write.id}: ${(e as Error).message}`);
                return `cannot write ${write.id}: ${(e as Error).message}`;
            }
        }
        return '';
    }

    /**
     * Run a routine's actions and return what to answer. They are {@link TriggerAction}s, so this borrows the
     * trigger executor — a routine really is a trigger whose condition is a spoken phrase — plus the commands in
     * words. A failing action is logged and the rest still runs: most of a "good night" is better than none of it.
     *
     * The answer is the reply the user wrote down, else what the commands answered; when there is nothing to say and
     * every action worked, [[DONE]] = the confirmation tone (if enabled, see {@link answerTracked}).
     */
    private async runRoutine(routine: Routine, source: string): Promise<string> {
        const origin = this.announceTargetForSource(source);
        const run = { beep: false };
        const answers: string[] = [];
        let failed = false;
        let spoken = false;
        for (const [i, action] of routine.actions.entries()) {
            const start = Date.now();
            try {
                if (action.command) {
                    const answer = await this.runRoutineCommand(action.command, source, run);
                    if (answer) {
                        answers.push(answer);
                    }
                }
                const problem = await this.runTriggerAction(
                    { id: `routine:${routine.name}`, when: [] },
                    action,
                    origin,
                );
                failed ||= !!problem;
                spoken ||= !!action.say;
                run.beep ||= !!action.setState;
                this.journal?.step({
                    stage: 'routine',
                    level: problem ? 'warn' : undefined,
                    title: `Routine action ${i + 1}/${routine.actions.length}${problem ? `: ${problem}` : ''}`,
                    ms: Date.now() - start,
                    data: action,
                });
            } catch (e) {
                failed = true;
                this.log.warn(`Routine '${routine.name}': an action failed — ${(e as Error).message}`);
                this.journal?.step({
                    stage: 'routine',
                    level: 'error',
                    title: `Routine action ${i + 1}/${routine.actions.length} failed: ${(e as Error).message}`,
                    ms: Date.now() - start,
                    data: { action, error: errorInfo(e) },
                });
            }
        }
        if (routine.reply) {
            // a question a command asked back is not heard, so the next utterance is no answer to it
            this.smartT2c?.forget(source);
            return routine.reply;
        }
        if (answers.length) {
            return answers.join(' ');
        }
        const tone = !!(this.config.confirmWithTone && this.config.voiceEnabled);
        return tone && run.beep && !failed && !spoken ? '[[DONE]]' : '';
    }

    /**
     * Run a command of a routine as if it had been said, through every tier but the routines. Returns its answer, ''
     * when a beep is enough (noted in `run`).
     */
    private async runRoutineCommand(command: string, source: string, run: { beep: boolean }): Promise<string> {
        const store = this.requestOrigin.getStore();
        if (!store) {
            return '';
        }
        // "Which room?" of the command before: this one is no answer to it
        this.smartT2c?.forget(source);
        this.journal?.step({ stage: 'routine', title: `Routine command: "${command}"` });
        // the pictures belong to the phrase, not to its commands
        const raw = await this.requestOrigin.run({ ...store, attachments: NO_ATTACHMENTS, routine: run }, () =>
            this.produceAnswer(command, [], source),
        );
        const answer = raw.replace(/\s*\[\[DONE\]\]\s*/gi, ' ').trim();
        if (!answer && /\[\[DONE\]\]/i.test(raw)) {
            run.beep = true;
        }
        return answer;
    }

    /** A trigger's text, optionally reworded by the LLM so a recurring announcement doesn't sound canned. */
    private async triggerText(def: TriggerDef, text: string): Promise<string> {
        if (!def.rephrase || !this.agent || !text) {
            return text;
        }
        return this.agent.rephrase(text, this.config.voiceLanguage || this.language || '', this.config.systemPrompt);
    }

    // ── Long-term memory (roadmap #6) ───────────────────────────────────────

    /** Create the memory store and mirror it into `memory.*` (+ per-entry `memory.items.<id>.*`). */
    private async setupMemory(): Promise<void> {
        this.memory = new MemoryStore({
            log: this.log,
            onChange: list => void this.renderMemory(list).catch(e => this.log.debug(`renderMemory: ${e}`)),
        });
        this.subscribeStates('memory.add');
        this.subscribeStates('memory.forget');
        this.subscribeStates('memory.clearAll');
        this.subscribeStates('memory.items.*');
        await this.delObjectAsync('memory.items', { recursive: true }).catch(() => {});
        this.memoryObjIds.clear();
        await this.restoreMemory();
    }

    /** Restore facts persisted in `memory.list` across a restart. */
    private async restoreMemory(): Promise<void> {
        if (!this.memory) {
            return;
        }
        let arr: MemoryEntry[] = [];
        try {
            const st = await this.getStateAsync('memory.list');
            if (typeof st?.val === 'string' && st.val) {
                arr = JSON.parse(st.val) as MemoryEntry[];
            }
        } catch (e) {
            this.log.debug(`restoreMemory parse failed: ${(e as Error).message}`);
        }
        const n = this.memory.restore(arr);
        if (n) {
            this.log.info(`Restored ${n} remembered fact(s).`);
        } else {
            await this.renderMemory([]);
        }
    }

    /** Mirror the fact list into the summary states and the per-entry `memory.items.<id>` objects. */
    private async renderMemory(list: MemoryEntry[]): Promise<void> {
        await this.setStateAsync('memory.count', { val: list.length, ack: true });
        await this.setStateAsync('memory.list', { val: JSON.stringify(list), ack: true });

        const wanted = new Set(list.map(e => e.id));
        for (const id of [...this.memoryObjIds]) {
            if (!wanted.has(id)) {
                await this.delObjectAsync(`memory.items.${id}`, { recursive: true }).catch(() => {});
                this.memoryObjIds.delete(id);
            }
        }
        if (list.length) {
            await this.setObjectNotExistsAsync('memory.items', {
                type: 'channel',
                common: { name: 'Remembered facts' },
                native: {},
            });
        }
        for (const e of list) {
            await this.ensureMemoryObject(e);
        }
    }

    /** Create (once) and update the `memory.items.<id>.*` states for a single fact (text is editable). */
    private async ensureMemoryObject(e: MemoryEntry): Promise<void> {
        const base = `memory.items.${e.id}`;
        if (!this.memoryObjIds.has(e.id)) {
            await this.setObjectNotExistsAsync(base, {
                type: 'channel',
                common: { name: e.key || e.text.slice(0, 40) || 'Fact' },
                native: {},
            });
            const mk = (sub: string, common: ioBroker.StateCommon): Promise<unknown> =>
                this.setObjectNotExistsAsync(`${base}.${sub}`, { type: 'state', common, native: {} });
            await mk('text', { name: 'Fact', type: 'string', role: 'text', read: true, write: true });
            await mk('key', { name: 'Key/topic', type: 'string', role: 'text', read: true, write: false });
            await mk('source', { name: 'Source', type: 'string', role: 'text', read: true, write: false });
            await mk('createdAt', { name: 'Created', type: 'number', role: 'value.time', read: true, write: false });
            await mk('delete', {
                name: 'Forget this fact',
                type: 'boolean',
                role: 'button',
                read: false,
                write: true,
                def: false,
            });
            this.memoryObjIds.add(e.id);
        }
        await this.setStateAsync(`${base}.text`, { val: e.text, ack: true });
        await this.setStateAsync(`${base}.key`, { val: e.key, ack: true });
        await this.setStateAsync(`${base}.source`, { val: e.source, ack: true });
        await this.setStateAsync(`${base}.createdAt`, { val: e.createdAt, ack: true });
    }

    /** Compact system-prompt block of remembered facts, injected before each cloud-LLM call (retrieval = all). */
    private buildMemoryContext(): string {
        if (this.config.useLongTermMemory === false || !this.memory) {
            return '';
        }
        const lang = String(this.config.voiceLanguage || this.language || 'en');
        return buildMemoryPrompt(this.memory.list(), lang);
    }

    /** LLM tools for long-term memory (remember/list/forget), appended to the MCP tool set. */
    private buildMemoryTools(): Tool[] {
        const summarize = (e: MemoryEntry): Record<string, unknown> => ({
            id: e.id,
            text: e.text,
            key: e.key,
        });
        return [
            {
                name: 'remember',
                description:
                    'Store a durable fact about the user or household to recall in later conversations (e.g. names, preferences, where things are). Use a short "key" (e.g. "daughter", "wifi") to update an existing fact instead of duplicating it. Only store lasting facts, not transient state.',
                parameters: {
                    type: 'object',
                    properties: {
                        text: { type: 'string', description: 'The fact to remember' },
                        key: { type: 'string', description: 'Optional short topic key for dedup/update' },
                    },
                    required: ['text'],
                    additionalProperties: false,
                },
                run: (args): Promise<string> => {
                    if (!this.memory || typeof args.text !== 'string') {
                        return Promise.resolve(JSON.stringify({ ok: false, error: 'memory is disabled' }));
                    }
                    const entry = this.memory.add({
                        text: args.text,
                        key: String((args.key as string) || ''),
                        source: 'llm',
                    });
                    return Promise.resolve(
                        entry
                            ? JSON.stringify({ ok: true, data: summarize(entry) })
                            : JSON.stringify({ ok: false, error: 'empty text' }),
                    );
                },
            },
            {
                name: 'list_memories',
                description: 'List the durable facts currently remembered about the user/household.',
                parameters: { type: 'object', properties: {}, additionalProperties: false },
                run: (): Promise<string> =>
                    Promise.resolve(JSON.stringify({ ok: true, data: (this.memory?.list() || []).map(summarize) })),
            },
            {
                name: 'forget',
                description:
                    'Forget a remembered fact by its id or its key. Use this when the user asks to forget something.',
                parameters: {
                    type: 'object',
                    properties: { idOrKey: { type: 'string', description: 'The fact id or key to forget' } },
                    required: ['idOrKey'],
                    additionalProperties: false,
                },
                run: (args): Promise<string> => {
                    if (!this.memory) {
                        return Promise.resolve(JSON.stringify({ ok: false, error: 'memory is disabled' }));
                    }
                    const n = this.memory.forget(String((args.idOrKey as string) || ''));
                    return Promise.resolve(JSON.stringify({ ok: n > 0, data: { forgotten: n } }));
                },
            },
        ];
    }

    // ── Weather (read a user-selected weather adapter) ──────────────────────

    /**
     * Read the configured weather adapter's states and normalize them. `value` is the settings value
     * (`weatherInstance`): a state prefix that, for Open-Meteo, includes the location device
     * (`open-meteo-weather.0.Berlin`) and for others is just the instance (`weatherunderground.0`). Returns
     * a normalized report for known adapters, or a raw (filtered) state dump for unknown ones.
     */
    private async readWeather(
        value: string,
    ): Promise<{ report?: WeatherReport; raw?: StateValues; source?: string; error?: string }> {
        const root = value.trim();
        if (!root) {
            return { error: 'no weather source configured' };
        }
        const adapter = root.split('.')[0];
        const states: StateValues = {};
        try {
            const raw = await this.getForeignStatesAsync(`${root}.*`);
            for (const [id, st] of Object.entries(raw || {})) {
                states[id] = st?.val;
            }
        } catch (e) {
            return { error: `cannot read ${root}: ${(e as Error).message}` };
        }
        const report = buildWeatherReport(adapter, root, states);
        if (report) {
            return { report };
        }
        if (WEATHER_ADAPTERS[adapter]?.kind) {
            return { error: `weather adapter "${adapter}" selected but it has no data yet — start it once` };
        }
        // Unknown adapter: return a filtered raw dump so the LLM can still try.
        const weatherish =
            /(temp|wind|humid|rain|precip|cloud|pressure|forecast|current|state|condition|weather|snow|uv)/i;
        const dump: StateValues = {};
        let n = 0;
        for (const [id, v] of Object.entries(states)) {
            if (n >= 80) {
                break;
            }
            if ((typeof v === 'number' || typeof v === 'string') && weatherish.test(id)) {
                dump[id.slice(root.length + 1)] = v;
                n++;
            }
        }
        return Object.keys(dump).length ? { raw: dump, source: adapter } : { error: 'no weather data found' };
    }

    /**
     * Compact current-weather line for the LLM, prepended to the user turn (never to the prompt-cached
     * system prompt — the values change constantly and would bust the cache, incl. the large device list,
     * on every call). Cached for {@link WEATHER_CTX_TTL}; the cache key carries source + language so a
     * settings change takes effect at once. Returns '' when no source is configured, the adapter has no
     * data yet, or it has no mapper (unknown adapters stay tool-only — a raw state dump is no prompt line).
     */
    private async buildWeatherContext(): Promise<string> {
        const value = (this.config.weatherInstance || '').trim();
        if (!value) {
            return '';
        }
        const lang = String(this.config.voiceLanguage || this.language || 'en');
        const key = `${value}|${lang}`;
        const now = Date.now();
        if (this.weatherCtx && this.weatherCtx.key === key && now - this.weatherCtx.ts < WEATHER_CTX_TTL) {
            return this.weatherCtx.text;
        }
        let text = '';
        try {
            const res = await this.readWeather(value);
            if (res.report) {
                text = buildWeatherPrompt(res.report, lang);
            } else if (res.error) {
                this.log.debug(`Weather context skipped: ${res.error}`);
            }
        } catch (e) {
            this.log.debug(`Weather context failed: ${(e as Error).message}`);
        }
        // Cache the empty result too — a missing/unmapped source must not re-read the tree every request.
        this.weatherCtx = { key, ts: now, text };
        return text;
    }

    /** Is it raining, according to the configured rain sensor? Null without a sensor or without a usable value. */
    private async readRainSensor(): Promise<boolean | null> {
        const id = (this.config.rainSensor || '').trim();
        if (!id) {
            return null;
        }
        try {
            const raining = isRaining((await this.getForeignStateAsync(id))?.val);
            if (raining === null) {
                this.log.debug(`Rain sensor ${id} has no usable value`);
            }
            return raining;
        } catch (e) {
            this.log.debug(`Cannot read the rain sensor ${id}: ${(e as Error).message}`);
            return null;
        }
    }

    /** The rain sensor as a line for the LLM, next to {@link buildWeatherContext}. Not cached: rain starts any time. */
    private async buildRainContext(): Promise<string> {
        const raining = await this.readRainSensor();
        return raining === null ? '' : `Rain sensor at the house: it is ${raining ? '' : 'not '}raining right now.`;
    }

    /** The LLM tool for weather questions (reads the configured weather adapter). */
    private buildWeatherTool(): Tool {
        return {
            name: 'get_weather',
            description:
                'Get the current weather and forecast from the configured weather station. Use this for any question about the weather, the temperature outside, rain, wind, or the forecast. Optional "when": current/today, tomorrow, or week.',
            parameters: {
                type: 'object',
                properties: {
                    when: {
                        type: 'string',
                        enum: ['current', 'today', 'tomorrow', 'week'],
                        description: 'Which period',
                    },
                },
                additionalProperties: false,
            },
            run: async (args): Promise<string> => {
                const value = (this.config.weatherInstance || '').trim();
                if (!value) {
                    return JSON.stringify({
                        ok: false,
                        error: 'No weather source configured in the assistant settings.',
                    });
                }
                const res = await this.readWeather(value);
                if (res.report) {
                    return JSON.stringify({ ok: true, data: trimReport(res.report, (args.when as string) || '') });
                }
                if (res.raw) {
                    return JSON.stringify({ ok: true, data: { source: res.source, states: res.raw } });
                }
                return JSON.stringify({ ok: false, error: res.error || 'no weather data' });
            },
        };
    }

    /**
     * List installed weather-adapter instances for the settings dropdown (selectSendTo). For Open-Meteo,
     * each configured location becomes its own option (the data is namespaced per location).
     */
    private async getWeatherInstances(): Promise<{ label: string; value: string }[]> {
        const options: { label: string; value: string }[] = [{ label: '—', value: '' }];
        const instances: Record<string, ioBroker.Object> = {};
        try {
            const view = await this.getObjectViewAsync('system', 'instance', {
                startkey: 'system.adapter.',
                endkey: 'system.adapter.香',
            });
            for (const row of view?.rows || []) {
                if (row.value) {
                    instances[row.id] = row.value;
                }
            }
        } catch (e) {
            this.log.warn(`getWeatherInstances failed: ${(e as Error).message}`);
            return options;
        }
        for (const obj of Object.values(instances)) {
            const adapter = String((obj.common as { name?: string })?.name || '');
            const meta = WEATHER_ADAPTERS[adapter];
            if (!meta) {
                continue;
            }
            const instanceId = String(obj._id).replace('system.adapter.', '');
            if (meta.perLocationProbe) {
                // Adapter namespaces data per location — list each configured location as its own option.
                const marker = `.${meta.perLocationProbe.split('.')[0]}.`;
                let found = false;
                try {
                    const rows = await this.getForeignStatesAsync(`${instanceId}.*.${meta.perLocationProbe}`);
                    for (const id of Object.keys(rows || {})) {
                        const loc = id.slice(instanceId.length + 1, id.indexOf(marker));
                        if (loc) {
                            options.push({
                                label: `${meta.label}: ${loc.replace(/_/g, ' ')}`,
                                value: `${instanceId}.${loc}`,
                            });
                            found = true;
                        }
                    }
                } catch {
                    /* fall through to the instance-level option */
                }
                if (!found) {
                    options.push({ label: `${meta.label} (${instanceId})`, value: instanceId });
                }
            } else {
                options.push({ label: `${meta.label} (${instanceId})`, value: instanceId });
            }
        }
        return options;
    }

    /** Flattened device list (name, type, room, state ids) for the admin per-device ACL component. */
    private async getDeviceList(lang?: ioBroker.Languages): Promise<DeviceListEntry[]> {
        if (!this.mcp) {
            return [];
        }
        const language = lang || this.language;
        try {
            const res = await this.mcp.callTool('list_devices', { language });
            const parsed = JSON.parse(res.text) as {
                data?: {
                    rooms?: {
                        roomName: string;
                        devicesInRoom?: {
                            deviceName?: string;
                            deviceType?: string;
                            controls?: Record<string, { stateId?: string; writable?: boolean }>;
                        }[];
                    }[];
                };
            };
            const out: DeviceListEntry[] = [];
            for (const room of parsed.data?.rooms || []) {
                for (const dev of room.devicesInRoom || []) {
                    const controls = Object.values(dev.controls || {});
                    const stateIds = controls.map(c => c.stateId).filter((x): x is string => !!x);
                    const key = deviceKey(stateIds);
                    // The multi-language editor needs the raw smartName map plus the language-independent
                    // "auto" (parent/detector) name it falls back to; `name` is the resolved display name.
                    const [name, smartName, autoName, owner] = await Promise.all([
                        this.resolveDeviceName(key, String(dev.deviceName ?? ''), language),
                        this.rawSmartName(key),
                        this.resolveParentName(key, String(dev.deviceName ?? ''), language),
                        this.nameObjectOf(key),
                    ]);
                    const named = owner?.obj.common?.name;
                    out.push({
                        key,
                        name,
                        smartName,
                        autoName,
                        autoNames:
                            named && typeof named === 'object'
                                ? Object.fromEntries(
                                      Object.entries(named).filter(
                                          (entry): entry is [string, string] => typeof entry[1] === 'string',
                                      ),
                                  )
                                : null,
                        type: String(dev.deviceType ?? ''),
                        room: String(room.roomName ?? ''),
                        stateIds,
                        writableStateIds: controls
                            .filter(c => c.writable)
                            .map(c => c.stateId)
                            .filter((x): x is string => !!x),
                    });
                }
            }
            return out;
        } catch (e) {
            this.log.warn(`getDevices failed: ${(e as Error).message}`);
            return [];
        }
    }

    /** Extract a display name from `common.smartName` (string or `{lang}` map); '' if unset/disabled. */
    private smartNameOf(obj: ioBroker.Object | null | undefined, lang?: ioBroker.Languages): string {
        const sn = (obj?.common as { smartName?: unknown } | undefined)?.smartName;
        if (!sn || sn === 'ignore' || sn === false) {
            return '';
        }
        if (typeof sn === 'string') {
            return sn;
        }
        if (typeof sn === 'object') {
            const t = sn as Record<string, string>;
            const l = lang || this.language || 'en';
            return t[l] || t.en || t.de || '';
        }
        return '';
    }

    /** Resolve a `common.name` (string or translated map) to a display string for the given language. */
    private objectName(obj: ioBroker.Object | null | undefined, id: string, lang?: ioBroker.Languages): string {
        const n = obj?.common?.name;
        if (typeof n === 'string' && n) {
            return n;
        }
        if (n && typeof n === 'object') {
            const t = n as Record<string, string>;
            const l = lang || this.language || 'en';
            return t[l] || t.en || Object.values(t)[0] || id.split('.').pop() || id;
        }
        return id.split('.').pop() || id;
    }

    /**
     * Friendly device name, resolved the same way ioBroker.iot does (`Devices.tsx#resolveDeviceDisplay`):
     * the type-detector often names an alias control after its leaf state (e.g. "SET"), so walk one level
     * up to the enclosing channel/device/**folder** and use its name; if that parent is a channel/device/
     * folder, prefer an enclosing device's name. Falls back to the detector name on any miss.
     */
    private async resolveDeviceName(stateId: string, fallback: string, lang?: ioBroker.Languages): Promise<string> {
        // 1. User-edited smartName on the primary state wins over everything.
        try {
            const own = await this.getForeignObjectAsync(stateId);
            const raw = (own?.common as { smartName?: unknown } | undefined)?.smartName;
            const sn = this.smartNameOf(own, lang);
            // …except where it has no entry for the language and falls back to English or German, while the object of
            // the device is named in it ({de: "Stehlampe", ru: "Торшер"}): a Russian request is to hear «Торшер»
            if (sn && lang && raw && typeof raw === 'object' && !(raw as Record<string, unknown>)[lang]) {
                const owner = await this.nameObjectOf(stateId);
                const named = owner?.obj.common?.name;
                if (named && typeof named === 'object' && (named as Record<string, string>)[lang]) {
                    return (named as Record<string, string>)[lang];
                }
            }
            if (sn) {
                return sn;
            }
        } catch {
            /* fall through to parent walk-up */
        }
        // 2./3. iot-style parent walk-up.
        return this.resolveParentName(stateId, fallback, lang);
    }

    /** The "auto" name: walk up to the enclosing channel/device/folder (ignores smartName). */
    private async resolveParentName(stateId: string, fallback: string, lang?: ioBroker.Languages): Promise<string> {
        const owner = await this.nameObjectOf(stateId);
        return (owner && this.objectName(owner.obj, owner.id, lang)) || fallback;
    }

    /**
     * The object whose `common.name` names the device of a state, like ioBroker.iot does: the parent, and when that is
     * a channel/device/folder inside a device, the device. Null when there is none with a name.
     */
    private async nameObjectOf(stateId: string): Promise<{ id: string; obj: ioBroker.Object } | null> {
        if (!stateId || !stateId.includes('.')) {
            return null;
        }
        const arr = stateId.split('.');
        arr.pop();
        const parentId = arr.join('.');
        if (!parentId) {
            return null;
        }
        let parent: ioBroker.Object | null | undefined;
        try {
            parent = await this.getForeignObjectAsync(parentId);
        } catch {
            return null;
        }
        if (!parent?.common?.name) {
            return null;
        }
        if (parent.type === 'channel' || parent.type === 'device' || parent.type === 'folder') {
            arr.pop();
            const grandId = arr.join('.');
            if (grandId) {
                try {
                    const grand = await this.getForeignObjectAsync(grandId);
                    if (grand?.type === 'device' && grand.common?.name) {
                        return { id: grandId, obj: grand };
                    }
                } catch {
                    /* keep the parent */
                }
            }
        }
        return { id: parentId, obj: parent };
    }

    /** The smartName of a device's state and the `common.name` of its object, for translating its name. */
    private async namedObjects(stateId: string): Promise<NamedObjects> {
        let state: ioBroker.Object | null | undefined = null;
        try {
            state = await this.getForeignObjectAsync(stateId);
        } catch {
            /* no smartName then */
        }
        const owner = await this.nameObjectOf(stateId);
        return {
            stateId,
            smartName: (state?.common as { smartName?: unknown } | undefined)?.smartName,
            nameId: owner?.id || '',
            name: owner?.obj.common?.name,
        };
    }

    /**
     * Translations of the names of all devices from `from` into `to`, made by the cloud model (or pi-agent) in a few
     * requests. Devices that are named in `to` already, have no name or whose name is in another script are skipped.
     *
     * @param from language of the names that are there
     * @param to language to translate into
     */
    private async proposeNameTranslations(
        from: string,
        to: string,
    ): Promise<{ items?: NameProposal[]; skipped?: Record<TranslationSkip, number>; error?: string }> {
        const source = ioBrokerLanguage(from);
        const target = ioBrokerLanguage(to);
        if (!source || !target || source === target) {
            return { error: 'choose two different languages' };
        }
        if (!this.agent && !this.piAgent) {
            return { error: this.ready ? 'translating needs an LLM provider or pi-agent' : 'agent not ready' };
        }
        const skipped: Record<TranslationSkip, number> = { translated: 0, 'no-name': 0, 'other-script': 0 };
        const planned: { device: DeviceListEntry; source: string; where: NameProposal['where'] }[] = [];
        const seen = new Set<string>();
        for (const device of await this.getDeviceList(source as ioBroker.Languages)) {
            if (seen.has(device.key)) {
                continue;
            }
            seen.add(device.key);
            const plan = translationTarget(await this.namedObjects(device.key), source, target);
            if (typeof plan === 'string') {
                skipped[plan]++;
            } else {
                planned.push({ device, source: plan.source, where: plan.where });
            }
        }
        const names = [...new Set(planned.map(item => item.source))];
        const translated = new Map<string, string>();
        for (let i = 0; i < names.length; i += NAME_BATCH) {
            const batch = names.slice(i, i + NAME_BATCH);
            const list = await this.translateNameList(batch, source, target);
            batch.forEach((name, k) => translated.set(name, list[k]));
        }
        this.log.info(
            `Device names ${source} → ${target}: ${planned.length} proposed (${names.length} different), ` +
                `${skipped.translated} already named, ${skipped['other-script']} in another script, ${skipped['no-name']} without a name`,
        );
        return {
            items: planned.map(({ device, source: name, where }) => ({
                stateId: device.key,
                room: device.room,
                type: device.type,
                source: name,
                translation: translated.get(name) || '',
                where,
            })),
            skipped,
        };
    }

    /** One request to the model (or pi-agent) for a list of names; throws when the answer is not such a list. */
    private async translateNameList(names: string[], from: string, to: string): Promise<string[]> {
        const prompt = translationPrompt(names, from ? languageLabel(from) : '', languageLabel(to));
        let answer: string;
        if (this.agent) {
            answer = await this.agent.ask1(prompt, Math.min(4000, 200 + names.length * 40));
        } else if (this.piAgent) {
            answer = await this.piAgent.ask({
                text: prompt,
                conversation: 'assistant-device-names',
                instructions: 'You translate names of smart-home devices. Answer with the JSON array only.',
            });
        } else {
            throw new Error('translating needs an LLM provider or pi-agent');
        }
        const list = parseTranslations(answer, names.length);
        if (!list) {
            throw new Error(`the model did not answer with a list of ${names.length} names`);
        }
        return list;
    }

    /**
     * Write the translations the user kept: into the smartName where the device has one, else into `common.name` of
     * its object, which becomes a translated name. Each place is looked up again — the proposal came from the browser.
     *
     * @param from language of the names that were there
     * @param to language of the translations
     * @param items the translations per device (`stateId` = its primary state)
     */
    private async saveNameTranslations(
        from: string,
        to: string,
        items: { stateId?: string; translation?: string }[],
    ): Promise<{ saved: number; failed: { stateId: string; error: string }[] }> {
        const source = ioBrokerLanguage(from);
        const target = ioBrokerLanguage(to);
        const failed: { stateId: string; error: string }[] = [];
        if (!source || !target || source === target) {
            return { saved: 0, failed: [{ stateId: '', error: 'choose two different languages' }] };
        }
        const written = new Set<string>();
        let saved = 0;
        for (const item of items.slice(0, 2000)) {
            const stateId = String(item.stateId || '');
            const translation = String(item.translation || '').trim();
            if (!stateId || !translation) {
                continue;
            }
            try {
                const objects = await this.namedObjects(stateId);
                const plan = translationTarget(objects, source, target);
                if (typeof plan === 'string') {
                    // one channel names several devices: written for the first of them already
                    if (!(plan === 'translated' && (written.has(objects.nameId) || written.has(stateId)))) {
                        failed.push({ stateId, error: plan });
                    }
                    continue;
                }
                const common =
                    plan.where === 'smartName'
                        ? { smartName: withTranslation(objects.smartName, source, target, translation) }
                        : { name: withTranslation(objects.name, source, target, translation) };
                await this.extendForeignObjectAsync(plan.objectId, { common } as Partial<ioBroker.Object>);
                written.add(plan.objectId);
                saved++;
            } catch (e) {
                failed.push({ stateId, error: (e as Error).message });
            }
        }
        this.log.info(
            `Device names ${source} → ${target}: ${saved} saved${failed.length ? `, ${failed.length} not` : ''}`,
        );
        return { saved, failed };
    }

    /** Raw `common.smartName` of a state (string | translated map | null) for the multi-language editor. */
    private async rawSmartName(stateId: string): Promise<string | Record<string, string> | null> {
        try {
            const obj = await this.getForeignObjectAsync(stateId);
            const sn = (obj?.common as { smartName?: unknown } | undefined)?.smartName;
            if (typeof sn === 'string') {
                return sn;
            }
            if (sn && typeof sn === 'object') {
                // Drop non-language meta keys (smartType/byON) for the editor's language map.
                const out: Record<string, string> = {};
                for (const [k, v] of Object.entries(sn as Record<string, unknown>)) {
                    if (typeof v === 'string' && k !== 'smartType' && k !== 'byON') {
                        out[k] = v;
                    }
                }
                return out;
            }
        } catch {
            /* ignore */
        }
        return null;
    }

    /**
     * Set (or clear, when `name` is empty) the friendly device name by writing `common.smartName` on the
     * device's primary state. An existing object-form smartName keeps its extra fields (smartType, byON);
     * a string smartName is replaced. Clearing sets it to '' so the auto (parent) name takes over again.
     */
    private async setDeviceSmartName(
        stateId?: string,
        name?: string,
        language?: string,
    ): Promise<{ ok: boolean; error?: string }> {
        if (!stateId) {
            return { ok: false, error: 'no stateId' };
        }
        try {
            const obj = await this.getForeignObjectAsync(stateId);
            if (!obj) {
                return { ok: false, error: `object ${stateId} not found` };
            }
            const trimmed = (name || '').trim();
            const lang = language || this.language || 'en';
            const sn = (obj.common as { smartName?: unknown } | undefined)?.smartName;
            // Always store as a language map so multiple languages coexist; keep smartType/byON if present.
            const map: Record<string, unknown> = {};
            if (sn && typeof sn === 'object') {
                Object.assign(map, sn);
            } else if (typeof sn === 'string' && sn && lang !== 'en') {
                map.en = sn; // preserve a legacy string name under 'en'
            }
            if (trimmed) {
                map[lang] = trimmed;
            } else {
                delete map[lang];
            }
            const langKeys = Object.keys(map).filter(k => k !== 'smartType' && k !== 'byON');
            // If nothing meaningful remains, clear smartName so the auto (parent) name takes over.
            const smartName = langKeys.length ? (map as ioBroker.StateCommon['smartName']) : '';
            await this.extendForeignObjectAsync(stateId, { common: { smartName } as ioBroker.StateCommon });
            this.log.info(`Device name for ${stateId} [${lang}] set to "${trimmed}"`);
            return { ok: true };
        } catch (e) {
            return { ok: false, error: (e as Error).message };
        }
    }

    /**
     * The saved configuration with the speech settings of an unsaved form on top. Only the speech fields count,
     * and a key only when one was typed: protected fields never reach the browser, so they are empty there.
     * Without fallbacks: a test must show whether the chosen engine works, not whether the reserve does.
     */
    private withVoiceForm(form: Record<string, unknown>): AdapterConfig {
        const cfg: Record<string, unknown> = { ...this.config, sttFallback: '', ttsFallback: '' };
        for (const key of VOICE_FORM_FIELDS) {
            const value = form[key];
            if (Array.isArray(value)) {
                cfg[key] = value; // the table "voice per language"
                continue;
            }
            if (typeof value !== 'string' || (VOICE_FORM_SECRETS.includes(key) && !value.trim())) {
                continue;
            }
            cfg[key] = value;
        }
        return cfg as unknown as AdapterConfig;
    }

    /** Build the TTS engine of a configuration (throws when no voice key is available). */
    private async buildTtsEngine(cfg: AdapterConfig = this.config): Promise<TtsEngine> {
        const creds = await resolveVoiceCredentials(this, cfg, await this.speechLlmKey());
        return createTtsEngine(cfg.ttsProvider || 'openai', this.voiceContext(cfg, creds));
    }

    /**
     * Speech recognition for the voice test of the settings: a recording of the browser, an uploaded file or the
     * test sentence the TTS just spoke. WAV is read directly, anything else goes through ffmpeg.
     */
    private async transcribeForTest(msg: {
        audio?: string;
        format?: string;
        language?: string;
        config?: Record<string, unknown>;
    }): Promise<{ text?: string; ms?: number; audioMs?: number; error?: string }> {
        try {
            if (!msg.audio) {
                return { error: 'no audio' };
            }
            const cfg = msg.config ? this.withVoiceForm(msg.config) : this.config;
            const data = Buffer.from(msg.audio, 'base64');
            const { pcm, sampleRate } =
                (msg.format || 'wav') === 'wav' && data.toString('latin1', 0, 4) === 'RIFF'
                    ? pcmFromResponse(data, '')
                    : await this.decodeAudioBufferToPcm(data);
            const creds = await resolveVoiceCredentials(this, cfg, await this.speechLlmKey());
            const stt = createSttEngine(cfg.sttProvider || 'openai', this.voiceContext(cfg, creds));
            const language = msg.language || cfg.voiceLanguage || this.language || '';
            const start = Date.now();
            const text = await stt.transcribe(pcm, sampleRate, language, await this.buildSttHints());
            return { text, ms: Date.now() - start, audioMs: Math.round((pcm.length / 2 / sampleRate) * 1000) };
        } catch (e) {
            return { error: (e as Error).message };
        }
    }

    /** True if backend TTS can run (a voice key is configured) — drives the Chat play button. */
    private async isTtsAvailable(): Promise<boolean> {
        try {
            await this.buildTtsEngine();
            return true;
        } catch {
            return false;
        }
    }

    /** Synthesize `text` to a base64 WAV via the configured TTS engine (used by the Chat play button). */
    private async synthesizeToWav(
        text: string,
        language?: string,
        cfg: AdapterConfig = this.config,
    ): Promise<{ audio?: string; mime?: string; sampleRate?: number; audioMs?: number; ms?: number; error?: string }> {
        if (!text.trim()) {
            return { error: 'empty text' };
        }
        try {
            const tts = await this.buildTtsEngine(cfg);
            const lang = language || cfg.voiceLanguage || this.language || '';
            const start = Date.now();
            const { pcm, sampleRate } = await tts.synthesize(text, lang);
            return {
                audio: this.pcmToWav(pcm, sampleRate).toString('base64'),
                mime: 'audio/wav',
                sampleRate,
                // a wrong rate shows up as an implausible length of the spoken text
                audioMs: Math.round((pcm.length / 2 / sampleRate) * 1000),
                ms: Date.now() - start,
            };
        } catch (e) {
            return { error: (e as Error).message };
        }
    }

    /** Wrap mono 16-bit signed-LE PCM in a minimal 44-byte WAV header for browser playback. */
    private pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
        const numChannels = 1;
        const bitsPerSample = 16;
        const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
        const blockAlign = (numChannels * bitsPerSample) / 8;
        const header = Buffer.alloc(44);
        header.write('RIFF', 0);
        header.writeUInt32LE(36 + pcm.length, 4);
        header.write('WAVE', 8);
        header.write('fmt ', 12);
        header.writeUInt32LE(16, 16);
        header.writeUInt16LE(1, 20); // PCM
        header.writeUInt16LE(numChannels, 22);
        header.writeUInt32LE(sampleRate, 24);
        header.writeUInt32LE(byteRate, 28);
        header.writeUInt16LE(blockAlign, 32);
        header.writeUInt16LE(bitsPerSample, 34);
        header.write('data', 36);
        header.writeUInt32LE(pcm.length, 40);
        return Buffer.concat([header, pcm]);
    }

    /** Load the available models for a provider (used by the settings model dropdown / selectSendTo). */
    private async getModels(msg: {
        provider?: AdapterConfig['provider'];
        apiKey?: string;
        credentialType?: 'manual' | 'manager';
        credentialId?: string;
        baseUrl?: string;
    }): Promise<string[]> {
        const cfg = this.config;
        const provider = msg.provider || cfg.provider || 'openai';
        // `system`: the model is chosen in the system settings of admin
        if (provider === 'none' || provider === 'pi-agent' || provider === 'system') {
            return [];
        }
        const apiKey = effectiveApiKey(
            provider,
            await resolveApiKey(this, cfg, {
                credentialType: msg.credentialType,
                apiKey: msg.apiKey,
                credentialId: msg.credentialId,
            }),
        );
        if (!apiKey) {
            return [];
        }
        try {
            const agent = new LlmAgent({
                provider,
                apiKey,
                model: '',
                baseUrl: resolveProvider(provider, msg.baseUrl ?? cfg.baseUrl).baseUrl,
                maxTokens: 16,
                tools: [],
                log: this.log,
            });
            return await agent.listModels();
        } catch (e) {
            this.log.warn(`getModels failed: ${(e as Error).message}`);
            return [];
        }
    }

    /** Validate a provider + key from the settings dialog without persisting anything. */
    private async testApiConnection(msg: {
        provider?: AdapterConfig['provider'];
        apiKey?: string;
        credentialType?: 'manual' | 'manager';
        credentialId?: string;
        model?: string;
        baseUrl?: string;
    }): Promise<{ result?: string; error?: string }> {
        const cfg = this.config;
        const provider = msg.provider || cfg.provider || 'openai';
        if (provider === 'none') {
            return { error: 'No LLM provider selected.' };
        }
        if (provider === 'pi-agent') {
            return { error: 'pi-agent has its own connection test in its instance settings.' };
        }
        if (provider === 'system') {
            const llm = await resolveSystemLlm(this, await readSystemAi(this), true);
            if ('error' in llm) {
                return { error: llm.error };
            }
            const res = await new LlmAgent({ ...llm, maxTokens: 16, tools: [], log: this.log }).testConnection();
            return res.ok
                ? { result: `Connection OK (${llm.provider} · ${llm.model || 'auto'})` }
                : { error: res.error || 'unknown error' };
        }
        const apiKey = effectiveApiKey(
            provider,
            await resolveApiKey(this, cfg, {
                credentialType: msg.credentialType,
                apiKey: msg.apiKey,
                credentialId: msg.credentialId,
            }),
        );
        if (!apiKey) {
            return { error: 'No API key / credential available.' };
        }
        const prov = resolveProvider(provider, msg.baseUrl || cfg.baseUrl);
        const agent = new LlmAgent({
            provider,
            apiKey,
            model: msg.model || cfg.model || prov.defaultModel,
            baseUrl: prov.baseUrl,
            maxTokens: 16,
            tools: [],
            log: this.log,
        });
        const res = await agent.testConnection();
        return res.ok ? { result: 'Connection OK' } : { error: res.error || 'unknown error' };
    }

    private async onUnload(callback: () => void): Promise<void> {
        if (this.esphomeFollowTimer) {
            clearTimeout(this.esphomeFollowTimer);
            this.esphomeFollowTimer = null;
        }
        if (this.standardsTimer) {
            clearTimeout(this.standardsTimer);
        }
        if (this.standardsInterval) {
            clearInterval(this.standardsInterval);
        }
        try {
            this.stopRinging();
        } catch {
            // ignore
        }
        try {
            // Resolve open questions with null instead of leaving their callers waiting for a timeout.
            this.pending.cancelAll();
        } catch {
            // ignore
        }
        this.installer?.stop();
        try {
            this.timers?.dispose();
        } catch {
            // ignore
        }
        try {
            this.alarms?.dispose();
        } catch {
            // ignore
        }
        try {
            this.triggers?.dispose();
        } catch {
            // ignore
        }
        try {
            await this.voice?.stop();
        } catch {
            // ignore
        }
        try {
            await this.wyoming?.stop();
        } catch {
            // ignore
        }
        try {
            await this.esphome?.stop();
        } catch {
            // ignore
        }
        try {
            await this.media?.stop();
        } catch {
            // ignore
        }
        try {
            this.models?.cancelAll();
            await this.models?.flush();
        } catch {
            // ignore
        }
        try {
            await this.localLlm?.dispose();
        } catch {
            // ignore
        }
        try {
            await this.journal?.flush();
        } catch {
            // ignore
        }
        try {
            await this.mcp?.close();
        } catch {
            // ignore
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    // compact mode: export the factory
    module.exports = (options: Partial<AdapterOptions> | undefined) => new Assistant(options);
} else {
    // started directly
    (() => new Assistant())();
}
