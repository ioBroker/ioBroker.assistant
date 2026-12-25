/**
 * Factory that builds the configured STT/TTS engine. Cloud engines (OpenAI/Azure/AWS) use resolved
 * credentials; local engines (Vosk/Piper) download their models on demand into the data dir.
 * Adding a provider = one new engine class + one `case` here.
 */
import { OpenAiStt, type SttEngine } from './stt';
import { OpenAiTts, type OpenAiVoice, type TtsEngine } from './tts';
import { AzureStt, AzureTts, listAzureVoices } from './azure';
import { AwsStt, AwsTts, listPollyVoices, type AwsCreds } from './aws';
import { VoskStt, listVoskModels } from './vosk';
import { ParakeetStt, type MessageSender } from './parakeet';
import { PiperTts, listPiperVoices } from './piper';
import { DEFAULT_VOICE_ADAPTER_VOICE, VoiceAdapterTts, listVoiceAdapterVoices } from './voiceAdapter';
import {
    OpenRouterStt,
    OpenRouterTts,
    listOpenRouterSpeechModels,
    voicesForLanguage,
    DEFAULT_OPENROUTER_TTS_MODEL,
    TTS_STALL_ALONE_MS,
    TTS_STALL_MS,
    type AudioDecoder,
} from './openrouter';
import * as path from 'node:path';

import { CachedTts } from './ttsCache';
import { FallbackStt, FallbackTts, type NamedEngine } from './fallback';
import { isoToLocale } from './lang';
import { LanguageTts, SttPerLanguage, VoicePerLanguage, type LanguageVoice, type SttChoice } from './speechLanguage';
import type { VoiceLogger } from './download';

/** `parakeet` = the speech recognition of ioBroker.voice, `voice` = its speech output */
export type SpeechProvider = 'openai' | 'openrouter' | 'azure' | 'aws' | 'vosk' | 'parakeet' | 'piper' | 'voice';

/** All speech credentials, resolved from config (or the central credential store). */
export interface VoiceCredentials {
    openaiKey: string;
    openrouterKey: string;
    azureKey: string;
    azureRegion: string;
    aws: AwsCreds;
}

/** Provider-specific voice ids (each provider names voices differently). */
export interface VoiceNames {
    openai: string; // alloy/echo/…
    azure: string; // e.g. de-DE-KatjaNeural
    aws: string; // e.g. Vicki
    piper: string; // e.g. de_DE-thorsten-medium
    openrouter: string; // depends on the model, e.g. Kore, george
    voice?: string; // of ioBroker.voice, e.g. supertonic:F1, de_DE-thorsten-low
}

/** Everything the factory needs to build any engine. */
export interface EngineContext {
    creds: VoiceCredentials;
    voices: VoiceNames;
    /** Optional second engine, used when the primary one fails ('' = none). */
    sttFallback?: SpeechProvider | '';
    ttsFallback?: SpeechProvider | '';
    /** Writable instance data dir (for the local engines' downloads). */
    dataDir: string;
    log: VoiceLogger;
    /** Local model overrides ('' → default per language). */
    voskModel: string;
    /** OpenAI STT model ('' → 'whisper-1'; e.g. 'gpt-4o-transcribe'). */
    sttModel: string;
    /**
     * OpenAI-compatible transcription server instead of OpenAI ('' = OpenAI), e.g. a local whisper container.
     * It gets `sttServerKey`, never the OpenAI key — that one is only for OpenAI.
     */
    sttBaseUrl?: string;
    /** Key for `sttBaseUrl` ('' = the server needs none). */
    sttServerKey?: string;
    /** OpenAI TTS model ('' → 'tts-1'; e.g. 'gpt-4o-mini-tts'). */
    ttsModel: string;
    /** OpenRouter models ('' → the defaults of openrouter.ts) */
    openrouterSttModel: string;
    openrouterTtsModel: string;
    /** Decoder for compressed speech (OpenRouter models that only return mp3); absent → those models fail */
    decodeAudio?: AudioDecoder;
    /** Longest text that is spoken, in characters; longer ones are cut at a sentence end. 0 = no limit, absent = 400. */
    ttsMaxChars?: number;
    /**
     * Language the satellites listen in (ISO-639-1). A voice set for one language (Polly 'Vicki') is only used for
     * it; an answer in another language gets the default voice of that language.
     */
    language?: string;
    /**
     * Table "voice per language" (ISO code → voice and/or model of the main TTS provider); absent = the voices above.
     * A model only for OpenAI and OpenRouter, the others have no choice.
     */
    voicesByLanguage?: Record<string, LanguageVoice>;
    /**
     * Column "speech recognition" of the same table (ISO code → STT provider); absent or empty = the provider above
     * for every language. Each provider takes its instance, server, model and key from the settings above.
     */
    sttByLanguage?: Record<string, SttChoice>;
    /** Language the answering tier reported for exactly this text (pi-agent `language`); absent → by its letters. */
    reportedLanguage?: (text: string) => string | undefined;
    /** Instance of ioBroker.voice for the providers `parakeet` and `voice`, e.g. 'voice.0'. */
    parakeetInstance?: string;
    /** Message bus to other instances (voice); absent → `parakeet` and `voice` cannot be used. */
    sendMessage?: MessageSender;
}

