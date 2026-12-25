/**
 * Speech output by the adapter ioBroker.voice (`synthesize` over the message bus, like the recognition in
 * parakeet.ts): Supertonic 3, one model for 31 languages, or one of its Piper voices. The audio is computed on the
 * CPU of the host where that instance runs.
 */
import type { MessageSender } from './parakeet';
import type { TtsEngine, TtsResult } from './tts';
import { knownVoiceGender, type VoiceGender } from './voiceGender';

/**
 * Used when no voice is chosen. A fixed one, not the default of ioBroker.voice: the cache and the gender of the
 * assistant depend on the voice, and this one speaks every language.
 */
export const DEFAULT_VOICE_ADAPTER_VOICE = 'supertonic:F1';

/** ioBroker.voice takes up to 1000 characters; shorter parts are answered in time also on a slow host. */
const MAX_PART = 500;

/** Split a long text at the ends of its sentences, a sentence that is too long at a space. */
export function splitSpeech(text: string, max = MAX_PART): string[] {
    const parts: string[] = [];
    let rest = text.trim();
    while (rest.length > max) {
        const head = rest.slice(0, max + 1);
        const sentence = Math.max(...['. ', '! ', '? ', '… '].map(end => head.lastIndexOf(end))) + 1;
        const space = head.lastIndexOf(' ');
        const at = sentence > max / 4 ? sentence : space > 0 ? space : max;
        parts.push(rest.slice(0, at).trim());
        rest = rest.slice(at).trim();
    }
    if (rest) {
        parts.push(rest);
    }
    return parts;
}

/** The samples of a 16-bit mono WAV file. */
function pcmOf(wav: Buffer): TtsResult {
    if (
        wav.length < 44 ||
        wav.toString('latin1', 0, 4) !== 'RIFF' ||
        wav.readUInt16LE(22) !== 1 ||
        wav.readUInt16LE(34) !== 16 ||
        wav.toString('latin1', 36, 40) !== 'data'
    ) {
        throw new Error('no 16-bit mono WAV audio');
    }
    return { pcm: wav.subarray(44, 44 + wav.readUInt32LE(40)), sampleRate: wav.readUInt32LE(24) };
}

/** One message to ioBroker.voice; an `{error}` in the answer rejects. */
async function ask(
    send: MessageSender,
    instance: string,
    command: string,
    message: Record<string, unknown>,
): Promise<Record<string, unknown>> {
    const answer = (await send(instance, command, message)) as Record<string, unknown> | null | undefined;
    if (!answer || typeof answer !== 'object') {
        throw new Error(`${instance} gave no answer`);
    }
    if (answer.error) {
        const error = typeof answer.error === 'string' ? answer.error : JSON.stringify(answer.error);
        const old = error.startsWith('Unknown Piper voice') && String(message.voice).startsWith('supertonic:');
        throw new Error(`${instance}: ${old ? 'this version has no Supertonic 3, update ioBroker.voice' : error}`);
    }
    return answer;
}

/** The voices of an instance of ioBroker.voice, for the settings. */
export async function listVoiceAdapterVoices(instance: string, send: MessageSender): Promise<string[]> {
    const answer = await ask(send, instance, 'piperVoices', {});
    return Array.isArray(answer)
        ? (answer as { value?: unknown }[]).map(v => (typeof v?.value === 'string' ? v.value : '')).filter(v => v)
        : [];
}

export class VoiceAdapterTts implements TtsEngine {
    private readonly voice: string;

    constructor(
        private readonly instance: string,
        voice: string,
        private readonly send: MessageSender,
    ) {
        if (!instance) {
            throw new Error('This speech output needs an instance of ioBroker.voice');
        }
        this.voice = voice || DEFAULT_VOICE_ADAPTER_VOICE;
    }

    voiceGender(): Promise<VoiceGender | ''> {
        return Promise.resolve(knownVoiceGender('voice', this.voice));
    }

    /** Let ioBroker.voice download the voice, if it does not have it yet; an uploaded one is always there. */
    async prepare(): Promise<void> {
        if (!this.voice.startsWith('custom:')) {
            await ask(this.send, this.instance, 'downloadPiperVoice', { voice: this.voice });
        }
    }

    async synthesize(text: string, lang: string): Promise<TtsResult> {
        const language = (lang || '').split('-')[0].toLowerCase();
        const pcm: Buffer[] = [];
        let sampleRate = 0;
        for (const part of splitSpeech(text)) {
            const answer = await ask(this.send, this.instance, 'synthesize', {
                text: part,
                voice: this.voice,
                ...(language ? { language } : {}),
            });
            let result: TtsResult;
            try {
                result = pcmOf(Buffer.from(typeof answer.audio === 'string' ? answer.audio : '', 'base64'));
            } catch (e) {
                throw new Error(`${this.instance}: ${(e as Error).message}`);
            }
            pcm.push(result.pcm);
            sampleRate = result.sampleRate;
        }
        return { pcm: Buffer.concat(pcm), sampleRate: sampleRate || 44100 };
    }
}
