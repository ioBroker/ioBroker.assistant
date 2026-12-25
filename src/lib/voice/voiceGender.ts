/**
 * Gender of a TTS voice, so that the assistant speaks of itself in its form («я сделала» with a female voice).
 *
 * Azure and Polly tell it in their voice lists (their engines ask them). The others name their voices only: for them
 * the gender comes from the name — a convention in the id (Kokoro `af_heart`/`am_adam`, `…_female`, `…_Man`) or the
 * documented gender of a fixed set (Gemini = Google's Chirp 3 HD list, ElevenLabs' premade voices, OpenAI, HeyGen,
 * the Piper speakers of rhasspy/piper-voices). A voice that is not known stays '' — the table "voice per language" can
 * say it.
 */

export type VoiceGender = 'female' | 'male';

type Known = Record<string, VoiceGender>;

const F: VoiceGender = 'female';
const M: VoiceGender = 'male';

/** OpenAI: alloy and fable are left out, they are not clearly one or the other. */
const OPENAI: Known = {
    nova: F,
    shimmer: F,
    coral: F,
    sage: F,
    marin: F,
    onyx: M,
    echo: M,
    ash: M,
    ballad: M,
    verse: M,
    cedar: M,
};

/** Gemini TTS voices (Google Cloud Text-to-Speech, Chirp 3 HD). */
const GEMINI: Known = {
    achernar: F,
    aoede: F,
    autonoe: F,
    callirrhoe: F,
    despina: F,
    erinome: F,
    gacrux: F,
    kore: F,
    laomedeia: F,
    leda: F,
    pulcherrima: F,
    sulafat: F,
    vindemiatrix: F,
    zephyr: F,
    achird: M,
    algenib: M,
    algieba: M,
    alnilam: M,
    charon: M,
    enceladus: M,
    fenrir: M,
    iapetus: M,
    orus: M,
    puck: M,
    rasalgethi: M,
    sadachbia: M,
    sadaltager: M,
    schedar: M,
    umbriel: M,
    zubenelgenubi: M,
};

/** The premade ElevenLabs voices OpenRouter offers (river is neutral). */
const ELEVENLABS: Known = {
    sarah: F,
    alice: F,
    bella: F,
    jessica: F,
    laura: F,
    lily: F,
    matilda: F,
    george: M,
    adam: M,
    bill: M,
    brian: M,
    callum: M,
    charlie: M,
    chris: M,
    daniel: M,
    eric: M,
    harry: M,
    liam: M,
    roger: M,
    will: M,
};

const HEYGEN: Known = {
    nadine: F,
    tabitha: F,
    noelle: F,
    meredith: F,
    sabrina: F,
    bram: M,
    gareth: M,
    lucian: M,
    weston: M,
    vincent: M,
};

/** Single-speaker Piper voices by speaker name (`de_DE-thorsten-medium` → thorsten). */
const PIPER: Known = {
    thorsten: M,
    thorsten_emotional: M,
    karlsson: M,
    pavoque: M,
    kerstin: F,
    eva_k: F,
    ramona: F,
    irina: F,
    dmitri: M,
    denis: M,
    ruslan: M,
    lessac: F,
    amy: F,
    kathleen: F,
    kristin: F,
    joe: M,
    john: M,
    ryan: M,
    alan: M,
    alba: F,
    jenny_dioco: F,
    cori: F,
    siwis: F,
    gilles: M,
    tom: M,
    riccardo: M,
    paola: F,
    darkman: M,
    gosia: F,
    lada: F,
    huayan: F,
};

/** Words in a voice id that tell its gender (MiniMax `English_CalmWoman` is not split, `English_Trustworth_Man` is). */
const FEMALE_WORDS = new Set(['female', 'woman', 'women', 'lady', 'girl']);
const MALE_WORDS = new Set(['male', 'man', 'men', 'boy', 'bloke', 'guy', 'gentleman']);

/** The gender a word of the id tells: `multi_female_skye`, `en_US-hfc_male-medium`. */
function genderOfWords(voice: string): VoiceGender | '' {
    const words = voice
        .toLowerCase()
        .split(/[^a-z]+/)
        .map(w => w.replace(/\d+$/, ''));
    if (words.some(w => FEMALE_WORDS.has(w))) {
        return F;
    }
    return words.some(w => MALE_WORDS.has(w)) ? M : '';
}

/**
 * The gender of a voice known by its name, '' when not known.
 *
 * @param provider speech provider (openai, openrouter, piper …)
 * @param voice the voice as the provider names it
 * @param model the TTS model (OpenRouter: the family of the voices)
 */
export function knownVoiceGender(provider: string, voice: string, model = ''): VoiceGender | '' {
    const name = String(voice || '').trim();
    if (!name) {
        return '';
    }
    const low = name.toLowerCase();
    if (provider === 'openai') {
        return OPENAI[low] || '';
    }
    // ioBroker.voice: `supertonic:F1` … `supertonic:M5`, else one of its Piper voices
    const supertonic = provider === 'voice' && /^supertonic:([fm])\d$/.exec(low);
    if (supertonic) {
        return supertonic[1] === 'f' ? F : M;
    }
    if (provider === 'piper' || provider === 'voice') {
        // <locale>-<speaker>-<quality>
        const speaker = low.split('-').slice(1, -1).join('-');
        return PIPER[speaker] || genderOfWords(speaker);
    }
    if (provider === 'openrouter') {
        const family = model.toLowerCase();
        // Kokoro: <language letter><f|m>_<name>
        const kokoro = /^[a-z]([fm])_[a-z]/.exec(low);
        if (kokoro && family.includes('kokoro')) {
            return kokoro[1] === 'f' ? F : M;
        }
        const table = family.startsWith('google/')
            ? GEMINI
            : family.startsWith('elevenlabs/')
              ? ELEVENLABS
              : family.startsWith('heygen/')
                ? HEYGEN
                : family.startsWith('openai/')
                  ? OPENAI
                  : {};
        return table[low] || genderOfWords(name);
    }
    return genderOfWords(name);
}
