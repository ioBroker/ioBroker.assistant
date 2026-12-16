/**
 * Messages that reach `onMessage` but are no request.
 *
 * js-controller hands a reply (`callback.ack`) to the callback that waits for it; when that callback is gone, the reply
 * arrives as a message of its own. That happens when the adapter restarted while another adapter was still answering
 * it: a pi-agent answer that comes after an update of the assistant. Answering such a reply sends it back with the same
 * `callback`, and a caller that does the same keeps both adapters in a loop (field report 2026-11-13: about 25 empty
 * `ask` a second between assistant.0 and pi-agent.0 after an update of the assistant).
 */

/** Whether the message is a late reply to a request of ours rather than a request. */
export function isLateReply(obj: { callback?: { ack?: boolean } | null } | null | undefined): boolean {
    return !!obj?.callback?.ack;
}

/** A recording to make text of (message `transcribe`) */
export interface TranscribeRequest {
    /** The recording, base64 */
    audio: string;
    /** `webm`, `mp4`, `ogg`, `wav`, `pcm` …: anything but WAV and PCM is decoded with ffmpeg */
    format: string;
    /** Only for `pcm` (16-bit mono) */
    sampleRate?: number;
    /** The language of the speaker as ioBroker writes it (`de`, `zh-cn`); empty = the voice language */
    language: string;
}

/** How long a recording may be as base64: about 6 MB of audio */
const MAX_TRANSCRIBE_AUDIO = 8_000_000;

/**
 * Check the message `transcribe`: only the text of a recording, without an answer. Used by callers that answer
 * themselves, e.g. Mio of the admin adapter, which asks its own AI.
 *
 * @param message the message as it came
 * @returns the request, or what is wrong with it
 */
export function readTranscribeRequest(message: unknown): TranscribeRequest | { error: string } {
    const msg = (message && typeof message === 'object' ? message : {}) as Record<string, unknown>;
    if (typeof msg.audio !== 'string' || !msg.audio) {
        return { error: 'no audio' };
    }
    if (msg.audio.length > MAX_TRANSCRIBE_AUDIO) {
        return { error: 'the recording is too long' };
    }
    const format = typeof msg.format === 'string' ? msg.format.toLowerCase().replace(/^\./, '').slice(0, 10) : '';
    // `de-DE` of a browser is `de` for the engines, `zh-CN` is `zh-cn`
    const raw = typeof msg.language === 'string' ? msg.language.trim().toLowerCase().replace('_', '-') : '';
    const language = raw.startsWith('zh') ? 'zh-cn' : /^[a-z]{2}(-|$)/.test(raw) ? raw.slice(0, 2) : '';
    const sampleRate = Number(msg.sampleRate);
    return {
        audio: msg.audio,
        format,
        language,
        ...(sampleRate > 0 ? { sampleRate } : {}),
    };
}
