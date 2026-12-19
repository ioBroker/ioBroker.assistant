/**
 * The language an answer is spoken in. The transports hand the TTS the language the satellite listens in, but an
 * answer can be in another one (a question asked in Russian on a German satellite, pi-agent answering in the language
 * of the question). A German voice reads Cyrillic letter by letter ("kyrillisch a, kyrillisch b …"), so the TTS
 * takes the language of the text:
 *
 * 1. the language the answering tier reported (pi-agent ≥ 0.10.1 returns `language`), unless the letters contradict it;
 * 2. otherwise the letters: a text in another script than the configured language (Cyrillic, Greek, CJK …) is spoken
 *    in the language of that script. Latin letters do not tell German from English: then the configured language
 *    stays, unless it is itself written in another script (a Russian satellite answering in Latin letters → English).
 *
 * {@link LanguageTts} applies this in front of every TTS engine; {@link VoicePerLanguage} picks the voice of the
 * table "voice per language" for it.
 */
import type { SttEngine } from './stt';
import type { TtsEngine, TtsResult } from './tts';
import type { VoiceGender } from './voiceGender';

export type { VoiceGender };

type Script = 'latin' | 'cyrillic' | 'greek' | 'cjk' | 'hangul' | 'arabic' | 'hebrew';

/** Script of the languages that are not written in Latin letters; everything else is Latin. */
const SCRIPT_OF: Record<string, Script> = {
    ru: 'cyrillic',
    uk: 'cyrillic',
    be: 'cyrillic',
    bg: 'cyrillic',
    sr: 'cyrillic',
    mk: 'cyrillic',
    kk: 'cyrillic',
    el: 'greek',
    zh: 'cjk',
    ja: 'cjk',
    ko: 'hangul',
    ar: 'arabic',
    fa: 'arabic',
    he: 'hebrew',
};

const LETTERS: [Script, RegExp][] = [
    ['latin', /[a-zÀ-ɏ]/gi],
    ['cyrillic', /[Ѐ-ӿ]/g],
    ['greek', /[Ͱ-Ͽ]/g],
    ['cjk', /[぀-ヿ㐀-鿿]/g],
    ['hangul', /[가-힯ᄀ-ᇿ]/g],
    ['arabic', /[؀-ۿ]/g],
    ['hebrew', /[֐-׿]/g],
];

/** Fewer letters than this say nothing about the language ("OK", "5 °C"). */
const MIN_LETTERS = 3;

/** Letters only Ukrainian has among the Cyrillic languages. */
const UKRAINIAN = /[ґєії]/i;
/** Kana: Japanese, not Chinese. */
const KANA = /[぀-ヿ]/;

/** ISO-639-1 code of a language or locale: 'ru-RU' → 'ru', 'zh-cn' → 'zh'. */
export function baseLanguage(lang: string | undefined): string {
    return String(lang || '')
        .trim()
        .split(/[-_]/)[0]
        .toLowerCase();
}

function scriptOf(lang: string): Script {
    return SCRIPT_OF[baseLanguage(lang)] || 'latin';
}

/** Grammar words of English and German: a device name hardly has two of them, a sentence has. */
const LATIN_GRAMMAR = new Set(
    "the a an is are was it its it's of to and this that there der die das den dem des ein eine einen ist sind war und es nicht".split(
        ' ',
    ),
);

/**
 * Does the text carry words of this language's script? For a language not written in Latin letters a few of its
 * letters are enough: "Температура (Küche): Kueche Sensor 1: 24 °C" is a Russian sentence with German names in it,
 * and an English voice would read the Russian words badly. Latin letters alone prove nothing (names, units, brands) —
 * unless they carry the grammar of a sentence: "The lamp "Свет" is on." is English with a Russian name.
 */