function requireAzure(creds: VoiceCredentials): void {
    if (!creds.azureKey || !creds.azureRegion) {
        throw new Error('Azure speech needs a subscription key and region');
    }
}

function requireAws(creds: VoiceCredentials): void {
    if (!creds.aws.accessKeyId || !creds.aws.secretAccessKey || !creds.aws.region) {
        throw new Error('AWS speech needs an access key id, secret access key and region');
    }
}

function requireOpenAi(creds: VoiceCredentials): void {
    if (!creds.openaiKey) {
        throw new Error('OpenAI speech needs an API key');
    }
}

function requireOpenRouter(creds: VoiceCredentials): void {
    if (!creds.openrouterKey) {
        throw new Error('OpenRouter speech needs an API key');
    }
}

export function createSttEngine(provider: SpeechProvider, ctx: EngineContext): SttEngine {
    const main = sttWithFallback(provider, ctx);
    const rows = Object.entries(ctx.sttByLanguage || {}).filter(([, choice]) => choice !== provider);
    if (!rows.length) {
        return main;
    }
    // one engine per provider, shared by its languages
    const built = new Map<SpeechProvider, SttEngine>();
    const byLanguage: Record<string, { name: string; engine: SttEngine }> = {};
    for (const [lang, choice] of rows) {
        let engine = built.get(choice);
        if (!engine) {
            try {
                engine = sttWithFallback(choice, ctx);
                built.set(choice, engine);
            } catch (e) {
                ctx.log.warn(
                    `Speech-to-text '${choice}' for '${lang}' unavailable (${(e as Error).message}) — using '${provider}'`,
                );
                continue;
            }
        }
        byLanguage[lang] = { name: choice, engine };
    }
    return Object.keys(byLanguage).length ? new SttPerLanguage(main, byLanguage, ctx.log) : main;
}

/** One speech recognition with the fallback of the settings (none when it is the same provider). */
function sttWithFallback(provider: SpeechProvider, ctx: EngineContext): SttEngine {
    const primary: NamedEngine<SttEngine> = { name: provider, engine: buildSttEngine(provider, ctx) };
    const fallback = ctx.sttFallback && ctx.sttFallback !== provider ? ctx.sttFallback : '';
    if (!fallback) {
        return primary.engine;
    }
    try {
        return new FallbackStt([primary, { name: fallback, engine: buildSttEngine(fallback, ctx) }], ctx.log);
    } catch (e) {
        ctx.log.warn(`Speech-to-text fallback '${fallback}' unavailable: ${(e as Error).message}`);
        return primary.engine;
    }
}

function buildSttEngine(provider: SpeechProvider, ctx: EngineContext): SttEngine {
    switch (provider) {
        case 'azure':
            requireAzure(ctx.creds);
            return new AzureStt(ctx.creds.azureKey, ctx.creds.azureRegion);
        case 'aws':
            requireAws(ctx.creds);
            return new AwsStt(ctx.creds.aws);
        case 'vosk':
            return new VoskStt(ctx.dataDir, ctx.voskModel, ctx.log);
        case 'parakeet':
            if (!ctx.sendMessage) {
                throw new Error('Parakeet speech recognition is not available here');
            }
            return new ParakeetStt((ctx.parakeetInstance || '').trim(), ctx.sendMessage);
        case 'openrouter':
            requireOpenRouter(ctx.creds);
            return new OpenRouterStt(ctx.creds.openrouterKey, ctx.openrouterSttModel);
        case 'piper':
            throw new Error('Piper is a text-to-speech engine, not speech-to-text');
        case 'voice':
            throw new Error("The speech recognition of ioBroker.voice is the provider 'parakeet'");
        default:
            if (ctx.sttBaseUrl?.trim()) {
                return new OpenAiStt(ctx.sttServerKey || '', ctx.sttModel || undefined, ctx.sttBaseUrl);
            }
            requireOpenAi(ctx.creds);
            return new OpenAiStt(ctx.creds.openaiKey, ctx.sttModel || undefined);
    }
}

