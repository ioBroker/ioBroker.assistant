/**
 * Azure Cognitive Services Speech engines (STT + TTS).
 * Credentials: a subscription key + region (e.g. 'westeurope').
 */
import * as sdk from 'microsoft-cognitiveservices-speech-sdk';
import { isoToLocale } from './lang';
import { voiceFitsLanguage } from './speechLanguage';
import type { SttEngine } from './stt';
import type { TtsEngine, TtsResult } from './tts';
import type { VoiceGender } from './voiceGender';

/** List available Azure voices (short names like 'de-DE-KatjaNeural'), optionally filtered by locale. */
export async function listAzureVoices(key: string, region: string, locale: string): Promise<string[]> {
    const speechConfig = sdk.SpeechConfig.fromSubscription(key, region);
    const synth = new sdk.SpeechSynthesizer(speechConfig, null);
    try {
        const res = await synth.getVoicesAsync(locale || '');
        if (res.reason === sdk.ResultReason.VoicesListRetrieved) {
            return res.voices.map(v => v.shortName);
        }
        throw new Error(res.errorDetails || 'Azure voice list failed');
    } finally {
        synth.close();
    }
}

/** The gender of an Azure voice ('de-DE-KatjaNeural') from the voice list of its locale. */
async function azureVoiceGender(key: string, region: string, voice: string): Promise<VoiceGender | ''> {
    const speechConfig = sdk.SpeechConfig.fromSubscription(key, region);
    const synth = new sdk.SpeechSynthesizer(speechConfig, null);
    try {
        const locale = /^[a-z]{2,3}-[A-Z]{2}/.exec(voice)?.[0] || '';
        const res = await synth.getVoicesAsync(locale);
        if (res.reason !== sdk.ResultReason.VoicesListRetrieved) {
            throw new Error(res.errorDetails || 'Azure voice list failed');
        }
        const info = res.voices.find(v => v.shortName.toLowerCase() === voice.toLowerCase());
        return info?.gender === sdk.SynthesisVoiceGender.Female
            ? 'female'
            : info?.gender === sdk.SynthesisVoiceGender.Male
              ? 'male'
              : '';
    } finally {
        synth.close();
    }
}

/** Azure STT via `recognizeOnceAsync` fed from a PCM push stream (one short utterance). */
export class AzureStt implements SttEngine {
    constructor(
        private readonly key: string,
        private readonly region: string,
    ) {}

    async transcribe(pcm: Buffer, sampleRate: number, lang: string, hints?: string[]): Promise<string> {
        const speechConfig = sdk.SpeechConfig.fromSubscription(this.key, this.region);
        speechConfig.speechRecognitionLanguage = isoToLocale(lang);

        const format = sdk.AudioStreamFormat.getWaveFormatPCM(sampleRate, 16, 1);
        const pushStream = sdk.AudioInputStream.createPushStream(format);
        // The push stream needs a standalone ArrayBuffer (not the pooled Node Buffer view).
        const chunk = new ArrayBuffer(pcm.byteLength);
        new Uint8Array(chunk).set(pcm);
        pushStream.write(chunk);
        pushStream.close();

        const recognizer = new sdk.SpeechRecognizer(speechConfig, sdk.AudioConfig.fromStreamInput(pushStream));
        // A phrase list softly boosts recognition of the given domain vocabulary (device/room names) without
        // restricting the recognizer to only those words.
        if (hints?.length) {
            const phraseList = sdk.PhraseListGrammar.fromRecognizer(recognizer);
            for (const h of hints) {
                const term = (h || '').trim();
                if (term) {
                    phraseList.addPhrase(term);
                }
            }
        }
        try {
            const result = await new Promise<sdk.SpeechRecognitionResult>((resolve, reject) => {
                recognizer.recognizeOnceAsync(resolve, reject);
            });
            if (result.reason === sdk.ResultReason.RecognizedSpeech) {
                return result.text.trim();
            }
            if (result.reason === sdk.ResultReason.Canceled) {
                const details = sdk.CancellationDetails.fromResult(result);
                throw new Error(`Azure STT canceled: ${details.errorDetails || details.reason}`);
            }
            return '';
        } finally {
            recognizer.close();
        }
    }
}

/** Azure TTS to raw 24 kHz mono 16-bit PCM (no server-side playback). */
export class AzureTts implements TtsEngine {
    constructor(
        private readonly key: string,
        private readonly region: string,
        /** Full Azure voice name (e.g. 'de-DE-KatjaNeural'); empty → pick by language. */
        private readonly voice: string,
    ) {}

    /** The gender of the set voice from Azure's voice list, once; '' for Azure's own voice of the language. */
    private gender: Promise<VoiceGender | ''> | null = null;

    voiceGender(lang: string): Promise<VoiceGender | ''> {
        // without a voice that speaks the language Azure picks its own — which one, its API does not tell
        if (!this.voice || !voiceFitsLanguage(this.voice, lang)) {
            return Promise.resolve('');
        }
        this.gender ??= azureVoiceGender(this.key, this.region, this.voice).catch(() => {
            this.gender = null; // try again next time
            return '' as const;
        });
        return this.gender;
    }

    synthesize(text: string, lang: string): Promise<TtsResult> {
        return this.speak(lang, (synth, resolve, reject) => synth.speakTextAsync(text, resolve, reject));
    }

    /** Azure speaks SSML natively, so pauses and emphasis survive. */
    synthesizeSsml(ssml: string, lang: string): Promise<TtsResult> {
        return this.speak(lang, (synth, resolve, reject) => synth.speakSsmlAsync(ssml, resolve, reject));
    }

    private async speak(
        lang: string,
        run: (
            synth: sdk.SpeechSynthesizer,
            resolve: (r: sdk.SpeechSynthesisResult) => void,
            reject: (e: unknown) => void,
        ) => void,
    ): Promise<TtsResult> {
        const speechConfig = sdk.SpeechConfig.fromSubscription(this.key, this.region);
        speechConfig.speechSynthesisOutputFormat = sdk.SpeechSynthesisOutputFormat.Raw24Khz16BitMonoPcm;
        // the set voice only for its language (de-DE-KatjaNeural reads no Russian); otherwise Azure's voice for it
        if (this.voice && voiceFitsLanguage(this.voice, lang)) {
            speechConfig.speechSynthesisVoiceName = this.voice;
        } else {
            speechConfig.speechSynthesisLanguage = isoToLocale(lang);
        }

        // audioConfig=null → synthesise to memory only, no default-speaker output.
        const synth = new sdk.SpeechSynthesizer(speechConfig, null);
        try {
            const result = await new Promise<sdk.SpeechSynthesisResult>((resolve, reject) => {
                run(synth, resolve, reject);
            });
            if (result.reason === sdk.ResultReason.SynthesizingAudioCompleted) {
                return { pcm: Buffer.from(result.audioData), sampleRate: 24000 };
            }
            throw new Error(`Azure TTS failed: ${result.errorDetails || result.reason}`);
        } finally {
            synth.close();
        }
    }
}
