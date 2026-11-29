/**
 * AWS speech engines: STT via Amazon Transcribe (streaming) and TTS via Amazon Polly.
 * Credentials: accessKeyId + secretAccessKey + region.
 */
import {
    PollyClient,
    SynthesizeSpeechCommand,
    DescribeVoicesCommand,
    type VoiceId,
    type LanguageCode as PollyLanguageCode,
} from '@aws-sdk/client-polly';
import {
    TranscribeStreamingClient,
    StartStreamTranscriptionCommand,
    type AudioStream,
    type LanguageCode,
} from '@aws-sdk/client-transcribe-streaming';
import { isoToLocale } from './lang';
import type { SttEngine } from './stt';
import type { TtsEngine, TtsResult } from './tts';
import type { VoiceGender } from './voiceGender';

export interface AwsCreds {
    accessKeyId: string;
    secretAccessKey: string;
    region: string;
}

/** Reasonable default Polly voice per language when none is configured. */
const DEFAULT_POLLY_VOICE: Record<string, string> = {
    de: 'Vicki',
    en: 'Joanna',
    ru: 'Tatyana',
    fr: 'Lea',
    it: 'Bianca',
    es: 'Lucia',
    nl: 'Laura',
    pl: 'Ewa',
    pt: 'Ines',
};

/** The default voices are all female (Polly's voice list); used when the list cannot be read. */
const DEFAULT_POLLY_GENDER: Record<string, VoiceGender> = Object.fromEntries(
    Object.values(DEFAULT_POLLY_VOICE).map(voice => [voice, 'female' as const]),
);

/** Voice id (lower case) → gender of every Polly voice, all pages of DescribeVoices. */
async function pollyGenders(client: PollyClient): Promise<Map<string, VoiceGender>> {
    const genders = new Map<string, VoiceGender>();
    let token: string | undefined;
    do {
        const res = await client.send(new DescribeVoicesCommand(token ? { NextToken: token } : {}));
        for (const v of res.Voices || []) {
            if (v.Id && (v.Gender === 'Female' || v.Gender === 'Male')) {
                genders.set(v.Id.toLowerCase(), v.Gender === 'Female' ? 'female' : 'male');
            }
        }
        token = res.NextToken;
    } while (token);
    return genders;
}

/** ~100 ms of 16 kHz mono 16-bit PCM per Transcribe audio chunk. */
const STT_CHUNK_BYTES = 3200;

/** List available Polly voice ids, optionally filtered by language (locale, e.g. 'de-DE'). */
export async function listPollyVoices(creds: AwsCreds, languageCode: string): Promise<string[]> {
    const client = new PollyClient({
        region: creds.region,
        credentials: { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey },
    });
    const res = await client.send(
        new DescribeVoicesCommand(languageCode ? { LanguageCode: languageCode as PollyLanguageCode } : {}),
    );
    return (res.Voices || []).map(v => v.Id).filter((id): id is VoiceId => !!id);
}

export class AwsStt implements SttEngine {
    private readonly client: TranscribeStreamingClient;

    constructor(creds: AwsCreds) {
        this.client = new TranscribeStreamingClient({
            region: creds.region,
            credentials: { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey },
        });
    }

    // Note: the SttEngine `hints` vocabulary is intentionally not applied here. Amazon Transcribe biases
    // only via a *custom vocabulary* that must be created/registered ahead of time (CreateVocabulary) and
    // referenced by name — there is no inline per-request word list for streaming. So we skip biasing for AWS.
    async transcribe(pcm: Buffer, sampleRate: number, lang: string): Promise<string> {
        // Must be an async generator: Transcribe's AudioStream is an AsyncIterable.
        // eslint-disable-next-line @typescript-eslint/require-await
        async function* audio(): AsyncGenerator<AudioStream> {
            for (let off = 0; off < pcm.length; off += STT_CHUNK_BYTES) {
                yield { AudioEvent: { AudioChunk: pcm.subarray(off, off + STT_CHUNK_BYTES) } };
            }
        }

        const resp = await this.client.send(
            new StartStreamTranscriptionCommand({
                LanguageCode: isoToLocale(lang) as LanguageCode,
                MediaSampleRateHertz: sampleRate,
                MediaEncoding: 'pcm',
                AudioStream: audio(),
            }),
        );

        let text = '';
        for await (const event of resp.TranscriptResultStream || []) {
            for (const result of event.TranscriptEvent?.Transcript?.Results || []) {
                const transcript = result.Alternatives?.[0]?.Transcript;
                if (!result.IsPartial && transcript) {
                    text += (text ? ' ' : '') + transcript;
                }
            }
        }
        return text.trim();
    }
}

export class AwsTts implements TtsEngine {
    private readonly client: PollyClient;

    constructor(
        creds: AwsCreds,
        /** Polly VoiceId (e.g. 'Vicki', 'Tatyana'); empty → default per language. */
        private readonly voice: string,
        /** Language the voice is set for ('' = every language); Polly voice ids do not tell it. */
        private readonly language = '',
    ) {
        this.client = new PollyClient({
            region: creds.region,
            credentials: { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey },
        });
    }

    synthesize(text: string, lang: string): Promise<TtsResult> {
        return this.speak(text, lang, 'text');
    }

    /** Polly speaks SSML natively (`TextType: 'ssml'`), so pauses and emphasis survive. */
    synthesizeSsml(ssml: string, lang: string): Promise<TtsResult> {
        return this.speak(ssml, lang, 'ssml');
    }

    /** The voice that speaks `lang`: the set voice only for its language — Vicki reads no Russian, Tatyana does. */
    private voiceFor(lang: string): string {
        const iso = (lang || 'en').split('-')[0].toLowerCase();
        const home = (this.language || '').split('-')[0].toLowerCase();
        const own = this.voice && (!home || iso === home || !DEFAULT_POLLY_VOICE[iso]) ? this.voice : '';
        return own || DEFAULT_POLLY_VOICE[iso] || this.voice || 'Joanna';
    }

    /** Gender of every Polly voice (one DescribeVoices), once. */
    private genders: Promise<Map<string, VoiceGender>> | null = null;

    async voiceGender(lang: string): Promise<VoiceGender | ''> {
        const voice = this.voiceFor(lang);
        this.genders ??= pollyGenders(this.client).catch(() => {
            this.genders = null; // try again next time
            return new Map<string, VoiceGender>();
        });
        return (await this.genders).get(voice.toLowerCase()) || DEFAULT_POLLY_GENDER[voice] || '';
    }

    private async speak(text: string, lang: string, textType: 'text' | 'ssml'): Promise<TtsResult> {
        const voice = this.voiceFor(lang);
        const resp = await this.client.send(
            new SynthesizeSpeechCommand({
                Text: text,
                TextType: textType,
                OutputFormat: 'pcm', // 16-bit signed 1-channel little-endian
                SampleRate: '16000',
                VoiceId: voice as VoiceId,
            }),
        );
        if (!resp.AudioStream) {
            throw new Error('Polly returned no audio stream');
        }
        const bytes = await resp.AudioStream.transformToByteArray();
        return { pcm: Buffer.from(bytes), sampleRate: 16000 };
    }
}