export function createTtsEngine(provider: SpeechProvider, ctx: EngineContext): TtsEngine {
    // Outermost: every text is spoken in its own language — a German voice spells a Russian answer letter by letter
    return new LanguageTts(fallbackTts(provider, ctx), ctx.reportedLanguage, ctx.log);
}

function fallbackTts(provider: SpeechProvider, ctx: EngineContext): TtsEngine {
    // Each engine gets the shared behaviour (disk cache, length limit, SSML) and its own cache directory,
    // so a fallback engine's voice can never be served later while the primary one is healthy again.
    const primary: NamedEngine<TtsEngine> = { name: provider, engine: withLanguageVoices(provider, ctx) };
    const fallback = ctx.ttsFallback && ctx.ttsFallback !== provider ? ctx.ttsFallback : '';
    if (!fallback) {
        return primary.engine;
    }
    try {
        return new FallbackTts([primary, { name: fallback, engine: cachedTts(fallback, ctx) }], ctx.log);
    } catch (e) {
        // A fallback that cannot even be built (missing key, wrong provider) must not take the main one down.
        ctx.log.warn(`Text-to-speech fallback '${fallback}' unavailable: ${(e as Error).message}`);
        return primary.engine;
    }
}

/** Key of a provider in {@link VoiceNames}; the speech-to-text-only providers have no voice. */
function voiceKey(provider: SpeechProvider): keyof VoiceNames | '' {
    return provider === 'vosk' || provider === 'parakeet' ? '' : provider;
}

/** Providers whose TTS model can be chosen. */
function hasTtsModel(provider: SpeechProvider): boolean {
    return provider === 'openai' || provider === 'openrouter';
}

/**
 * The engine context of one row of the table "voice per language": its voice and model instead of the ones set above.
 * Another OpenRouter model without a voice of its own gets none — the voices belong to the model, the engine then
 * takes the first one of the model for the language.
 */
function rowContext(
    provider: SpeechProvider,
    key: keyof VoiceNames,
    lang: string,
    row: LanguageVoice,
    ctx: EngineContext,
): EngineContext {
    const model = hasTtsModel(provider) ? row.model : '';
    const otherModel =
        provider === 'openrouter' && !!model && model !== (ctx.openrouterTtsModel || DEFAULT_OPENROUTER_TTS_MODEL);
    const voice = row.voice || (otherModel ? '' : ctx.voices[key]);
    return {
        ...ctx,
        // the voice of a row is for its language (Polly names say nothing about it)
        language: lang,
        voices: { ...ctx.voices, [key]: voice },
        ttsModel: provider === 'openai' && model ? model : ctx.ttsModel,
        openrouterTtsModel: provider === 'openrouter' && model ? model : ctx.openrouterTtsModel,
    };
}

/**
 * The main provider with the table "voice per language": one engine per row with that voice and model. The table
 * names voices and models of the main provider, so the fallback provider does not get it.
 */
function withLanguageVoices(provider: SpeechProvider, ctx: EngineContext): TtsEngine {
    const main = cachedTts(provider, ctx);
    const key = voiceKey(provider);
    const rows = Object.entries(ctx.voicesByLanguage || {});
    if (!key || !rows.length) {
        return main;
    }
    const byLanguage: Record<string, TtsEngine> = {};
    for (const [lang, row] of rows) {
        if (row.model && !hasTtsModel(provider)) {
            ctx.log.warn(`TTS model '${row.model}' for '${lang}' ignored: ${provider} has no model choice`);
            if (!row.voice) {
                continue;
            }
        }
        try {
            byLanguage[lang] = cachedTts(provider, rowContext(provider, key, lang, row, ctx));
        } catch (e) {
            ctx.log.warn(`Voice '${row.voice || row.model}' for '${lang}' unavailable: ${(e as Error).message}`);
        }
    }
    return new VoicePerLanguage(main, byLanguage);
}

/**
 * One provider binding plus the shared cache/length/SSML layer. One cache directory per provider+voice —
 * a voice change must not serve audio in the old voice.
 */
