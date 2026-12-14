/**
 * Second check of a wake word a satellite detected itself. A satellite that asks for it (`USE_WAKE_WORD` in its
 * pipeline request, together with the phrase it detected) sends the audio from shortly *before* the detection, so the
 * recording starts with the wake word. The speech recognition hears that start, and its text has to contain the
 * phrase — otherwise the device was woken by the TV or a conversation, and the request is dropped without a sound.
 *
 * The device's own model cannot do this check: same model, same audio, same mistake. The speech recognition is a far
 * larger model and knows every wake word without training. Its text is compared by sound, not by spelling: a Russian
 * recognition writes "Хей Луна" for "hey_luna", Whisper writes "Hei Luna", "Окей, Набу" or "Alissa".
 */

/** Cyrillic letters in Latin, as close to how they sound as the comparison needs (ru, uk, be). */
const CYRILLIC: Record<string, string> = {
    а: 'a',
    б: 'b',
    в: 'v',
    г: 'g',
    ґ: 'g',
    д: 'd',
    е: 'e',
    ё: 'io',
    є: 'ie',
    ж: 'zh',
    з: 'z',
    и: 'i',
    і: 'i',
    ї: 'i',
    й: 'i',
    к: 'k',
    л: 'l',
    м: 'm',
    н: 'n',
    о: 'o',
    п: 'p',
    р: 'r',
    с: 's',
    т: 't',
    у: 'u',
    ў: 'u',
    ф: 'f',
    х: 'h',
    ц: 'ts',
    ч: 'ch',
    ш: 'sh',
    щ: 'sch',
    ъ: '',
    ы: 'i',
    ь: '',
    э: 'e',
    ю: 'iu',
    я: 'ia',
};

/** Spellings of the same sound, applied in this order (after `y`/`j` became `i`). */
const SOUNDS: [RegExp, string][] = [
    [/ph/g, 'f'],
    [/ck/g, 'k'],
    [/[cq]/g, 'k'],
    [/x/g, 'ks'],
    [/w/g, 'v'],
    [/z/g, 's'],
    [/[ae]i/g, 'ei'], // hey = hei = хей, okay = окей
    [/ee|ie/g, 'i'],
    [/oo|ou/g, 'u'],
    [/(.)\1+/g, '$1'], // Alissa = Alisa
];

/**
 * One word as it sounds, in plain Latin letters: lower case, without accents, Cyrillic transliterated, digits and
 * everything else dropped.
 *
 * @param word one word
 */
export function wordSound(word: string): string {
    let s = word
        .toLowerCase()
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .replace(/ß/g, 'ss')
        .replace(/[а-яёєіїґў]/g, ch => CYRILLIC[ch] ?? '')
        .replace(/[yj]/g, 'i')
        .replace(/[^a-z]/g, '');
    for (const [pattern, replacement] of SOUNDS) {
        s = s.replace(pattern, replacement);
    }
    return s;
}

/** The words of a text with where they end in it. */
function wordsOf(text: string): { sound: string; end: number }[] {
    const words: { sound: string; end: number }[] = [];
    for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
        const sound = wordSound(match[0]);
        if (sound) {
            words.push({ sound, end: (match.index ?? 0) + match[0].length });
        }
    }
    return words;
}

/** Edit distance of two strings, stopping early once it exceeds `limit` (then `limit + 1`). */
function distance(a: string, b: string, limit: number): number {
    if (Math.abs(a.length - b.length) > limit) {
        return limit + 1;
    }
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const row = [i];
        let best = i;
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + cost);
            best = Math.min(best, row[j]);
        }
        if (best > limit) {
            return limit + 1;
        }
        previous = row;
    }
    return previous[b.length];
}

/**
 * Where the wake word was heard in a transcript: the end of the words that sound like the phrase, or -1. Words are
 * compared without the spaces between them ("io broker" = "ioBroker", "на бу" = "Nabu"), and a few letters may differ:
 * one in four, at least one.
 *
 * @param transcript what the speech recognition heard
 * @param phrase the wake word as the device names it ("Hey Luna", "hey_luna", "261103_iobroker")
 * @returns index in `transcript` right after the wake word; -1 when it is not there; 0 for a phrase without letters
 */
export function wakePhraseEnd(transcript: string, phrase: string): number {
    const target = wordsOf(phrase)
        .map(w => w.sound)
        .join('');
    if (!target) {
        return 0; // nothing to compare with — the check cannot say no
    }
    const limit = Math.max(1, Math.floor(target.length / 4));
    const words = wordsOf(transcript);
    for (let i = 0; i < words.length; i++) {
        let candidate = '';
        for (let k = i; k < words.length; k++) {
            candidate += words[k].sound;
            if (candidate.length > target.length + limit) {
                break;
            }
            if (distance(candidate, target, limit) <= limit) {
                return words[k].end;
            }
        }
    }
    return -1;
}

/**
 * Whether a transcript contains the wake word.
 *
 * @param transcript what the speech recognition heard
 * @param phrase the wake word as the device names it
 */
export function wakePhraseHeard(transcript: string, phrase: string): boolean {
    return wakePhraseEnd(transcript, phrase) >= 0;
}

/**
 * What was said after the wake word: "Алиса, включи свет" → "включи свет". Words before it (the end of the TV
 * sentence the recording started in) go too. Null when the wake word is not in the transcript.
 *
 * @param transcript what the speech recognition heard
 * @param phrase the wake word as the device names it
 */
export function afterWakePhrase(transcript: string, phrase: string): string | null {
    const end = wakePhraseEnd(transcript, phrase);
    if (end < 0) {
        return null;
    }
    return transcript
        .slice(end)
        .replace(/^[\s\p{P}]+/u, '')
        .trim();
}