function hasOwnLetters(text: string, lang: string): boolean {
    const script = scriptOf(lang);
    if (script === 'latin') {
        return false;
    }
    const re = LETTERS.find(([s]) => s === script)?.[1];
    if (!re || (text.match(re) || []).length < MIN_LETTERS) {
        return false;
    }
    const latinWords = text.toLowerCase().match(/[a-zà-ɏ']+/g) || [];
    return latinWords.filter(w => LATIN_GRAMMAR.has(w)).length < 2;
}

/** The script most letters of the text are in; '' for too few letters. */
function dominantScript(text: string): Script | '' {
    let best: Script | '' = '';
    let most = 0;
    let total = 0;
    for (const [script, re] of LETTERS) {
        const count = (text.match(re) || []).length;
        total += count;
        if (count > most) {
            best = script;
            most = count;
        }
    }
    return total >= MIN_LETTERS ? best : '';
}

/**
 * The language a text is written in as far as its letters tell; '' for Latin letters (German or English?) and for
 * too few letters.
 */
export function scriptLanguage(text: string): string {
    const script = dominantScript(String(text || ''));
    switch (script) {
        case 'cyrillic':
            return UKRAINIAN.test(text) ? 'uk' : 'ru';
        case 'greek':
            return 'el';
        case 'cjk':
            return KANA.test(text) ? 'ja' : 'zh';
        case 'hangul':
            return 'ko';
        case 'arabic':
            return 'ar';
        case 'hebrew':
            return 'he';
        default:
            return '';
    }
}

/**
 * One line for the user turn of a cloud model: "answer in this language". The general hint in the system prompt
 * ("answer in the language of the question") is not enough for a conversation that ran in another language so far —
 * pi-agent answered a Russian question in German after German turns and a German system prompt.
 *
 * @param lang ISO-639-1 code of the question
 */
export function replyLanguageLine(lang: string): string {
    const base = baseLanguage(lang);
    switch (base) {
        case '':
            return '';
        case 'ru':
            return 'Ответь по-русски.';
        case 'uk':
            return 'Відповідай українською.';
        case 'de':
            return 'Antworte auf Deutsch.';
        case 'en':
            return 'Answer in English.';
        default: {
            let name = base;
            try {
                name = new Intl.DisplayNames(['en'], { type: 'language' }).of(base) || base;
            } catch {
                // an unknown code: the code itself
            }
            return `Answer in ${name}.`;
        }
    }
}

/**
 * The language to speak a text in.
 *
 * @param text what is spoken
 * @param configured the language the caller asked for (the satellite's language)
 * @param reported the language the answering tier reported ('' = none)
 * @returns ISO-639-1 code, or `configured` unchanged when nothing speaks against it
 */
export function speechLanguage(text: string, configured: string, reported?: string): string {
    const script = dominantScript(String(text || ''));
    const said = /^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(String(reported || '').trim()) ? baseLanguage(reported) : '';
    // a report is believed unless the letters contradict it (a "de" mark on a Cyrillic answer); Latin names inside a
    // Russian sentence do not contradict "ru"
    if (said && (!script || scriptOf(said) === script || hasOwnLetters(text, said))) {
        // the configured language in its own form ('de-DE'): same voice, same cache entry
        return said === baseLanguage(configured) ? configured : said;
    }
    if (!script || (!said && script !== scriptOf(configured) && hasOwnLetters(text, configured))) {
        return configured; // too few letters, or a sentence of the configured language with Latin names in it
    }
    const byLetters = scriptLanguage(text);
    if (scriptOf(configured) === script) {
        // the letters fit the configured language; only Ukrainian letters say more than "Cyrillic"
        return byLetters === 'uk' && baseLanguage(configured) !== 'uk' ? 'uk' : configured;
    }
    // Latin letters while the satellite speaks Russian: English is the best guess
    return byLetters || 'en';
}

/**
 * Words that say a Latin-script question is English or German. Only words of one of the two: "in", "an", "die",
 * "was", "will", "so", "man" are both and say nothing. Kept to what short spoken commands and questions use.
 */
const FUNCTION_WORDS: Record<'en' | 'de', ReadonlySet<string>> = {
    en: new Set(
        (
            "the what what's whats is are it it's its how turn switch please light lights time me my of to and you your " +
            'on off set tell which where when who open close this that temperature weather today tomorrow now much many ' +
            'does do can could would there all up down timer alarm minutes hours at for be play stop'
        ).split(' '),
    ),
    de: new Set(
        (
            'der den dem des das ist wie wer wo welche welcher welches schalte schalt mach mache ein eine einen aus bitte ' +
            'licht spät uhr und im es mir mein meine ich du sind auf zu wieviel viel wetter heute morgen jetzt gibt ' +
            'alle stelle stell setze öffne schließe temperatur minuten stunden wecker um nach noch lange sag sage mal ' +
            'kannst spiele spiel'
        ).split(' '),
    ),
};

/** Function words of `lang` in the words of a text; 0 for a language without a list. */
function functionWords(words: string[], lang: string): number {
    const list = FUNCTION_WORDS[lang as 'en' | 'de'];
    return list ? words.filter(w => list.has(w)).length : 0;
}

/**
 * The language a question is asked in, for the fixed answers of the rule NLU ("скажи, сколько сейчас времени" on a
 * German satellite was answered in German). Another script than the configured language's tells it by the letters
 * (like {@link speechLanguage}); for Latin letters English and German are told apart by function words — only with
 * at least two of them and more than twice as many as of the configured language, so a German command with an
 * English device name stays German and a French question on a French system is not taken for German.
 *
 * @returns ISO-639-1 code, or `configured` unchanged when nothing speaks against it
 */
export function questionLanguage(text: string, configured: string): string {
    const question = String(text || '');
    const script = dominantScript(question);
    if (!script) {
        return configured;
    }
    if (script !== 'latin') {
        return speechLanguage(question, configured);
    }
    const words = question.toLowerCase().match(/[\p{L}']+/gu) || [];
    const base = baseLanguage(configured);
    let best = '';
    let most = 0;
    for (const lang of ['en', 'de']) {
        const hits = functionWords(words, lang);
        if (hits > most) {
            best = lang;
            most = hits;
        }
    }
    if (!best || best === base || most < 2 || most <= 2 * functionWords(words, base)) {
        return configured;
    }
    return best;
}

/** How many answers {@link AnswerLanguages} remembers. */
const KEPT_LANGUAGES = 50;

/**
 * The language of recent answers, by their text. An answer travels as plain text through the tiers and transports to
 * the TTS; this finds its language again there. The key is the text without control markers ([[LISTEN]], [[DONE]]):
 * the assistant takes them out before speaking.
 */
export class AnswerLanguages {
    private readonly byText = new Map<string, string>();

    private static key(text: string): string {
        return String(text || '')
            .replace(/\[\[[A-Z]+\]\]/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /** Remember the language of an answer; anything but an ISO code (`ru`, `en-us`) is ignored. */
    remember(text: string, language: string): void {
        const lang = String(language || '')
            .trim()
            .toLowerCase();
        const key = AnswerLanguages.key(text);
        if (!key || !/^[a-z]{2,3}(-[a-z]{2,4})?$/.test(lang)) {
            return;
        }
        this.byText.delete(key);
        this.byText.set(key, lang);
        if (this.byText.size > KEPT_LANGUAGES) {
            this.byText.delete(this.byText.keys().next().value as string);
        }
    }

    /** The language remembered for this answer, '' for none. */
    languageOf(text: string): string {
        return this.byText.get(AnswerLanguages.key(text)) || '';
    }
}

/**
 * Can this voice speak the language? Told by the locale at the start of its name (`de_DE-thorsten-medium`,
 * `de-DE-KatjaNeural`, `de-DE-Klaus:MAI-Voice-2`); a name without a locale (OpenAI `alloy`, Gemini `Kore`) and a
 * multilingual Azure voice can speak every language.
 */
export function voiceFitsLanguage(voice: string, lang: string): boolean {
    const iso = baseLanguage(lang);
    const locale = /^([a-z]{2,3})[-_][A-Z]{2}(?![a-z])/.exec(String(voice || '').trim());
    if (!iso || !locale || /multilingual/i.test(voice)) {
        return true;
    }
    return locale[1] === iso;
}

/** A row of the table "voice per language": the voice and/or the TTS model ('' = the ones set above). */
export interface LanguageVoice {
    voice: string;
    model: string;
}

/**
 * The language code at the start of a table cell: 'de', 'de-DE' → 'de'. The column was a free text field with
 * suggestions, and picking one saved its label ('de – Deutsch'), so the code is read from the start.
 */
export function cellLanguage(value: unknown): string {
    const match = typeof value === 'string' ? /^\s*([a-z]{2,3})(?![a-z])/i.exec(value) : null;
    return match ? match[1].toLowerCase() : '';
}

/**
 * The table "voice per language" with a code in each language cell, or `null` when every cell has one already.
 * The column is a drop-down now, which shows nothing for 'de – Deutsch' or 'de-DE'.
 */
export function normalizeVoiceTable(rows: unknown): unknown[] | null {
    if (!Array.isArray(rows)) {
        return null;
    }
    let changed = false;
    const fixed = rows.map(row => {
        const language = (row as { language?: unknown } | null)?.language;
        const code = cellLanguage(language);
        if (!code || code === language) {
            return row;
        }
        changed = true;
        return { ...(row as object), language: code };
    });
    return changed ? fixed : null;
}

/** Parse the config table "voice per language" into ISO code → voice and model; rows without either are skipped. */
export function parseVoiceTable(rows: unknown): Record<string, LanguageVoice> {
    const table: Record<string, LanguageVoice> = {};
    if (!Array.isArray(rows)) {
        return table;
    }
    for (const row of rows as { language?: unknown; voice?: unknown; model?: unknown }[]) {
        const lang = cellLanguage(row?.language);
        const voice = typeof row?.voice === 'string' ? row.voice.trim() : '';
        const model = typeof row?.model === 'string' ? row.model.trim() : '';
        if (lang && (voice || model)) {
            table[lang] = { voice, model };
        }
    }
    return table;
}

/** Speech recognition providers a row of the table "voice per language" can choose (Piper only speaks). */
export type SttChoice = 'openai' | 'openrouter' | 'azure' | 'aws' | 'vosk' | 'parakeet';

const STT_CHOICES: readonly string[] = ['openai', 'openrouter', 'azure', 'aws', 'vosk', 'parakeet'];

/**
 * Parse the column "speech recognition" of the table "voice per language" into ISO code → provider. One model is
 * rarely good in every language (Canary of ioBroker.voice is fast and exact in Russian, but garbles German that
 * Whisper gets right), and the language is known before the recording: the wake word or the satellite says it.
 * Empty or unknown cells are skipped — that language keeps the provider above.
 */
export function parseSttTable(rows: unknown): Record<string, SttChoice> {
    const table: Record<string, SttChoice> = {};
    if (!Array.isArray(rows)) {
        return table;
    }
    for (const row of rows as { language?: unknown; stt?: unknown }[]) {
        const lang = cellLanguage(row?.language);
        const stt = typeof row?.stt === 'string' ? row.stt.trim() : '';
        if (lang && STT_CHOICES.includes(stt)) {
            table[lang] = stt as SttChoice;
        }
    }
    return table;
}

/** Where the speech recognition per language writes its debug line. */
export type DebugLog = { debug(msg: string): void };

/** One speech recognition per language, the main one for every other language. */
export class SttPerLanguage implements SttEngine {
    /**
     * @param main the speech recognition above, with its fallback
     * @param byLanguage ISO code → engine (with the same fallback) and its provider name for the log
     * @param log for one debug line per recording
     */
    constructor(
        readonly main: SttEngine,
        readonly byLanguage: Record<string, { name: string; engine: SttEngine }>,
        private readonly log: DebugLog,
    ) {}

    /** The engine for a language ('de-DE' counts as 'de'); undefined = the main one. */
    routeOf(lang: string): { name: string; engine: SttEngine } | undefined {
        return this.byLanguage[cellLanguage(lang)];
    }

    transcribe(pcm: Buffer, sampleRate: number, lang: string, hints?: string[]): Promise<string> {
        const route = this.routeOf(lang);
        if (route) {
            this.log.debug(`Speech-to-text for "${cellLanguage(lang)}": ${route.name}`);
        }
        return (route?.engine ?? this.main).transcribe(pcm, sampleRate, lang, hints);
    }

    /** Prepare the engine of `lang` and every engine of the table for its own language (Vosk loads a model each). */
    async prepare(lang: string): Promise<void> {
        const jobs: [SttEngine, string][] = [[this.routeOf(lang)?.engine ?? this.main, lang]];
        for (const [code, route] of Object.entries(this.byLanguage)) {
            if (code !== cellLanguage(lang)) {
                jobs.push([route.engine, code]);
            }
        }
        for (const [engine, code] of jobs) {
            await engine.prepare?.(code);
        }
    }
}

/** The gender in a table cell, '' for none. */
export function cellGender(value: unknown): VoiceGender | '' {
    const gender = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return gender === 'female' || gender === 'male' ? gender : '';
}

/**
 * Parse the column "gender" of the table "voice per language" into ISO code → gender. A row needs no voice for it:
 * language and gender alone tell the gender of the voice set above for that language.
 */
export function parseVoiceGenders(rows: unknown): Record<string, VoiceGender> {
    const genders: Record<string, VoiceGender> = {};
    if (!Array.isArray(rows)) {
        return genders;
    }
    for (const row of rows as { language?: unknown; gender?: unknown }[]) {
        const lang = cellLanguage(row?.language);
        const gender = cellGender(row?.gender);
        if (lang && gender) {
            genders[lang] = gender;
        }
    }
    return genders;
}

/** How one speaks of oneself per gender, as an example for the model. */
const SELF_FORMS: Record<string, Record<VoiceGender, string>> = {
    ru: { female: 'я сделала', male: 'я сделал' },
    uk: { female: 'я зробила', male: 'я зробив' },
    be: { female: 'я зрабіла', male: 'я зрабіў' },
    pl: { female: 'zrobiłam', male: 'zrobiłem' },
    cs: { female: 'udělala jsem', male: 'udělal jsem' },
    fr: { female: 'je suis prête', male: 'je suis prêt' },
    es: { female: 'estoy lista', male: 'estoy listo' },
    it: { female: 'sono pronta', male: 'sono pronto' },
    pt: { female: 'obrigada', male: 'obrigado' },
    el: { female: 'είμαι έτοιμη', male: 'είμαι έτοιμος' },
};

/** Name of a language in the language of the prompt ('Russisch', 'русский'), the code when Node.js has no name. */
function languageName(code: string, inLanguage: string): string {
    try {
        return new Intl.DisplayNames([inLanguage], { type: 'language' }).of(code) || code;
    } catch {
        return code;
    }
}

/**
 * Instruction for the cloud model (system prompt): the gender of the voice per answer language, so that it speaks of
 * itself in that form. Empty without genders. In the prompt language (de/en/ru), like the other hints.
 *
 * @param genders ISO code → gender of the voice ({@link parseVoiceGenders})
 * @param promptLanguage language of the instructions
 */
export function voiceGenderHint(genders: Record<string, VoiceGender>, promptLanguage: string): string {
    const lang = baseLanguage(promptLanguage) === 'ru' ? 'ru' : baseLanguage(promptLanguage) === 'de' ? 'de' : 'en';
    const words: Record<'de' | 'en' | 'ru', Record<VoiceGender, string>> = {
        de: { female: 'weiblich', male: 'männlich' },
        en: { female: 'female', male: 'male' },
        ru: { female: 'женский', male: 'мужской' },
    };
    const not = { de: 'nicht', en: 'not', ru: 'а не' }[lang];
    const items = Object.entries(genders).map(([code, gender]) => {
        const forms = SELF_FORMS[code];
        const other: VoiceGender = gender === 'female' ? 'male' : 'female';
        const example = forms ? ` («${forms[gender]}», ${not} «${forms[other]}»)` : '';
        return `${languageName(code, lang)} – ${words[lang][gender]}${example}`;
    });
    if (!items.length) {
        return '';
    }
    const list = items.join(', ');
    if (lang === 'ru') {
        return `Пол твоего голоса по языку ответа: ${list}. Говоря о себе на этом языке, используй грамматический род этого голоса, и в текстовых ответах тоже.`;
    }
    if (lang === 'de') {
        return `Geschlecht deiner Stimme je Antwortsprache: ${list}. Wenn du in dieser Sprache von dir selbst sprichst, nimm das grammatische Geschlecht dieser Stimme, auch in Textantworten.`;
    }
    return `The gender of your voice per answer language: ${list}. When you speak of yourself in that language, use the grammatical gender of that voice, in text answers too.`;
}

/** "Speak of yourself in the feminine" in the language itself, for the languages {@link SELF_FORMS} knows. */
const SELF_GENDER_LINES: Record<string, Record<VoiceGender, string>> = {
    ru: { female: 'О себе говори в женском роде', male: 'О себе говори в мужском роде' },
    uk: { female: 'Про себе говори в жіночому роді', male: 'Про себе говори в чоловічому роді' },
    be: { female: 'Пра сябе кажы ў жаночым родзе', male: 'Пра сябе кажы ў мужчынскім родзе' },
    pl: { female: 'Mów o sobie w rodzaju żeńskim', male: 'Mów o sobie w rodzaju męskim' },
    cs: { female: 'O sobě mluv v ženském rodě', male: 'O sobě mluv v mužském rodě' },
};

/**
 * One line for the user turn of a cloud model: speak of yourself in the gender of the voice that reads the answer. The
 * hint in the system prompt ({@link voiceGenderHint}) was not enough — pi-agent answered «теперь включил» with a
 * female Russian voice, after earlier turns in the male form. '' for a language whose speaker has no grammatical gender
 * ("ich habe", "I did") or without a gender.
 *
 * @param lang ISO-639-1 code of the answer
 * @param gender gender of the voice for that language
 */
export function selfGenderLine(lang: string, gender: VoiceGender | ''): string {
    const base = baseLanguage(lang);
    const forms = SELF_FORMS[base];
    if (!gender || !forms) {
        return '';
    }
    const other: VoiceGender = gender === 'female' ? 'male' : 'female';
    const own = SELF_GENDER_LINES[base];
    if (own) {
        const not = { ru: 'а не', uk: 'а не', be: 'а не', pl: 'a nie', cs: 'ne' }[base as 'ru'];
        return `${own[gender]}: «${forms[gender]}», ${not} «${forms[other]}».`;
    }
    return `Speak of yourself in the ${gender === 'female' ? 'feminine' : 'masculine'} form: «${forms[gender]}», not «${forms[other]}».`;
}

/** Log of the TTS layer. */
interface Logger {
    debug(msg: string): void;
}

/**
 * The outermost TTS layer: speaks every text in its own language ({@link speechLanguage}). `reported` looks up the
 * language the answering tier gave for exactly this text.
 */
export class LanguageTts implements TtsEngine {
    constructor(
        private readonly inner: TtsEngine,
        private readonly reported: ((text: string) => string | undefined) | undefined,
        private readonly log: Logger,
    ) {}

    /** The language `text` is spoken in when the caller asks for `lang`. */
    languageFor(text: string, lang: string): string {
        const spoken = speechLanguage(text, lang, this.reported?.(text));
        if (spoken !== lang) {
            this.log.debug(`TTS in '${spoken}' instead of '${lang}': "${String(text).slice(0, 40)}"`);
        }
        return spoken;
    }

    synthesize(text: string, lang: string): Promise<TtsResult> {
        return this.inner.synthesize(text, this.languageFor(text, lang));
    }

    synthesizeSsml(ssml: string, lang: string): Promise<TtsResult> {
        const spoken = this.languageFor(ssml.replace(/<[^>]*>/g, ' '), lang);
        return this.inner.synthesizeSsml
            ? this.inner.synthesizeSsml(ssml, spoken)
            : this.inner.synthesize(ssml, spoken);
    }

    prepare(lang: string): Promise<void> {
        return this.inner.prepare ? this.inner.prepare(lang) : Promise.resolve();
    }

    warm(phrases: string[], lang: string): Promise<number> {
        return this.inner.warm ? this.inner.warm(phrases, lang) : Promise.resolve(0);
    }

    voiceGender(lang: string): Promise<VoiceGender | ''> {
        return this.inner.voiceGender ? this.inner.voiceGender(lang) : Promise.resolve('');
    }
}

/**
 * The voices of the table "voice per language": one engine per row, the default engine for every other language.
 * Each engine has its own cache (the directory is per voice).
 */
export class VoicePerLanguage implements TtsEngine {
    constructor(
        private readonly fallback: TtsEngine,
        private readonly byLanguage: Record<string, TtsEngine>,
    ) {}

    private engineFor(lang: string): TtsEngine {
        return this.byLanguage[baseLanguage(lang)] || this.fallback;
    }

    synthesize(text: string, lang: string): Promise<TtsResult> {
        return this.engineFor(lang).synthesize(text, lang);
    }

    synthesizeSsml(ssml: string, lang: string): Promise<TtsResult> {
        const engine = this.engineFor(lang);
        return engine.synthesizeSsml ? engine.synthesizeSsml(ssml, lang) : engine.synthesize(ssml, lang);
    }

    /** The configured language and every language of the table: a Piper voice is a download of ~60 MB. */
    async prepare(lang: string): Promise<void> {
        await this.engineFor(lang).prepare?.(lang);
        for (const [code, engine] of Object.entries(this.byLanguage)) {
            if (code !== baseLanguage(lang)) {
                await engine.prepare?.(code);
            }
        }
    }

    warm(phrases: string[], lang: string): Promise<number> {
        return this.engineFor(lang).warm?.(phrases, lang) ?? Promise.resolve(0);
    }

    voiceGender(lang: string): Promise<VoiceGender | ''> {
        return this.engineFor(lang).voiceGender?.(lang) ?? Promise.resolve('');
    }
}