function cachedTts(provider: SpeechProvider, ctx: EngineContext): TtsEngine {
    const voice =
        provider === 'azure'
            ? ctx.voices.azure
            : provider === 'aws'
              ? ctx.voices.aws
              : provider === 'piper'
                ? ctx.voices.piper
                : provider === 'voice'
                  ? ctx.voices.voice || DEFAULT_VOICE_ADAPTER_VOICE
                  : provider === 'openrouter'
                    ? `${ctx.openrouterTtsModel || DEFAULT_OPENROUTER_TTS_MODEL}-${ctx.voices.openrouter}`
                    : // the model too: another model must not serve the audio of the old one
                      `${ctx.ttsModel ? `${ctx.ttsModel}-` : ''}${ctx.voices.openai}`;
    const dir = path.join(ctx.dataDir, 'ttscache', `${provider}-${(voice || 'default').replace(/[^\w.-]/g, '_')}`);
    const model =
        provider === 'openrouter'
            ? ctx.openrouterTtsModel || DEFAULT_OPENROUTER_TTS_MODEL
            : provider === 'openai'
              ? ctx.ttsModel
              : '';
    const key = voiceKey(provider);
    return new CachedTts(buildTtsEngine(provider, ctx), {
        dir,
        log: ctx.log,
        maxChars: ctx.ttsMaxChars,
        by: { provider, voice: provider === 'voice' ? voice : key ? ctx.voices[key] : '', model },
    });
}

function buildTtsEngine(provider: SpeechProvider, ctx: EngineContext): TtsEngine {
    switch (provider) {
        case 'azure':
            requireAzure(ctx.creds);
            return new AzureTts(ctx.creds.azureKey, ctx.creds.azureRegion, ctx.voices.azure);
        case 'aws':
            requireAws(ctx.creds);
            return new AwsTts(ctx.creds.aws, ctx.voices.aws, ctx.language);
        case 'piper':
            return new PiperTts(ctx.dataDir, ctx.voices.piper, ctx.log);
        case 'voice':
            if (!ctx.sendMessage) {
                throw new Error('The speech output of ioBroker.voice is not available here');
            }
            return new VoiceAdapterTts((ctx.parakeetInstance || '').trim(), ctx.voices.voice || '', ctx.sendMessage);
        case 'vosk':
            throw new Error('Vosk is a speech-to-text engine, not text-to-speech');
        case 'parakeet':
            throw new Error("Parakeet is a speech-to-text engine, not text-to-speech (that is 'voice')");
        case 'openrouter':
            requireOpenRouter(ctx.creds);
            return new OpenRouterTts(
                ctx.creds.openrouterKey,
                ctx.openrouterTtsModel,
                ctx.voices.openrouter,
                ctx.decodeAudio,
                undefined,
                // quickly on to the fallback, if there is one behind it
                ctx.ttsFallback && ctx.ttsFallback !== 'openrouter' ? TTS_STALL_MS : TTS_STALL_ALONE_MS,
            );
        default:
            requireOpenAi(ctx.creds);
            return new OpenAiTts(
                ctx.creds.openaiKey,
                (ctx.voices.openai || 'alloy') as OpenAiVoice,
                ctx.ttsModel || undefined,
            );
    }
}

/** OpenAI TTS voices are a fixed set (no list API). */
const OPENAI_VOICES = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'];

/** List the available TTS voices for a provider (for the settings voice dropdown). */
export async function listVoices(provider: SpeechProvider, ctx: EngineContext, language: string): Promise<string[]> {
    switch (provider) {
        case 'azure':
            requireAzure(ctx.creds);
            return listAzureVoices(ctx.creds.azureKey, ctx.creds.azureRegion, isoToLocale(language));
        case 'aws':
            requireAws(ctx.creds);
            return listPollyVoices(ctx.creds.aws, isoToLocale(language));
        case 'piper':
            return listPiperVoices();
        case 'voice':
            return ctx.parakeetInstance && ctx.sendMessage
                ? listVoiceAdapterVoices(ctx.parakeetInstance, ctx.sendMessage)
                : [];
        case 'openrouter': {
            // public list, no key needed: the voices of the chosen model
            const model = ctx.openrouterTtsModel || DEFAULT_OPENROUTER_TTS_MODEL;
            const models = await listOpenRouterSpeechModels('speech');
            return voicesForLanguage(models.find(m => m.id === model)?.voices || [], language);
        }
        default:
            return OPENAI_VOICES;
    }
}

/** Suggested STT model names for the settings dropdown: the local Vosk catalogue, or the models of OpenRouter. */
export async function listSttModels(provider: SpeechProvider, language: string): Promise<string[]> {
    if (provider === 'openrouter') {
        return (await listOpenRouterSpeechModels('transcription')).map(m => m.id);
    }
    return provider === 'vosk' ? listVoskModels(language) : [];
}

/** OpenAI TTS models (no list API that tells speech models apart). */
const OPENAI_TTS_MODELS = ['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts'];

/** TTS model names for the settings dropdown; the other providers have no model choice. */
export async function listTtsModels(provider: SpeechProvider): Promise<string[]> {
    if (provider === 'openrouter') {
        return (await listOpenRouterSpeechModels('speech')).map(m => m.id);
    }
    return provider === 'openai' ? OPENAI_TTS_MODELS : [];
}
