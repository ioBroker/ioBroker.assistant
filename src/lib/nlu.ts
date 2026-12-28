/**
 * Tier-0 rule-based NLU (no model, no install, offline) — a TypeScript port of the proven matching
 * approach from the Python assistant "Hannah" (`core/hannah/nlu.py`), reduced to the intents this
 * adapter needs: turn on/off, set level, set color, and status queries.
 *
 * It matches a free-text command against the known rooms and devices (room + device + action, longest
 * match wins) and returns a structured {@link NluIntent} the caller executes directly via the ioBroker
 * API — bypassing the LLM entirely for the common commands. Anything it cannot confidently resolve
 * returns `null`, so the caller falls through to the local/cloud LLM.
 */

/** A device as the NLU needs to see it: friendly name, room, type and its controls (controlType → stateId). */
export interface NluDevice {
    name: string;
    /** The same device in every language: its primary state id (`deviceKey`), for names in several languages. */
    key?: string;
    room: string;
    /** type-detector type, e.g. 'light', 'socket', 'dimmer', 'rgb', 'thermostat'. */
    type: string;
    /** controlType → state id (e.g. `power`, `level`, `brightness`, `actual`, …). */
    controls: Record<string, string>;
    /** controlType → writable flag. */
    writable: Record<string, boolean>;
    /** controlType → ioBroker value type ('boolean'|'number'|'string'|…), to pick the right control. */
    types: Record<string, string>;
    /** controlType → ioBroker role (e.g. 'switch.light', 'level.dimmer'), to find the on/off switch. */
    roles?: Record<string, string>;
}

export type NluActionType =
    | 'on'
    | 'off'
    | 'level'
    | 'color'
    | 'query'
    | 'listByState'
    | 'categoryQuery'
    | 'timerSet'
    | 'timerQuery'
    | 'timerCancel'
    | 'alarmSet'
    | 'alarmQuery'
    | 'alarmCancel'
    | 'timeQuery'
    | 'dateQuery'
    | 'weatherQuery'
    | 'volumeSet';

export interface NluIntent {
    action: NluActionType;
    /** Single-device actions (on/off/level/color/query). */
    device?: NluDevice;
    /** State id to act on (writable for on/off/level/color, readable for query). */
    stateId?: string;
    /** Value to write (bool for on/off, number for level, hex/temp string for color). */
    value?: boolean | number | string;
    /**
     * Secondary write applied after the primary one — used to also flip a dimmer's on/off switch when
     * setting its level ("30%" → level 30 **and** switch on), when the device has a separate switch control.
     */
    also?: { stateId: string; value: boolean };
    /** Matched room display name, if any. */
    room?: string;
    confidence: number;
    // ── Aggregate query (action 'listByState'), e.g. "which windows are open" ──
    /** All devices of the queried category (e.g. every window). */
    devices?: NluDevice[];
    /** The queried device category, e.g. 'window'. */
    category?: string;
    /** Which state to report on, e.g. 'open'. */
    stateFilter?: string;
    // ── Category query (action 'categoryQuery'), e.g. "how is the air in the living room" ──
    /** Device types to read, in order of preference (e.g. ['airQuality']). */
    types?: string[];
    // ── Timer intents (timerSet/timerQuery/timerCancel) ──
    /** Duration in seconds for `timerSet`. */
    durationSec?: number;
    /** Optional timer/alarm label (e.g. "die Nudeln"), or a match hint for `timerCancel`/`alarmCancel`. */
    label?: string;
    // ── Alarm intents (alarmSet/alarmQuery/alarmCancel) ──
    /** Hour 0–23 for `alarmSet`. */
    hour?: number;
    /** Minute 0–59 for `alarmSet`. */
    minute?: number;
    /** Weekdays (0 = Sunday … 6 = Saturday) for `alarmSet`; empty = one-shot next occurrence. */
    weekdays?: number[];
    // ── Weather (action 'weatherQuery') ──
    /** Which part of the forecast was asked for. */
    when?: WeatherWhen;
    // ── Satellite volume (action 'volumeSet'): `value` = absolute level 0–100, or `delta` ──
    /** Relative change in percentage points ("lauter" = +10). */
    delta?: number;
    // ── A device command for later ("Licht in 2 Stunden aus", "Rollo um 22 Uhr zu"): never executed now ──
    /** Run the command after this many seconds. */
    delaySec?: number;
    /** Run the command at this clock time; `day` = days from today when said ("morgen" = 1), else the next one. */
    at?: { hour: number; minute: number; day?: number };
}

/** When a deferred command runs */
type CommandTime = { delaySec: number } | { at: { hour: number; minute: number; day?: number } };

/** The part of the forecast a weather question is about: current conditions, or a forecast day. */
export type WeatherWhen = 'now' | 'today' | 'tomorrow' | 'dayAfter';

/** Options of the {@link Nlu} that depend on what the adapter has configured. */
export interface NluOptions {
    /** A weather source is configured, so weather questions can be answered locally. */
    weather?: boolean;
}

const TURN_ON = new Set([
    // de/en
    'an',
    'ein',
    'einschalten',
    'anschalten',
    'anmachen',
    'aktiviere',
    'aktivieren',
    'starte',
    'start',
    'on',
    // ru
    'включи',
    'включить',
    'вруби',
    'врубить',
    'зажги',
    'запусти',
]);
const TURN_OFF = new Set([
    // de/en
    'aus',
    'ausschalten',
    'abschalten',
    'ausmachen',
    'deaktiviere',
    'deaktivieren',
    'stoppe',
    'stop',
    'off',
    // ru
    'выключи',
    'выключить',
    'выруби',
    'вырубить',
    'погаси',
    'потуши',
    'отключи',
]);
const QUERY_WORDS = new Set([
    // de/en
    'wie',
    'was',
    'ist',
    'sind',
    'status',
    'wieviel',
    'welche',
    'welcher',
    'zeig',
    'zeige',
    'laeuft',
    'how',
    'what',
    'is',
    'are',
    'show',
    // ru
    'какая',
    'какой',
    'какое',
    'сколько',
    'покажи',
    'что',
    'статус',
]);
/** Filler words removed before matching (so "mach das Licht an" → ["licht","an"]). */
const FILLER = new Set([
    // de/en
    'bitte',
    'mal',
    'doch',
    'denn',
    'einfach',
    'kannst',
    'du',
    'koenntest',
    'mach',
    'die',
    'das',
    'den',
    'der',
    'the',
    'please',
    'und',
    'im',
    'in',
    'auf',
    'zum',
    'zur',
    // ru
    'пожалуйста',
    'давай',
    'ну',
    'мне',
    'на',
    'в',
    'и',
]);
/** Color names (de + ru) → hex, or a special token for color temperature. */
const COLORS: Record<string, string> = {
    rot: '#FF0000',
    gruen: '#00FF00',
    blau: '#0000FF',
    gelb: '#FFFF00',
    orange: '#FF8000',
    lila: '#8000FF',
    pink: '#FF69B4',
    magenta: '#FF00FF',
    cyan: '#00FFFF',
    tuerkis: '#00CED1',
    weiss: '#FFFFFF',
    warmweiss: 'warm',
    kaltweiss: 'cold',
    красный: '#FF0000',
    зеленый: '#00FF00',
    синий: '#0000FF',
    голубой: '#00BFFF',
    желтый: '#FFFF00',
    оранжевый: '#FF8000',
    фиолетовый: '#8000FF',
    розовый: '#FF69B4',
    белый: '#FFFFFF',
};
/** Device types that accept a color. */
const COLOR_TYPES = new Set(['rgb', 'rgbSingle', 'rgbwSingle', 'hue', 'cie', 'ct']);

/** type-detector types that count as "windows" for the "which windows are open" aggregate query. */
const WINDOW_TYPES = new Set(['window', 'windowTilt']);
/** Words (de/en/ru, stemmed) that name a window. */
const WINDOW_WORDS = ['fenster', 'window', 'windows', 'окно', 'окна', 'окон'];
/**
 * Measurement words (de/en/ru, stemmed) → the `@iobroker/type-detector` device types that answer them.
 * This is what makes "wie ist die Luft im Wohnzimmer" work without a device being named: the question
 * is about a *kind* of value, not about one thing. Ported from the Python original's `category_words`
 * (`C:\iot\Hannah`, `core/hannah/settings_manager.py`), mapped onto our detector types.
 */
const CATEGORY_WORDS: { words: string[]; category: string; types: string[] }[] = [
    // Order matters, most specific first: `wordInText` is suffix-tolerant (it has to be, for German and
    // Russian inflection), so the bare word "luft" also matches "Luftdruck" and "Luftfeuchtigkeit". The
    // compound categories therefore have to be tested before the plain-"Luft" one, or they are unreachable.
    {
        words: ['luftfeucht', 'feuchtigkeit', 'feucht', 'humidity', 'humid', 'влажност'],
        category: 'humidity',
        types: ['humidity'],
    },
    {
        words: ['luftdruck', 'druck', 'pressure', 'давлени'],
        category: 'pressure',
        types: ['pressure'],
    },
    {
        words: ['helligkeit', 'hell', 'lux', 'beleuchtungsstaerke', 'brightness', 'illuminance', 'светло', 'яркост'],
        category: 'illuminance',
        types: ['illuminance'],
    },
    {
        words: ['luft', 'luftqualitaet', 'luftguete', 'raumluft', 'iaq', 'co2', 'voc', 'air', 'воздух'],
        category: 'airQuality',
        types: ['airQuality'],
    },
    {
        // Last: 'warm'/'temperatur' are the words people use most, so a more specific category above wins
        // when both appear ("wie warm und wie feucht ist es" is answered about the humidity).
        words: [
            'temperatur',
            'warm',
            'kalt',
            'grad',
            'temperature',
            'cold',
            'температур',
            'градус',
            'тепло',
            'холодно',
        ],
        category: 'temperature',
        types: ['temperature', 'thermostat'],
    },
];

/**
 * Small words a pure measurement question may carry besides the query word, the measurement word, the room and
 * "everywhere" (whole tokens, after the filler is gone). Anything else — "Какие бывают перепады температуры в
 * пустынях?", a room the house does not have — is a question the sensors cannot answer: it goes to the LLM.
 */
const CATEGORY_SMALL_WORDS = new Set([
    // de
    'es',
    'gerade',
    'grade',
    'jetzt',
    'aktuell',
    'momentan',
    'hier',
    'drinnen',
    'drin',
    'haus',
    'hause',
    'wohnung',
    'viel',
    'hoch',
    'gibt',
    'zimmer',
    'raum',
    'welchem',
    'welchen',
    'grad',
    'sag',
    'sage',
    'mir',
    'bei',
    'uns',
    'hat',
    'haben',
    // en
    'tell',
    'me',
    'us',
    'it',
    "it's",
    'its',
    "what's",
    'whats',
    'current',
    'currently',
    'now',
    'right',
    'here',
    'inside',
    'indoors',
    'house',
    'home',
    'level',
    'much',
    'degrees',
    'room',
    'rooms',
    'of',
    'at',
    'on',
    // ru
    'скажи',
    'подскажи',
    'какие',
    'сейчас',
    'здесь',
    'тут',
    'дома',
    'доме',
    'квартире',
    'у',
    'нас',
    'во',
    'по',
    'всех',
    'комнате',
    'комнатах',
    'градусов',
    'градуса',
    'показывает',
]);
/**
 * Small words of a pure "which windows are open" question, on top of {@link CATEGORY_SMALL_WORDS} ("gibt es",
 * "у нас", "дома").
 */
const WINDOW_SMALL_WORDS = new Set([
    'ein',
    'eine',
    'irgendein',
    'irgendwelche',
    'irgendwo',
    'noch',
    'gerade',
    'wo',
    'a',
    'an',
    'any',
    'there',
    'still',
    'where',
    'which',
    'some',
    'какие',
    'какое',
    'ли',
    'есть',
    'где',
    'где-нибудь',
    'где-то',
    'еще',
    'сейчас',
]);

/**
 * Common room words in de/en/ru: a room named in one language is also found by these words in the others
 * ("на кухне" → "Küche", "в спальне" → "Schlafzimmer"). Matched in their own forms only (кухня/кухне/кухню, see
 * {@link roomWordInText}). Anything else needs an nluAliases row.
 */
const ROOM_WORDS: string[][] = [
    ['kueche', 'kitchen', 'кухня'],
    ['schlafzimmer', 'bedroom', 'спальня'],
    ['badezimmer', 'bad', 'bathroom', 'ванная', 'ванна'],
    ['wohnzimmer', 'living room', 'livingroom', 'lounge', 'гостиная', 'зал'],
    ['flur', 'diele', 'korridor', 'corridor', 'hallway', 'коридор', 'прихожая'],
    ['buero', 'arbeitszimmer', 'office', 'study', 'кабинет', 'офис'],
    ['kinderzimmer', 'nursery', 'kids room', 'детская'],
    ['gaestezimmer', 'guest room', 'гостевая'],
    ['esszimmer', 'dining room', 'столовая'],
    ['toilette', 'wc', 'toilet', 'туалет'],
    ['keller', 'basement', 'cellar', 'подвал'],
    ['dachboden', 'attic', 'чердак'],
    ['garage', 'гараж'],
    ['garten', 'garden', 'сад'],
    ['balkon', 'balcony', 'балкон'],
    ['terrasse', 'terrace', 'терраса'],
    ['waschkueche', 'laundry', 'прачечная'],
];

/** German room words that are everyday English words: "how bad is the air" asks nothing about the bathroom. */
const ENGLISH_LOOKALIKES = new Set(['bad']);
/** Words only an English sentence has (for {@link ENGLISH_LOOKALIKES}). */
const ENGLISH_MARKERS = new Set([
    'how',
    'what',
    "what's",
    'whats',
    'is',
    'are',
    'it',
    "it's",
    'which',
    'there',
    'does',
]);

/** The room-word groups a (normalized) room name belongs to: a group word is the name or one of its words. */
function roomWordGroups(normName: string): string[][] {
    const words = normName.split(/\s+/);
    return ROOM_WORDS.filter(g => g.some(w => w === normName || words.includes(w)));
}

/** Words that ask about every room at once ("wie warm ist es überall"). */
const EVERYWHERE_WORDS = ['ueberall', 'alle', 'allen', 'everywhere', 'all', 'везде', 'всюду'];

/** Words (stemmed) that make a question a weather question on their own. */
const WEATHER_WORDS = ['wetter', 'wetterbericht', 'vorhersage', 'weather', 'forecast', 'погода', 'прогноз'];
/**
 * Precipitation words, matched as whole tokens: stemming "regen" would also catch "Regelung", and nobody
 * gives a smart home the order "rain" — these only ever start a question.
 */
const RAIN_TOKENS = new Set([
    'regnet',
    'regnen',
    'regen',
    'schneit',
    'schnee',
    'gewitter',
    'rain',
    'raining',
    'snow',
    'snowing',
    'дождь',
    'дождя',
    'снег',
    'гроза',
]);
/** A weather question about some other place or a later day is left to the LLM and its `get_weather` tool. */
const WEATHER_ELSEWHERE = new Set(['in', 'fuer', 'for', 'в', 'во', 'для']);
const WEATHER_LATER_RE =
    /(?<![\p{L}])(woche\p{L}*|wochenende|week\p{L}*|недел\p{L}*|выходн\p{L}*|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|monday|tuesday|wednesday|thursday|friday|saturday|sunday|понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье)(?![\p{L}])/u;

/** Words (stemmed) that name the playback volume. */
const VOLUME_WORDS = ['lautstaerke', 'volume', 'громкость'];
const LOUDER_TOKENS = new Set(['lauter', 'louder', 'громче', 'погромче']);
const QUIETER_TOKENS = new Set(['leiser', 'quieter', 'softer', 'тише', 'потише']);
const VOLUME_MAX_TOKENS = new Set(['maximum', 'max', 'voll', 'full', 'максимум', 'полную']);
const VOLUME_MIN_TOKENS = new Set(['minimum', 'min', 'минимум']);
/** Step of a bare "lauter"/"leiser", in percentage points. */
const VOLUME_STEP = 10;
/** "volume up" / "turn the volume down": a direction only together with a volume word. */
const VOLUME_UP_TOKENS = new Set(['up', 'hoch', 'rauf']);
const VOLUME_DOWN_TOKENS = new Set(['down', 'runter', 'herunter']);
/**
 * Small words a pure volume command may carry besides the volume words, the number, the room and a neutral verb
 * (whole tokens, after the filler is gone). Anything else ("включи радио Рекорд … с громкостью 40") means the
 * sentence asks for more than the volume, so the rule leaves all of it to the LLM.
 */
const VOLUME_SMALL_WORDS = new Set([
    // de
    'dem',
    'des',
    'am',
    'zu',
    'um',
    'bis',
    'es',
    'ein',
    'eine',
    'einen',
    'etwas',
    'bisschen',
    'wenig',
    'noch',
    'viel',
    'stufe',
    'stufen',
    'volle',
    'vollen',
    // en
    'to',
    'at',
    'on',
    'by',
    'of',
    'a',
    'it',
    'bit',
    'little',
    'slightly',
    'more',
    'level',
    'step',
    'steps',
    'can',
    'could',
    'you',
    // ru
    'до',
    'с',
    'со',
    'еще',
    'немного',
    'чуть',
    'чуть-чуть',
    'чуточку',
    'полной',
    'уровень',
    'можешь',
    'сделать',
]);
/** Word stems naming the speaker itself ("Lautstärke am Satelliten Mobil auf 30"). */
const SATELLITE_WORDS = ['satellit', 'сателлит', 'сателит', 'спутник'];
const PERCENT_TOKEN_RE = /^(?:\d+%?|%|prozent|percent|процент\p{L}*)$/u;

/** Words (de/en/ru, stemmed) that mean "open". */
const OPEN_WORDS = ['offen', 'geoeffnet', 'geoffnet', 'auf', 'open', 'открыт', 'открыта', 'открыты', 'открытые'];

/** Words (de/en/ru, stemmed) that make a query an on/off question ("is the light on?"). */
const ON_OFF_QUERY_WORDS = [
    'an',
    'ein',
    'aus',
    'eingeschaltet',
    'ausgeschaltet',
    'on',
    'off',
    'включен',
    'включена',
    'включено',
    'выключен',
    'выключена',
    'работает',
];

/**
 * State-id suffixes of pure measurements/indicators — never the on/off switch or level (but note ACTUAL
 * is NOT here: it is a valid read-back for "is it on"). Used to keep pickControl off metering states.
 */
const METER_SUFFIX =
    /(CONSUMPTION|ELECTRIC_POWER|CURRENT|VOLTAGE|ENERGY|POWER|LOWBAT|BATTERY|UNREACH|RSSI|TEMPERATURE)$/i;

// ── Timers / reminders (de/en/ru) ───────────────────────────────────────────
/**
 * Marks a command as being about a countdown timer. Never fires on the bare word "time" ("what time is
 * it") — it needs the full "timer". "timers?" carries no leading word boundary so German compounds
 * ("Küchentimer", "Eieruhr"-style) and the plural still match; the prefix forms keep a boundary.
 */
const TIMER_RE = /(?:(?<![\p{L}])(reminder|remind|erinner\p{L}*|таймер\p{L}*|напомн\p{L}*)|timers?)(?![\p{L}])/iu;
/** Words that turn a timer command into "cancel/stop the timer" (de/en/ru). */
const TIMER_CANCEL_RE =
    /(?<![\p{L}])(abbrech\p{L}*|beend\p{L}*|stopp?\p{L}*|loesch\p{L}*|cancel|delete|remove|clear|отмен\p{L}*|удал\p{L}*|сброс\p{L}*|стоп)(?![\p{L}])/iu;
/** Number words → digits (normalized: umlauts expanded), de/en/ru, plus common fractions. */
const NUMBER_WORDS: Record<string, string> = {
    ein: '1',
    eine: '1',
    einen: '1',
    eins: '1',
    zwei: '2',
    drei: '3',
    vier: '4',
    fuenf: '5',
    sechs: '6',
    sieben: '7',
    acht: '8',
    neun: '9',
    zehn: '10',
    elf: '11',
    zwoelf: '12',
    anderthalb: '1.5',
    eineinhalb: '1.5',
    halbe: '0.5',
    halb: '0.5',
    viertel: '0.25',
    dreiviertel: '0.75',
    one: '1',
    two: '2',
    three: '3',
    four: '4',
    five: '5',
    six: '6',
    seven: '7',
    eight: '8',
    nine: '9',
    ten: '10',
    eleven: '11',
    twelve: '12',
    half: '0.5',
    quarter: '0.25',
    один: '1',
    одну: '1',
    два: '2',
    две: '2',
    три: '3',
    четыре: '4',
    пять: '5',
    шесть: '6',
    семь: '7',
    восемь: '8',
    девять: '9',
    десять: '10',
};
/** Units 1–9 (normalized), de/en/ru — the parts of a spelled-out number above twelve */
const UNIT_WORDS: Record<string, number> = {
    eins: 1,
    zwei: 2,
    drei: 3,
    vier: 4,
    fuenf: 5,
    sechs: 6,
    sieben: 7,
    acht: 8,
    neun: 9,
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    один: 1,
    одна: 1,
    одно: 1,
    два: 2,
    две: 2,
    три: 3,
    четыре: 4,
    пять: 5,
    шесть: 6,
    семь: 7,
    восемь: 8,
    девять: 9,
};
/** 10–19, de/en/ru */
const TEEN_WORDS: Record<string, number> = {
    zehn: 10,
    elf: 11,
    zwoelf: 12,
    dreizehn: 13,
    vierzehn: 14,
    fuenfzehn: 15,
    sechzehn: 16,
    siebzehn: 17,
    achtzehn: 18,
    neunzehn: 19,
    ten: 10,
    eleven: 11,
    twelve: 12,
    thirteen: 13,
    fourteen: 14,
    fifteen: 15,
    sixteen: 16,
    seventeen: 17,
    eighteen: 18,
    nineteen: 19,
    десять: 10,
    одиннадцать: 11,
    двенадцать: 12,
    тринадцать: 13,
    четырнадцать: 14,
    пятнадцать: 15,
    шестнадцать: 16,
    семнадцать: 17,
    восемнадцать: 18,
    девятнадцать: 19,
};
/** Tens 20–90, de/en/ru */
const TEN_WORDS: Record<string, number> = {
    zwanzig: 20,
    dreissig: 30,
    vierzig: 40,
    fuenfzig: 50,
    sechzig: 60,
    siebzig: 70,
    achtzig: 80,
    neunzig: 90,
    twenty: 20,
    thirty: 30,
    forty: 40,
    fifty: 50,
    sixty: 60,
    seventy: 70,
    eighty: 80,
    ninety: 90,
    двадцать: 20,
    тридцать: 30,
    сорок: 40,
    пятьдесят: 50,
    шестьдесят: 60,
    семьдесят: 70,
    восемьдесят: 80,
    девяносто: 90,
};
const HUNDRED_WORDS = new Set(['hundert', 'einhundert', 'hundred', 'сто']);

/** Value of one spelled-out number word ("fuenfundzwanzig", "twenty-five", "fünfzig"), or null */
function numberWordValue(word: string): number | null {
    if (HUNDRED_WORDS.has(word)) {
        return 100;
    }
    const direct = TEN_WORDS[word] ?? TEEN_WORDS[word] ?? UNIT_WORDS[word];
    if (direct !== undefined) {
        return direct;
    }
    // de "fünfundzwanzig" (unit first, "ein" as in "einundzwanzig"), en "twenty-five"
    const de = /^(\p{L}+?)und(\p{L}+)$/u.exec(word);
    if (de && TEN_WORDS[de[2]] !== undefined && (de[1] === 'ein' || UNIT_WORDS[de[1]] !== undefined)) {
        return TEN_WORDS[de[2]] + (UNIT_WORDS[de[1]] ?? 1);
    }
    const en = /^(\p{L}+)-(\p{L}+)$/u.exec(word);
    if (en && TEN_WORDS[en[1]] !== undefined && UNIT_WORDS[en[2]] !== undefined) {
        return TEN_WORDS[en[1]] + UNIT_WORDS[en[2]];
    }
    return null;
}

/**
 * Spelled-out whole numbers up to 100 → digits in normalized text (de/en/ru): "fuenfzig prozent" → "50 prozent",
 * "twenty five" → "25", "двадцать пять" → "25", "one hundred" → "100". Speech recognition writes numbers as words
 * often enough that a level command would otherwise miss. Articles ("ein", "a") stay words.
 *
 * @param text normalized text
 */
export function spelledNumbersToDigits(text: string): string {
    const words = text.split(/\s+/).filter(Boolean);
    const out: string[] = [];
    for (let i = 0; i < words.length; i++) {
        const [, word, tail] = /^(.*?)([.,!?;:]*)$/u.exec(words[i])!;
        let value = numberWordValue(word);
        if (value === null) {
            // "one hundred", "a hundred", "ein hundert"
            const next = words[i + 1]?.replace(/[.,!?;:]+$/u, '');
            if (['one', 'a', 'ein'].includes(word) && next && HUNDRED_WORDS.has(next)) {
                out.push(`100${/[.,!?;:]+$/u.exec(words[i + 1])?.[0] || ''}`);
                i++;
                continue;
            }
            out.push(words[i]);
            continue;
        }
        let end = tail;
        // en "twenty five", ru "двадцать пять": a ten followed by a unit
        if (TEN_WORDS[word] !== undefined && !tail && i + 1 < words.length) {
            const [, nextWord, nextTail] = /^(.*?)([.,!?;:]*)$/u.exec(words[i + 1])!;
            if (UNIT_WORDS[nextWord] !== undefined) {
                value += UNIT_WORDS[nextWord];
                end = nextTail;
                i++;
            }
        }
        out.push(`${value}${end}`);
    }
    return out.join(' ');
}

/** Fixed phrases replaced up front so their fractions don't collide with the general number-word pass. */
const DURATION_PHRASES: [RegExp, string][] = [
    [/(?<![\p{L}])dreiviertelstunde(?![\p{L}])/iu, '45 minuten'],
    [/(?<![\p{L}])viertelstunde(?![\p{L}])/iu, '15 minuten'],
    [/(?<![\p{L}])eine? halbe stunde(?![\p{L}])/iu, '30 minuten'],
    [/(?<![\p{L}])halbe stunde(?![\p{L}])/iu, '30 minuten'],
    [/half an hour/iu, '30 minutes'],
    [/a half hour/iu, '30 minutes'],
    [/quarter of an hour/iu, '15 minutes'],
    [/quarter hour/iu, '15 minutes'],
    [/(?<![\p{L}])полтора часа(?![\p{L}])/iu, '90 минут'],
    [/(?<![\p{L}])полчаса(?![\p{L}])/iu, '30 минут'],
    // a unit without a number: "in einer Stunde", "in an hour", "через час", "через минуту"
    [/(?<![\p{L}])einer halben stunde(?![\p{L}])/iu, '30 minuten'],
    [/(?<![\p{L}])einer? (stunde|minute)(?![\p{L}])/iu, '1 $1'],
    [/(?<![\p{L}])an? (hour|minute)(?![\p{L}])/iu, '1 $1'],
    [/(?<![\p{L}])через (час|минуту)(?![\p{L}])/iu, 'через 1 $1'],
];
/** Prepositions of a delay: "in 2 Stunden", "nach 10 Minuten", "через 2 часа", "after 5 minutes" */
const DELAY_PREPOSITION_RE = /(?<![\p{L}])(?:in|nach|через|after)\s+/gu;
/**
 * A clock time that cannot be anything else: "22:30", "7 Uhr", "7 o'clock", "7 pm", "в 7 часов", "в 10 вечера",
 * "halb acht", "zwanzig nach sieben", "twenty past seven", "um 6.30" — unlike a bare "um 3", which is as often "um 3 lauter" or
 * "um 20 Prozent".
 */
const CLOCK_RE =
    /\d{1,2}:\d{2}|\d\s*(?:uhr|o.?clock|[ap]m)(?![\p{L}])|(?<![\p{L}])(?:в|во)\s+\d{1,2}\s*(?:час\p{L}*|утра|вечера|ночи|дня)(?![\p{L}])|(?<![\p{L}])(?:halb|viertel|dreiviertel|quarter|half past)\s|\d\s+(?:nach|vor)\s+(?:halb\s+)?\d{1,2}(?![\d:])|\d\s+past\s+\d{1,2}(?![\d:])|(?<![\p{L}])(?:um|gegen|at|в|во|к)\s+\d{1,2}\.\d{2}(?![\d,]|\.\d)/u;
/**
 * A clock time with a dot ("6.30 Uhr", "um 18.45", "Wecker auf 6.30", "в 6.30 утра"): two digits after the dot and
 * no further number part — so "21.5 Grad" (one digit) and the dates "24.12." / "24.12.2026" are left alone. It needs
 * an o'clock word after it ("Uhr", "o'clock", "утра"; "часов" only after "в") or a time preposition before it
 * ("um", "auf", "für", "at", "на", "в") without a unit after it ("auf 1.30 Stunden" is a duration).
 */
const DOT_CLOCK_RE =
    /(?<![\d.,])(\d{1,2})\.(\d{2})(?=\s*(?:uhr|o.?clock|утра|вечера|ночи|дня)(?![\p{L}]))|(?<=(?<![\p{L}])(?:в|во)\s+)(\d{1,2})\.(\d{2})(?=\s*час)|(?<=(?<![\p{L}])(?:um|gegen|auf|fuer|at|for|на|в|во|к)\s+)(\d{1,2})\.(\d{2})(?![\d,]|\.\d)(?!\s*(?:minut|stund|sekund|min|sek|hour|second|grad|prozent|percent|минут|секунд|градус|процент|час|[%°]))/u;
/** Percent values, removed before looking for a clock time ("um 20 Prozent" is no time) */
const PERCENT_RE = /\d+(?:[.,]\d+)?\s*(?:%|prozent|percent|процент\p{L}*)/giu;
/** Day words for a clock time, the longer first ("übermorgen" before "morgen") */
const DAY_WORDS: [RegExp, number][] = [
    [/(?<![\p{L}])(?:uebermorgen|day after tomorrow|послезавтра)(?![\p{L}])/u, 2],
    [/(?<![\p{L}])(?:morgen|tomorrow|завтра)(?![\p{L}])/u, 1],
    [/(?<![\p{L}])(?:heute|today|сегодня)(?![\p{L}])/u, 0],
];
const HOUR_RE = /(\d+(?:[.,]\d+)?)\s*(?:stunden?|hours?|hrs?|h|час(?:а|ов)?)(?![\p{L}])/giu;
const MIN_RE = /(\d+(?:[.,]\d+)?)\s*(?:minuten?|mins?|minutes?|минут[уы]?)(?![\p{L}])/giu;
const SEC_RE = /(\d+(?:[.,]\d+)?)\s*(?:sekunden?|secs?|seconds?|секунд[уы]?)(?![\p{L}])/giu;
/** Duration/number tokens stripped from a timer label ("timer für 5 minuten für die Nudeln" → "die Nudeln"). */
const LABEL_STOP_WORDS = new Set([
    'in',
    'im',
    'mich',
    'me',
    'my',
    'den',
    'die',
    'das',
    'der',
    'the',
    'a',
    'an',
    'auf',
    'noch',
    'ein',
    'eine',
    'einen',
    'timer',
    'reminder',
    'remind',
    'таймер',
    'на',
    'через',
    'про',
    'about',
    'to',
    'for',
    'fuer',
    'stunde',
    'stunden',
    'minute',
    'minuten',
    'min',
    'sekunde',
    'sekunden',
    'sec',
    'hour',
    'hours',
    'minutes',
    'seconds',
    'second',
    'час',
    'часа',
    'часов',
    'минут',
    'минуту',
    'минуты',
    'секунд',
    'секунду',
    'секунды',
    // the clock time and the command around it: "Wecker für 6.30 Uhr stellen" has no label, not "uhr stellen"
    'uhr',
    'oclock',
    'morgens',
    'abends',
    'nachts',
    'pm',
    'утра',
    'вечера',
    'ночи',
    'morgen',
    'heute',
    'uebermorgen',
    'tomorrow',
    'today',
    'завтра',
    'сегодня',
    'послезавтра',
    'wecker',
    'alarm',
    'будильник',
    'stellen',
    'stelle',
    'stell',
    'setzen',
    'setze',
    'setz',
    'einstellen',
    'aktivieren',
    'set',
    'поставь',
    'поставить',
    'установи',
    'установить',
    'заведи',
    'завести',
]);
/** Marker words after which a timer label follows ("… an die Nudeln", "remind me to call mom"). */
const LABEL_MARKERS = new Set(['an', 'fuer', 'for', 'to', 'about', 'про']);

// ── Alarms / wake-ups at a fixed clock time (de/en/ru) ──────────────────────
/**
 * Marks a command as being about an alarm / wake-up ("Wecker", "weck mich", "alarm", "будильник"). Like
 * {@link TIMER_RE}, "alarms?"/"wecker" carry no leading boundary so compounds ("Küchenwecker") and the
 * plural still match; the verb-prefix forms ("weck…", "разбуд…") keep a boundary. "буди…" and not just
 * "буд…": that would also catch "будет" (will be), and turn "будет ли дождь?" into an alarm query.
 */
const ALARM_RE = /(?:(?<![\p{L}])(weck\p{L}*|wake|буди\p{L}*|разбуд\p{L}*)|alarms?|wecker)(?![\p{L}])/iu;
/** Hour number words → digits (no fractions — those are handled by the clock regexes). de/en/ru, 1–12. */
const HOUR_WORDS: Record<string, string> = {
    ein: '1',
    eine: '1',
    einen: '1',
    eins: '1',
    zwei: '2',
    drei: '3',
    vier: '4',
    fuenf: '5',
    sechs: '6',
    sieben: '7',
    acht: '8',
    neun: '9',
    zehn: '10',
    elf: '11',
    zwoelf: '12',
    one: '1',
    two: '2',
    three: '3',
    four: '4',
    five: '5',
    six: '6',
    seven: '7',
    eight: '8',
    nine: '9',
    ten: '10',
    eleven: '11',
    twelve: '12',
    один: '1',
    два: '2',
    три: '3',
    четыре: '4',
    пять: '5',
    шесть: '6',
    семь: '7',
    восемь: '8',
    девять: '9',
    десять: '10',
    одиннадцать: '11',
    двенадцать: '12',
};
/** Weekday word (normalized, prefix-matched for inflection) → 0 (Sun) … 6 (Sat). */
const WEEKDAYS: [RegExp, number][] = [
    [/(?<![\p{L}])(montag|monday|понедельник)/iu, 1],
    [/(?<![\p{L}])(dienstag|tuesday|вторник)/iu, 2],
    [/(?<![\p{L}])(mittwoch|wednesday|сред)/iu, 3],
    [/(?<![\p{L}])(donnerstag|thursday|четверг)/iu, 4],
    [/(?<![\p{L}])(freitag|friday|пятниц)/iu, 5],
    [/(?<![\p{L}])(samstag|sonnabend|saturday|суббот)/iu, 6],
    [/(?<![\p{L}])(sonntag|sunday|воскресень)/iu, 0],
];

/**
 * Parse a clock time from free text (de/en/ru): "7:30", "7 Uhr", "7 Uhr 30", "halb acht" (7:30),
 * "viertel nach sieben" (7:15), "viertel vor acht"/"dreiviertel acht" (7:45), "zwanzig nach sieben" (7:20),
 * "zehn vor acht" (7:50), "fünf nach halb acht" (7:35), "half past seven", "twenty past seven",
 * "quarter past/to", "в 7 часов", plus am/pm. Returns {hour 0-23, minute 0-59} or null.
 */
export function parseClockTime(text: string, alarm = false): { hour: number; minute: number } | null {
    // Spelled-out numbers → digits first: "fuenfzehn uhr" → "15 uhr", "sechs uhr dreissig" → "6 uhr 30".
    let t = spelledNumbersToDigits(normalize(text));
    // Substitute the remaining hour number words → digits ("halb acht" → "halb 8"), leaving fraction words
    // intact. The articles "ein/eine/einen" only before "uhr" ("ein uhr"), not in "stelle einen wecker".
    t = t
        .split(/\s+/)
        .map((w, i, words) =>
            Object.prototype.hasOwnProperty.call(HOUR_WORDS, w) &&
            (!['ein', 'eine', 'einen', 'eins'].includes(w) || words[i + 1]?.replace(/[.,!?;:]+$/u, '') === 'uhr')
                ? HOUR_WORDS[w]
                : w,
        )
        .join(' ');

    const pm = /(?<![\p{L}])(pm|nachmittags|abends|вечера|вечером)(?![\p{L}])/u.test(t);
    const am = /(?<![\p{L}])(am|morgens|vormittags|utra|утра|утром|nachts)(?![\p{L}])/u.test(t);
    const applyMeridiem = (h: number): number => {
        if (pm && h < 12) {
            return h + 12;
        }
        if (am && h === 12) {
            return 0;
        }
        return h;
    };
    const ok = (h: number, m: number): { hour: number; minute: number } | null =>
        h >= 0 && h <= 23 && m >= 0 && m <= 59 ? { hour: h, minute: m } : null;

    let m: RegExpMatchArray | null;
    // HH:MM
    if ((m = t.match(/(?<!\d)(\d{1,2}):(\d{2})(?!\d)/))) {
        return ok(applyMeridiem(+m[1]), +m[2]);
    }
    // HH.MM ("6.30 Uhr", "um 18.45", "будильник на 6.30") — see DOT_CLOCK_RE. A minute out of range falls through.
    if ((m = t.match(DOT_CLOCK_RE))) {
        const time = ok(applyMeridiem(+(m[1] ?? m[3] ?? m[5])), +(m[2] ?? m[4] ?? m[6]));
        if (time) {
            return time;
        }
    }
    // "viertel nach H" → H:15 ; "viertel vor H" / "dreiviertel H" → (H-1):45
    if ((m = t.match(/viertel\s+nach\s+(\d{1,2})/))) {
        return ok(applyMeridiem(+m[1]), 15);
    }
    if ((m = t.match(/(?:viertel\s+vor|dreiviertel)\s+(\d{1,2})/))) {
        return ok(applyMeridiem((+m[1] + 23) % 24), 45);
    }
    if ((m = t.match(/quarter\s+past\s+(\d{1,2})/))) {
        return ok(applyMeridiem(+m[1]), 15);
    }
    if ((m = t.match(/quarter\s+to\s+(\d{1,2})/))) {
        return ok(applyMeridiem((+m[1] + 23) % 24), 45);
    }
    // "M nach H" → H:M, "M vor H" → (H-1):(60-M), "M nach/vor halb H" → (H-1):(30±M): "zwanzig nach sieben"
    // is 7:20, not 20:00 ("um 20"). Not before a unit: "5 nach 10 Minuten" is no clock time.
    if (
        (m = t.match(
            /(?<![\d:.,])(\d{1,2})\s+(nach|vor)\s+(halb\s+)?(\d{1,2})(?![\d:])(?![.,]\d)(?!\s*(?:minut|stund|sekund|min|sek))/u,
        ))
    ) {
        const minutes = +m[1];
        const hour = +m[4];
        if (!m[3] && minutes >= 1 && minutes <= 29) {
            return m[2] === 'nach'
                ? ok(applyMeridiem(hour), minutes)
                : ok(applyMeridiem((hour + 23) % 24), 60 - minutes);
        }
        if (m[3] && minutes >= 1 && minutes <= 14) {
            return ok(applyMeridiem((hour + 23) % 24), m[2] === 'nach' ? 30 + minutes : 30 - minutes);
        }
    }
    // "M past H" → H:M ("twenty past seven"). "M to H" is left out: "set lamp 2 to 5" is no clock time.
    if (
        (m = t.match(
            /(?<![\d:.,])(\d{1,2})\s+(?:minutes?\s+)?past\s+(\d{1,2})(?![\d:])(?![.,]\d)(?!\s*(?:minute|hour|second))/u,
        )) &&
        +m[1] >= 1 &&
        +m[1] <= 29
    ) {
        return ok(applyMeridiem(+m[2]), +m[1]);
    }
    // "halb H" (German) → (H-1):30 ; "half past H" (English) → H:30
    if ((m = t.match(/half\s+past\s+(\d{1,2})/))) {
        return ok(applyMeridiem(+m[1]), 30);
    }
    if ((m = t.match(/(?<![\p{L}])halb\s+(\d{1,2})/u))) {
        return ok(applyMeridiem((+m[1] + 23) % 24), 30);
    }
    // "H Uhr MM" / "H Uhr" / "H часов MM" — not the fraction of a number: "на 1,5 часа" is a duration, not 5 o'clock
    if ((m = t.match(/(?<![\d.,])(\d{1,2})\s*(?:uhr|часов|часа|час)\s*(\d{1,2})(?![\p{L}])/u))) {
        return ok(applyMeridiem(+m[1]), +m[2]);
    }
    if ((m = t.match(/(?<![\d.,])(\d{1,2})\s*(?:uhr|o.?clock|часов|часа|час)(?![\p{L}])/u))) {
        return ok(applyMeridiem(+m[1]), 0);
    }
    // "um/at/в H MM" — a time said in words ("at six thirty", "в шесть тридцать" → "at 6 30"): not "at 6".
    if (
        (m = t.match(
            /(?<![\p{L}])(?:um|at|в|во)\s+(\d{1,2})\s+(\d{2})(?![\d:.,])(?!\s*(?:minut|stund|sekund|min|sek|hour|second|минут|секунд|час|grad|prozent|percent|процент|градус|[%°]))/u,
        ))
    ) {
        const time = ok(applyMeridiem(+m[1]), +m[2]);
        if (time) {
            return time;
        }
    }
    // A wake-up: the alarm word already says it is a clock time, so "6.30" and "6 30" need no preposition right
    // before them ("будильник на завтра утром 6.30", "Wecker morgen früh 6 30").
    if (alarm) {
        if (
            (m = t.match(
                /(?<![\d.,:])(\d{1,2})(?:\.|\s+)(\d{2})(?![\d:,]|\.\d)(?!\s*(?:minut|stund|sekund|min|sek|hour|second|минут|секунд|час|grad|prozent|percent|процент|градус|[%°]))/u,
            ))
        ) {
            const time = ok(applyMeridiem(+m[1]), +m[2]);
            if (time) {
                return time;
            }
        }
    }
    // "um/at/в H" (bare hour after an explicit time preposition) — but not when a duration unit follows,
    // so "Timer um 5 Minuten" is not misread as 5 o'clock.
    if (
        (m = t.match(
            /(?<![\p{L}])(?:um|at|в|во)\s+(\d{1,2})(?![\d:])(?!\s*(?:minut|stund|sekund|min|sek|hour|second))/u,
        ))
    ) {
        return ok(applyMeridiem(+m[1]), 0);
    }
    // Bare hour qualified only by am/pm ("7 pm", "8 am").
    if ((pm || am) && (m = t.match(/(?<![\d.])(\d{1,2})(?![\d.:])/))) {
        return ok(applyMeridiem(+m[1]), 0);
    }
    return null;
}

/**
 * Parse recurrence from free text → weekday numbers (0 = Sun … 6 = Sat). "täglich"/"jeden Tag"/"daily"
 * → all 7; "wochentags"/"werktags"/"weekdays" → Mon–Fri; "wochenende"/"weekend" → Sat+Sun; otherwise the
 * union of the named weekdays. Empty array = one-shot.
 */
export function parseWeekdays(text: string): number[] {
    const t = normalize(text);
    if (/(?<![\p{L}])(taeglich|jeden tag|daily|every day|ежедневно|каждый день)(?![\p{L}])/u.test(t)) {
        return [0, 1, 2, 3, 4, 5, 6];
    }
    if (/(?<![\p{L}])(wochentags|werktags|weekdays|по будням|будни)(?![\p{L}])/u.test(t)) {
        return [1, 2, 3, 4, 5];
    }
    if (/(?<![\p{L}])(wochenende|weekend|выходн\p{L}*)(?![\p{L}])/u.test(t)) {
        return [0, 6];
    }
    const days = new Set<number>();
    for (const [re, day] of WEEKDAYS) {
        if (re.test(t)) {
            days.add(day);
        }
    }
    return [...days].sort();
}

/**
 * Parse a free-text duration ("1 Stunde 30 Minuten", "in 5 minuten", "полтора часа") into seconds; null
 * if none is found. With `assumeMinutes`, a bare number with no unit ("timer 5") counts as minutes.
 */
export function parseDurationSeconds(text: string, assumeMinutes = false): number | null {
    let t = normalize(text);
    for (const [re, rep] of DURATION_PHRASES) {
        t = t.replace(re, rep);
    }
    // Spelled-out numbers ("zwanzig minuten" → "20 minuten"), after the phrases so "halbe stunde" stays intact.
    t = spelledNumbersToDigits(t);
    // Replace standalone number words with digits so "fünf minuten" → "5 minuten".
    t = t
        .split(/\s+/)
        .map(w => (Object.prototype.hasOwnProperty.call(NUMBER_WORDS, w) ? NUMBER_WORDS[w] : w))
        .join(' ');

    let total = 0;
    let matched = false;
    const sum = (re: RegExp, factor: number): void => {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(t))) {
            total += parseFloat(m[1].replace(',', '.')) * factor;
            matched = true;
        }
    };
    sum(HOUR_RE, 3600);
    sum(MIN_RE, 60);
    sum(SEC_RE, 1);

    if (!matched && assumeMinutes) {
        const bare = t.match(/(?<![\d.])(\d+(?:[.,]\d+)?)(?![\d.])/);
        if (bare) {
            total = parseFloat(bare[1].replace(',', '.')) * 60;
            matched = true;
        }
    }
    return matched && total > 0 ? Math.round(total) : null;
}

/**
 * "Make it stop" words (de/en/ru), used to silence a ringing timer/alarm. Kept separate from the device
 * TURN_OFF set (no "aus") so it only reacts to an explicit stop/quiet phrase, not "turn the light off".
 */
const STOP_RE =
    /(?<![\p{L}])(stopp?\p{L}*|halt|aufhoer\p{L}*|ruhe|ruhig|genug|schluss|abbrech\p{L}*|beend\p{L}*|ende|still|cancel|enough|quiet|dismiss|silence|стоп|хватит|тихо|довольно|прекрат\p{L}*|отмен\p{L}*|замолч\p{L}*|тишин\p{L}*)(?![\p{L}])/iu;

/** True if the text is a "stop / be quiet" command (used to silence a ringing timer/alarm). */
export function isStopCommand(text: string): boolean {
    return STOP_RE.test(normalize(text));
}

/**
 * "Skript"/"script"/"скрипт" in any form, German compounds ("Lichtskript") and Cyrillic flexion ("скрипте") included,
 * plus JavaScript/TypeScript/Blockly. "script" only at the start of a word, so "description" or "subscription" do not
 * count; "скрипка"/"скрипит" are other words.
 */
const SCRIPT_RE = /skript|(?<![\p{L}])(?:java|type)?script|скрипт|blockly/iu;

/**
 * True if the text is about a script. Such a request goes to the cloud model only: the rules would take its details for
 * commands of their own ("… a script that switches the kitchen light every hour" was answered with the time).
 */
export function mentionsScript(text: string): boolean {
    return SCRIPT_RE.test(normalize(text));
}

/**
 * More words than a command has, spoken or typed: "Schalte das Licht im Wohnzimmer und in der Küche an und stelle
 * das Rollo im Schlafzimmer auf 30 Prozent" has 20.
 */
export const MAX_COMMAND_WORDS = 40;

/**
 * The number of words when a text is too long to be a command (more than {@link MAX_COMMAND_WORDS}), else 0. A prompt
 * of another adapter or a long letter is no command: the rules found "Seite 21_Alarm" and "Seite 02_Erdgeschoss" in
 * the system summary of the admin's Mio and set an alarm for 2 o'clock.
 *
 * @param text the request
 */
export function longTextWords(text: string): number {
    const words = text.split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word)).length;
    return words > MAX_COMMAND_WORDS ? words : 0;
}

/** "Dialogmodus", "dialog mode", "режим диалога" and their variants (on normalized text). */
const DIALOG_MODE_RE =
    /(?<![\p{L}])(?:dialog\p{L}*[\s-]*modus|gespraechs[\s-]*modus|unterhaltungs[\s-]*modus|dialog(?:ue)?[\s-]*mode|conversation[\s-]*mode|режим\p{L}*\s+(?:диалог|разговор)\p{L}*|диалогов\p{L}*\s+режим\p{L}*)(?![\p{L}])/iu;
const DIALOG_ON_RE =
    /(?<![\p{L}])(?:an|ein|einschalten|anschalten|anmachen|aktivier\p{L}*|start\p{L}*|beginn\p{L}*|on|enable\p{L}*|activate\p{L}*|включ\p{L}*|запуст\p{L}*|начн\p{L}*|начать|активир\p{L}*)(?![\p{L}])/iu;
const DIALOG_OFF_RE =
    /(?<![\p{L}])(?:aus|ausschalten|ausmachen|deaktivier\p{L}*|beend\p{L}*|stopp?\p{L}*|ende|off|disable\p{L}*|deactivate\p{L}*|end|exit|quit|выключ\p{L}*|отключ\p{L}*|останов\p{L}*|заверш\p{L}*|законч\p{L}*|выйд\p{L}*|выход\p{L}*)(?![\p{L}])/iu;
/** A question about the dialog mode is not a command to switch it ("how do I switch the dialog mode on?"). */
const DIALOG_QUESTION_RE =
    /^(?:wie|was|warum|wieso|weshalb|wozu|wofuer|gibt es|ist|sind|how|what|why|is|are|как|что|зачем|почему)(?![\p{L}])|(?<![\p{L}])ли(?![\p{L}])/iu;

/**
 * "Dialogmodus an" / "dialog mode off" / "включи режим диалога": switch the dialog mode of the satellite (it listens
 * again after every answer, without the wake word). null when the text is no such command — a question about it, a
 * longer sentence that only mentions it, or one that says both on and off.
 */
export function dialogCommand(text: string): 'on' | 'off' | null {
    const norm = normalize(text)
        .replace(/[.,!;:"„“«»]/g, ' ')
        .trim();
    if (!DIALOG_MODE_RE.test(norm) || DIALOG_QUESTION_RE.test(norm) || norm.split(/\s+/).length > 8) {
        return null;
    }
    // only the words around the mode phrase say on or off
    const rest = norm.replace(DIALOG_MODE_RE, ' ');
    const on = DIALOG_ON_RE.test(rest);
    const off = DIALOG_OFF_RE.test(rest);
    return on === off ? null : on ? 'on' : 'off';
}

/** Normalize for matching: lowercase, German umlauts → ascii, ß → ss, Russian ё → е. */
export function normalize(s: string): string {
    return s
        .toLowerCase()
        .replace(/ä/g, 'ae')
        .replace(/ö/g, 'oe')
        .replace(/ü/g, 'ue')
        .replace(/ß/g, 'ss')
        .replace(/ё/g, 'е');
}

const STRIP = /[.,!?;:()[\]]/g;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The start of a word its inflected forms share: longer words drop more trailing characters. */
function stemOf(word: string): string {
    return word.length >= 6 ? word.slice(0, word.length - 2) : word.length >= 5 ? word.slice(0, word.length - 1) : word;
}

/**
 * Does a name word appear in the text? Matches on a Unicode word boundary and allows a differing
 * suffix (crude stemming) so inflected forms match too — essential for Russian ("подсветку" for
 * "подсветка", "кокпита" for "кокпит"). Longer words drop more trailing characters.
 */
function wordInText(word: string, text: string): boolean {
    const stem = stemOf(word);
    try {
        return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(stem)}`, 'u').test(text);
    } catch {
        return text.includes(stem);
    }
}

const CYRILLIC_RE = /[Ѐ-ӿ]/u;
/** A normalized name in Latin letters only (umlauts are already ae/oe/ue). */
const LATIN_NAME_RE = /^[a-z0-9\s'-]+$/;
const CYRILLIC_TO_LATIN: Record<string, string> = {
    а: 'a',
    б: 'b',
    в: 'v',
    г: 'g',
    д: 'd',
    е: 'e',
    ж: 'zh',
    з: 'z',
    и: 'i',
    й: 'y',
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
    ф: 'f',
    х: 'h',
    ц: 'ts',
    ч: 'ch',
    ш: 'sh',
    щ: 'sch',
    ъ: '',
    ы: 'y',
    ь: '',
    э: 'e',
    ю: 'yu',
    я: 'ya',
};

/** Plain transliteration of normalized Russian text ("мобиль" → "mobil"); other characters stay. */
export function cyrillicToLatin(text: string): string {
    return text.replace(/[а-я]/gu, c => CYRILLIC_TO_LATIN[c] ?? c);
}

/**
 * Is a common room word ({@link ROOM_WORDS}) in the text? Stricter than {@link wordInText}, which takes every word
 * that begins like it: a word of another language counts in its own forms only ("кухне", "зале", "kitchens"), not
 * as the start of another word ("заливе", "official", "cellphone"), and a German word that is also an English one
 * not in an English sentence.
 */
function roomWordInText(word: string, text: string): boolean {
    const tokens = text.split(/\s+/);
    if (ENGLISH_LOOKALIKES.has(word) && tokens.some(t => ENGLISH_MARKERS.has(t))) {
        return false;
    }
    if (word.includes(' ')) {
        return wordInText(word, text); // "living room": the words in a row
    }
    const stem = stemOf(word);
    // Russian cases and plurals add up to two letters ("гаражах"), German and English one ("Küchen", "kitchens")
    const longest = word.length + (CYRILLIC_RE.test(word) ? 2 : 1);
    return tokens.some(t => t.startsWith(stem) && t.length <= longest);
}

/** A word of a room name in a token: stem-tolerant either way, and a Latin name in Cyrillic letters. */
function roomWordFits(word: string, token: string): boolean {
    return (
        wordInText(word, token) ||
        wordInText(token, word) ||
        (LATIN_NAME_RE.test(word) && CYRILLIC_RE.test(token) && wordInText(word, cyrillicToLatin(token)))
    );
}

/**
 * Directionless command verbs: they mark an imperative but carry no on/off/level of their own. A segment
 * holding nothing but such a verb and a device name ("schalte das Licht" in "schalte das Licht und die
 * Lampe an") may therefore borrow the action from its sibling segment.
 */
const NEUTRAL_VERBS = new Set([
    // de
    'schalte',
    'schalt',
    'schalten',
    'stelle',
    'stell',
    'stellen',
    'setze',
    'setz',
    'setzen',
    'drehe',
    'dreh',
    'fahre',
    'fahr',
    'mache',
    'machen',
    // en
    'set',
    'put',
    'turn',
    'switch',
    'change',
    'adjust',
    'make',
    // ru
    'поставь',
    'установи',
    'выстави',
    'сделай',
]);

/** Conjunctions that join two commands in one utterance (de/en/ru). */
const CONJUNCTIONS = 'und|sowie|dann|danach|and|then|plus|и|затем|потом';

/**
 * Separators between two commands: a run of conjunctions ("und dann"), a comma or a semicolon. A comma
 * directly followed by a digit is NOT a separator (decimal values like "50,5 %").
 */
const SPLIT_RE = new RegExp(`\\s*[;,](?!\\d)\\s*|\\s+(?:${CONJUNCTIONS})(?:\\s+(?:${CONJUNCTIONS}))*\\s+`, 'giu');

/**
 * Split a combined command ("Schalte A an und setze B auf 30 %") into its parts; a single-element array
 * when there is nothing to split.
 */
export function splitCommands(text: string): string[] {
    return text
        .split(SPLIT_RE)
        .map(s => s.trim())
        .filter(Boolean);
}

/** Normalized views of one command, shared by every matching step. */
interface Prepared {
    /** The original segment text (kept for the "?" test and the schedule parser). */
    raw: string;
    /** Lowercased/umlaut-expanded text with aliases applied — still contains filler words. */
    norm: string;
    /** `norm` split into words, filler removed. */
    tokens: string[];
    /** `tokens` joined by a space — the text every name matcher works on. */
    joined: string;
    tokenSet: Set<string>;
}

/**
 * The "what to do" half of a device command, kept separate from the "which device" half so the segments
 * of a combined command can share one verb ("Schalte A und B **an**").
 */
interface CommandFeatures {
    action: 'on' | 'off' | null;
    level: number | null;
    color: string | null;
    isQuery: boolean;
    /** The question asks about on/off ("ist das Licht an?"), not about a value ("wie warm ist es?"). */
    onOffQuery: boolean;
}

/** True when a segment states no action at all ("… und die Lampe") and may inherit its sibling's. */
function isBare(f: CommandFeatures): boolean {
    return !f.action && f.level === null && !f.color && !f.isQuery;
}

export class Nlu {
    private readonly rooms: string[];
    private readonly devices: NluDevice[];
    /** Synonym dictionary as normalized [from, to] pairs, applied to the input before matching. */
    private readonly aliases: [string, string][];
    private readonly opts: NluOptions;

    constructor(
        rooms: string[],
        devices: NluDevice[],
        aliases: { from: string; to: string }[] = [],
        opts: NluOptions = {},
    ) {
        this.rooms = rooms.filter(Boolean);
        this.devices = devices;
        this.opts = opts;
        this.aliases = aliases
            .map(a => [normalize(a.from || ''), normalize(a.to || '')] as [string, string])
            .filter(([from]) => from);
    }

    /**
     * Rewrite synonyms to canonical terms on the (normalized) input, matching whole words/phrases only
     * (Unicode boundaries). E.g. "tv" → "fernseher", "deckenlicht" → "licht wohnzimmer". No-op when the
     * dictionary is empty. Applied once up front so all downstream matching sees the canonical wording.
     */
    private applyAliases(norm: string): string {
        let out = norm;
        for (const [from, to] of this.aliases) {
            try {
                out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(from)}(?![\\p{L}\\p{N}])`, 'gu'), to);
            } catch {
                // Defensive: a malformed alias must never break parsing.
            }
        }
        return out;
    }

    /** Parse a single command; returns a structured intent or null if nothing could be resolved confidently. */
    parse(text: string): NluIntent | null {
        const p = this.prepare(text);
        return p ? this.parsePrepared(p, null) : null;
    }

    /**
     * Parse a possibly **combined** command into the intents to execute, in order:
     *  - several commands joined by a conjunction — "Schalte A an und setze B auf 30 %",
     *  - one verb driving several devices — "Schalte A und B an", where the segment that names only a
     *    device inherits its sibling's action.
     * Falls back to the single-command reading unless the split produces at least two intents, so a device
     * or room name containing "und"/"and" — or "1 Stunde und 30 Minuten" — still parses as one command.
     */
    parseAll(text: string): NluIntent[] {
        const combined = this.parseCombined(text);
        if (combined.length > 1) {
            return combined;
        }
        // Several commands, one of them for later, and not every part understood: the time must not be applied to
        // the whole sentence ("Licht an und Rollo in 10 Minuten zu" would switch the light on in 10 minutes).
        const whole = this.prepare(text);
        if (whole && splitCommands(text).length > 1 && this.parseWhen(whole)) {
            return [];
        }
        const single = this.parse(text);
        return single ? [single] : [];
    }

    /** Segment-wise parse of a combined command; `[]` unless it yields at least two intents. */
    private parseCombined(text: string): NluIntent[] {
        const segments = splitCommands(text);
        if (segments.length < 2) {
            return [];
        }
        const parts: Prepared[] = [];
        for (const segment of segments) {
            const p = this.prepare(segment);
            if (p) {
                parts.push(p);
            }
        }
        if (parts.length < 2) {
            return [];
        }
        const features = parts.map(p => this.extractFeatures(p));
        const intents: NluIntent[] = [];
        for (let i = 0; i < parts.length; i++) {
            // A segment stating no action borrows the nearest sibling's — looking ahead first, because the
            // verb usually comes last in this shape ("schalte A | und B **an**"). The time comes with it: in
            // "schalte A und B in 10 Minuten aus" both wait.
            let from = -1;
            if (isBare(features[i])) {
                from = features.findIndex((f, j) => j > i && !isBare(f));
                for (let j = i - 1; from < 0 && j >= 0; j--) {
                    from = isBare(features[j]) ? -1 : j;
                }
            }
            const inherited = from >= 0 ? features[from] : null;
            const inheritedTime = from >= 0 ? this.parseWhen(parts[from]) : null;
            const intent = this.parsePrepared(
                parts[i],
                inherited,
                inheritedTime && inheritedTime !== 'unclear' ? inheritedTime : null,
            );
            if (intent) {
                intents.push(intent);
            }
        }
        return intents.length > 1 ? intents : [];
    }

    /** Normalized views of a command (aliases applied, filler dropped); null when nothing remains to match. */
    private prepare(text: string): Prepared | null {
        const norm = this.applyAliases(normalize(text.replace(STRIP, ' ')));
        const tokens = norm.split(/\s+/).filter(t => t && !FILLER.has(t));
        if (!tokens.length) {
            return null;
        }
        return { raw: text, norm, tokens, joined: tokens.join(' '), tokenSet: new Set(tokens) };
    }

    /**
     * Resolve one prepared command. Device-independent intents (timer/alarm/time/aggregate query) are tried
     * first and never inherit anything; `inherited` supplies the action for a segment that names only a
     * device (see {@link parseCombined}).
     */
    private parsePrepared(
        p: Prepared,
        inherited: CommandFeatures | null,
        inheritedTime: CommandTime | null = null,
    ): NluIntent | null {
        // Timer / alarm intents ("timer 5 minuten", "weck mich um 7 Uhr", "wie lange noch") — before
        // window/device matching, and device-independent.
        const schedule = this.parseSchedule(p.raw, p.norm, p.joined);
        if (schedule) {
            return schedule;
        }

        // A command for later ("Licht in 2 Stunden aus", "выключи свет через 2 часа") must never run now: it
        // becomes a deferred device intent, or goes to the LLM. Before the time query — "через 2 часа" has "час".
        const time = this.parseWhen(p);
        if (time) {
            const roomName = this.findRoom(p.joined);
            const device = this.findDevice(p.joined, roomName);
            if (time !== 'unclear') {
                return device ? this.deferred(p, device, roomName, time) : null;
            }
            if (device) {
                return null; // "Licht um 7 aus" — maybe 7 o'clock, maybe not: the LLM asks or knows
            }
            // no device: "um 3 lauter" is a volume step, go on
        }

        // Time / date query ("what time is it", "which day is today") — device-independent, answered from
        // the host clock. After the schedule parse so a clock phrase with a timer/alarm keyword still wins.
        const timeQuery = this.parseTimeQuery(p.joined);
        if (timeQuery) {
            return timeQuery;
        }

        // Aggregate query first ("which windows are open") — before single-device matching.
        const windowsQuery = this.parseWindowsOpen(p);
        if (windowsQuery) {
            return windowsQuery;
        }

        const roomName = this.findRoom(p.joined);
        const device = this.findDevice(p.joined, roomName);
        if (!device) {
            // No device named — so "lauter" is meant for the speaker that heard it, "wie wird das Wetter" goes to
            // the weather adapter, and a question may still be about a kind of measurement. A named device
            // always wins: "Fernseher lauter" is about the TV.
            const features = this.extractFeatures(p);
            return this.parseVolume(p) ?? this.parseWeatherQuery(p, features) ?? this.parseCategoryQuery(p, features);
        }
        let features = this.extractFeatures(p);
        if (inherited && this.namesOnly(p, device, roomName)) {
            features = inherited;
            if (inheritedTime) {
                return this.deferred(p, device, roomName, inheritedTime, inherited);
            }
        }
        return this.buildDeviceIntent(device, roomName, features);
    }

    /**
     * When a command is meant to run: after a delay ("in 2 Stunden", "через полчаса", "in 10 minutes") or at a clock
     * time ("um 22 Uhr", "morgen um 7:30", "в 10 вечера", "at 10 pm"). `unclear`: a time that could be meant
     * otherwise ("um 7", a weekday, "jeden Tag") — a device command with it is left to the LLM. Null: no time.
     */
    private parseWhen(p: Prepared): CommandTime | 'unclear' | null {
        const norm = spelledNumbersToDigits(p.norm);
        DELAY_PREPOSITION_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = DELAY_PREPOSITION_RE.exec(norm))) {
            // the duration right after the preposition: "in der Küche" is no delay, "in 2 Stunden" is
            const words = norm.substring(m.index).split(/\s+/).slice(0, 5).join(' ');
            const seconds = parseDurationSeconds(words, false);
            if (seconds) {
                return { delaySec: seconds };
            }
        }
        // digits first, so a spelled-out percent ("um zwanzig Prozent") is removed as well
        const raw = spelledNumbersToDigits(normalize(p.raw)).replace(PERCENT_RE, ' ');
        const clock = parseClockTime(raw);
        if (!clock) {
            return null;
        }
        if (!CLOCK_RE.test(spelledNumbersToDigits(normalize(raw))) || parseWeekdays(p.norm).length) {
            return 'unclear';
        }
        const day = DAY_WORDS.find(([re]) => re.test(p.norm))?.[1];
        return { at: day === undefined ? { ...clock } : { ...clock, day } };
    }

    /** A device command for later: only switching and setting (a question about later is the LLM's) */
    private deferred(
        p: Prepared,
        device: NluDevice,
        roomName: string,
        time: CommandTime,
        features: CommandFeatures = this.extractFeatures(p),
    ): NluIntent | null {
        // "Licht an und in 2 Stunden wieder aus": two actions with one time — which one is meant for later?
        if (p.tokens.some(t => TURN_ON.has(t)) && p.tokens.some(t => TURN_OFF.has(t))) {
            return null;
        }
        const intent = this.buildDeviceIntent(device, roomName, features);
        if (!intent || !['on', 'off', 'level', 'color'].includes(intent.action)) {
            return null;
        }
        return { ...intent, ...time };
    }

    /** The action half of a command: on/off, level, color, and whether it is a question. */
    private extractFeatures(p: Prepared): CommandFeatures {
        return {
            action: this.findAction(p.tokenSet), // 'on' | 'off' | null
            level: this.findLevel(p.norm),
            color: this.findColor(p.joined),
            // A question ("ist das Licht an?") must never trigger a write — only the query branch does.
            isQuery: p.tokens.some(t => QUERY_WORDS.has(t)) || p.raw.trim().endsWith('?'),
            onOffQuery: ON_OFF_QUERY_WORDS.some(w => wordInText(w, p.joined)),
        };
    }

    /**
     * True when the segment holds nothing but the device name, its room and a directionless verb — the only
     * case in which borrowing a sibling's action is safe. Any unmatched word ("mach die Musik *lauter*")
     * means the segment carries an intent of its own that the rules do not cover: leave it to the LLM.
     */
    private namesOnly(p: Prepared, device: NluDevice, roomName: string): boolean {
        const known = [device.name, roomName]
            .filter(Boolean)
            .flatMap(n => normalize(n).split(/\s+/))
            .filter(Boolean);
        return p.tokens.every(t => NEUTRAL_VERBS.has(t) || known.some(w => wordInText(w, t) || wordInText(t, w)));
    }

    /** Turn a resolved device plus the command's action half into an intent (branches in priority order). */
    private buildDeviceIntent(device: NluDevice, roomName: string, f: CommandFeatures): NluIntent | null {
        // 1. Set level (dimmer/blind …) — needs a numeric level-like control.
        if (f.level !== null && !f.isQuery) {
            const stateId = this.pickControl(device, ['level', 'brightness', 'dimmer'], true, 'number');
            if (stateId) {
                const intent: NluIntent = {
                    action: 'level',
                    device,
                    stateId,
                    value: f.level,
                    room: roomName,
                    confidence: 0.9,
                };
                // Many dimmers have a separate on/off switch that setting the level does not flip — so also
                // turn it on (level > 0) / off (0%) if the device has one. Devices without a switch are
                // unaffected. The switch is found by role/type, not by name (not every device names it ON_SET).
                const sw = this.findSwitch(device, stateId);
                if (sw) {
                    intent.also = { stateId: sw, value: f.level > 0 };
                }
                return intent;
            }
        }

        // 2. Set color — only a hex color on a color-capable device (warm/cold color-temp is out of scope for v1).
        if (f.color && f.color.startsWith('#') && COLOR_TYPES.has(device.type) && !f.isQuery) {
            const stateId = this.pickControl(device, ['rgb', 'color', 'hue', 'cie', 'ct'], true);
            if (stateId) {
                return { action: 'color', device, stateId, value: f.color, room: roomName, confidence: 0.85 };
            }
        }

        // 3. Turn on / off — prefer a writable boolean switch (never a metering state like CONSUMPTION).
        if (f.action && !f.isQuery) {
            const stateId = this.pickControl(device, ['power', 'switch', 'on', 'level'], true, 'boolean');
            if (stateId) {
                // If only a numeric (dimmer/level) control is available, on/off means full/zero level, not a
                // boolean 1/0 (writing `true` to a 0–100 state would land on ~1%).
                const numeric = this.valueTypeOf(device, stateId) === 'number';
                return {
                    action: f.action,
                    device,
                    stateId,
                    value: numeric ? (f.action === 'on' ? 100 : 0) : f.action === 'on',
                    room: roomName,
                    confidence: 0.9,
                };
            }
        }

        // 4. Status query — read the right control: an on/off question ("is the light on?") reads the
        //    boolean switch/feedback; a value question ("what temperature?") reads the actual value.
        if (f.isQuery) {
            const order = f.onOffQuery
                ? ['power', 'switch', 'on', 'actual', 'level']
                : ['actual', 'value', 'level', 'power'];
            const stateId = this.pickControl(device, order, false, f.onOffQuery ? 'boolean' : undefined);
            if (stateId) {
                return { action: 'query', device, stateId, room: roomName, confidence: 0.7 };
            }
        }

        return null;
    }

    /**
     * Timer (countdown) / alarm (fixed clock time) command (de/en/ru). Requires a timer or alarm keyword,
     * then classifies in priority order:
     *  - a cancel word → `timerCancel` / `alarmCancel`,
     *  - a parseable clock time → `alarmSet` (with weekdays / label / room),
     *  - an explicit duration with a unit ("5 Minuten") → `timerSet` (so "weck mich in 5 Minuten" is a
     *    countdown, not a clock time),
     *  - a bare number: an hour in the alarm domain ("Wecker auf 8"), else minutes → `timerSet`,
     *  - otherwise → `timerQuery` / `alarmQuery` (list what is running).
     */
    private parseSchedule(raw: string, norm: string, joined: string): NluIntent | null {
        const isTimer = TIMER_RE.test(norm);
        const isAlarm = ALARM_RE.test(norm);
        if (!isTimer && !isAlarm) {
            return null;
        }
        // Prefer the alarm reading only when it is the sole keyword (so "erinnere mich um 7" → alarm, but
        // "timer …" stays a timer even if it also mentions "wecker").
        const alarmDomain = isAlarm && !isTimer;
        const room = this.findRoom(joined) || undefined;
        const label = (): string | undefined => this.findTimerLabel(norm) || undefined;
        const alarm = (hour: number, minute: number, confidence: number): NluIntent => ({
            action: 'alarmSet',
            hour,
            minute,
            weekdays: parseWeekdays(norm),
            label: label(),
            room,
            confidence,
        });

        if (TIMER_CANCEL_RE.test(norm)) {
            return { action: alarmDomain ? 'alarmCancel' : 'timerCancel', label: label(), room, confidence: 0.9 };
        }

        // Clock time first (parsed from the raw text — the normalized `norm` has ':' stripped, which would
        // turn "6:30" into "6 30"). The "um H" rule already refuses a following duration unit, and the ru
        // "H часов" o'clock form is resolved here before it could be mistaken for "H hours".
        const clock = parseClockTime(raw, alarmDomain);
        if (clock) {
            return alarm(clock.hour, clock.minute, 0.9);
        }

        // Explicit duration with a unit ("5 Minuten", "1 Stunde") → a countdown timer, even for "Wecker in …". From
        // the raw text with its decimal separators: `norm` has them stripped, which made "1.5 Stunden" 5 hours.
        const explicit = parseDurationSeconds(raw.replace(/(?<!\d)[.,]|[.,](?!\d)|[!?;:()[\]]/g, ' '), false);
        if (explicit) {
            return { action: 'timerSet', durationSec: explicit, label: label(), room, confidence: 0.9 };
        }

        // A bare number: an hour for an alarm ("Wecker auf 8"), otherwise minutes for a timer ("Timer 5"). An
        // article is no number: "hast du einen Wecker?" is a query, not 1 o'clock.
        const bare = parseDurationSeconds(
            norm
                .split(/\s+/)
                .filter(w => !['ein', 'eine', 'einen'].includes(w))
                .join(' '),
            true,
        );
        if (bare) {
            const hour = Math.round(bare / 60);
            if (alarmDomain && hour >= 0 && hour <= 23) {
                return alarm(hour, 0, 0.8);
            }
            return { action: 'timerSet', durationSec: bare, label: label(), room, confidence: 0.9 };
        }
        return { action: alarmDomain ? 'alarmQuery' : 'timerQuery', room, confidence: 0.7 };
    }

    /**
     * Extract a timer label: the text after the last marker word ("an", "for", "to", "про", …), stripped
     * of duration/number/filler tokens. "erinnere mich in 5 minuten an den ofen" → "ofen"; "timer für 5
     * minuten" → "" (no label). Operates on the normalized text (lowercased) — fine for a spoken reply.
     */
    private findTimerLabel(norm: string): string {
        const tokens = norm.split(/\s+/).filter(Boolean);
        let start = -1;
        for (let i = 0; i < tokens.length; i++) {
            if (LABEL_MARKERS.has(tokens[i])) {
                start = i + 1;
            }
        }
        if (start < 0 || start >= tokens.length) {
            return '';
        }
        const words = tokens.slice(start).filter(w => !LABEL_STOP_WORDS.has(w) && !/^\d+([.,]\d+)?$/.test(w));
        return words.join(' ').trim();
    }

    /**
     * "What time is it?" / "What's the date/day today?" (de/en/ru) → a device-independent time or date
     * query, answered directly by the adapter from the host clock (no LLM). The date branch is checked
     * first so "which day is it" is not swallowed by the time branch. Matching is stem-tolerant via
     * {@link wordInText}; "сейчас"/"today"/"monday" don't false-match "час"/"day" (word-boundary guarded).
     */
    private parseTimeQuery(text: string): NluIntent | null {
        const has = (w: string): boolean => wordInText(w, text);
        if (WEATHER_WORDS.some(has)) {
            return null; // "what is the weather the day after tomorrow" asks about the weather, not the date
        }
        const qualifier = (): boolean =>
            has('heute') ||
            has('welch') ||
            has('what') ||
            has('which') ||
            has('today') ||
            has('сегодня') ||
            has('какой') ||
            has('какое');
        // Date / weekday question.
        const isDate =
            has('datum') ||
            has('wochentag') ||
            has('date') ||
            has('число') ||
            has('дата') ||
            ((has('tag') || has('day') || has('день')) && qualifier());
        if (isDate) {
            return { action: 'dateQuery', confidence: 0.9 };
        }
        // Time-of-day question. "wie viel Uhr" needs both words so a bare "Uhr" (rare here) doesn't trigger.
        const isTime =
            has('spaet') ||
            has('uhrzeit') ||
            has('time') ||
            has('clock') ||
            has('час') ||
            has('время') ||
            (has('uhr') && has('viel'));
        if (isTime) {
            return { action: 'timeQuery', confidence: 0.9 };
        }
        return null;
    }

    /**
     * "Which windows are open?" (de/en/ru) → an aggregate query over all window devices. Matches when the
     * text mentions a window word AND an "open" word; optionally restricted to a matched room.
     */
    /**
     * "How is the air in the living room?", "how warm is it?", "how bright is it everywhere?" — a
     * question about a kind of measurement rather than about a named device. Returns null unless the
     * house actually has devices of that kind, so the LLM still gets its chance.
     *
     * Only treated as a category query when no device was named: "wie warm ist die Heizung" is about
     * that thermostat, and the device path answers it better.
     */
    private parseCategoryQuery(p: Prepared, features: CommandFeatures): NluIntent | null {
        if (!features.isQuery) {
            return null; // a statement, not a question — nothing to report
        }
        const match = CATEGORY_WORDS.find(c => c.words.some(w => wordInText(w, p.joined)));
        if (!match) {
            return null;
        }
        const roomName = this.findRoom(p.joined);
        const known = (t: string): boolean =>
            QUERY_WORDS.has(t) ||
            CATEGORY_SMALL_WORDS.has(t) ||
            CATEGORY_WORDS.some(c => c.words.some(w => wordInText(w, t))) ||
            EVERYWHERE_WORDS.some(w => wordInText(w, t));
        if (!this.onlyKnownWords(p, roomName, known)) {
            return null; // more than "temperature [in room]", or a place that is no room here → the LLM
        }
        const everywhere = EVERYWHERE_WORDS.some(w => wordInText(w, p.joined));
        const room = everywhere ? '' : roomName;
        const devices = this.devices.filter(d => match.types.includes(d.type) && (!room || d.room === room));
        if (!devices.length) {
            return null; // nothing of that kind here (or not in that room) → let the LLM answer
        }
        return {
            action: 'categoryQuery',
            category: match.category,
            types: match.types,
            devices,
            room: room || undefined,
            confidence: 0.8,
        };
    }

    /**
     * "Wie wird das Wetter morgen?", "regnet es heute?", "wie warm wird es übermorgen?" (de/en/ru) → the
     * configured weather adapter, read and spoken without an LLM. Only today, tomorrow and the day after
     * — other days, other places ("Wetter in Berlin") and the plain "wie warm ist es" (the house sensors,
     * see {@link parseCategoryQuery}) stay with their own paths.
     */
    private parseWeatherQuery(p: Prepared, features: CommandFeatures): NluIntent | null {
        if (!this.opts.weather) {
            return null;
        }
        const t = p.joined;
        const tokens = p.tokens;
        const has = (w: string): boolean => p.tokenSet.has(w);
        let when: WeatherWhen = 'now';
        if (has('uebermorgen') || t.includes('day after tomorrow') || has('послезавтра')) {
            when = 'dayAfter';
        } else if (has('heute') || has('today') || has('сегодня')) {
            when = 'today'; // also "heute Morgen"
        } else if (
            has('tomorrow') ||
            has('завтра') ||
            tokens.some((w, i) => w === 'morgen' && tokens[i - 1] !== 'guten')
        ) {
            when = 'tomorrow';
        }
        const weatherWord = WEATHER_WORDS.some(w => wordInText(w, t));
        const rain = tokens.some(w => RAIN_TOKENS.has(w));
        const temperature = (CATEGORY_WORDS.find(c => c.category === 'temperature')?.words || []).some(w =>
            wordInText(w, t),
        );
        // A temperature question is about the forecast only when it names a day; without one it is about the house.
        if (!weatherWord && !rain && !(temperature && features.isQuery && when !== 'now')) {
            return null;
        }
        // The filler list drops prepositions from the tokens, so look for them in the full text.
        if (WEATHER_LATER_RE.test(t) || p.norm.split(/\s+/).some(w => WEATHER_ELSEWHERE.has(w))) {
            return null;
        }
        return { action: 'weatherQuery', when, confidence: 0.85 };
    }

    /**
     * "Lautstärke 5", "Lautstärke auf 40 Prozent", "lauter", "etwas leiser", "volume 7", "громче" → the
     * playback volume of the satellite that heard it (or of the named room's satellite). A bare number up
     * to 10 is a step on a 1–10 scale, anything above is percent. "Wie ist die Lautstärke" is not a command.
     */
    private parseVolume(p: Prepared): NluIntent | null {
        const volumeWord = VOLUME_WORDS.some(w => wordInText(w, p.joined));
        const louder =
            p.tokens.some(w => LOUDER_TOKENS.has(w)) || (volumeWord && p.tokens.some(w => VOLUME_UP_TOKENS.has(w)));
        const quieter =
            p.tokens.some(w => QUIETER_TOKENS.has(w)) || (volumeWord && p.tokens.some(w => VOLUME_DOWN_TOKENS.has(w)));
        if (!louder && !quieter && !volumeWord) {
            return null;
        }
        const room = this.findRoom(p.joined) || undefined;
        if (!this.volumeOnly(p, room)) {
            return null;
        }
        const percent = /(?:prozent|percent|процент\p{L}*|%)/u.test(p.norm);
        // "ein bisschen lauter" is no step count — only digits and the number words from two upwards count.
        const num = spelledNumbersToDigits(p.tokens.join(' '))
            .split(' ')
            .map(w => (/^\d+$/.test(w) ? w : ['ein', 'eine', 'einen'].includes(w) ? '' : NUMBER_WORDS[w] || ''))
            .find(w => /^\d+$/.test(w));
        const n = num === undefined ? null : parseInt(num, 10);
        const scaled = n === null ? null : n <= 10 && !percent ? n * 10 : n;
        if (louder !== quieter) {
            const step = scaled ?? VOLUME_STEP;
            return { action: 'volumeSet', delta: louder ? step : -step, room, confidence: 0.85 };
        }
        if (!volumeWord) {
            return null;
        }
        let level = scaled;
        if (p.tokens.some(w => VOLUME_MAX_TOKENS.has(w))) {
            level = 100;
        } else if (p.tokens.some(w => VOLUME_MIN_TOKENS.has(w))) {
            level = VOLUME_STEP;
        }
        if (level === null) {
            return null;
        }
        return { action: 'volumeSet', value: Math.min(100, Math.max(0, level)), room, confidence: 0.85 };
    }

    /**
     * True when the command says nothing but the volume: volume words, louder/quieter, a number or percent, the
     * room, the speaker, a neutral verb and small words. Every other word — a play verb with its object, a station,
     * an artist, a device — is a request the rule does not cover ("включи радиостанцию Рекорд на сателите мобиль с
     * громкостью сорок процентов"): answering only its volume part would drop the rest, so it goes to the LLM.
     */
    private volumeOnly(p: Prepared, room: string | undefined): boolean {
        const roomWords = this.roomWords(room);
        return spelledNumbersToDigits(p.tokens.join(' '))
            .split(' ')
            .filter(Boolean)
            .every(
                t =>
                    PERCENT_TOKEN_RE.test(t) ||
                    LOUDER_TOKENS.has(t) ||
                    QUIETER_TOKENS.has(t) ||
                    VOLUME_UP_TOKENS.has(t) ||
                    VOLUME_DOWN_TOKENS.has(t) ||
                    VOLUME_MAX_TOKENS.has(t) ||
                    VOLUME_MIN_TOKENS.has(t) ||
                    VOLUME_SMALL_WORDS.has(t) ||
                    VOLUME_WORDS.some(w => wordInText(w, t)) ||
                    SATELLITE_WORDS.some(w => wordInText(w, t)) ||
                    // stem-tolerant: speech recognition wrote "Setzer Lautstärke auf fünfzig Prozent"
                    [...NEUTRAL_VERBS].some(v => wordInText(v, t)) ||
                    roomWords.some(w => roomWordFits(w, t)),
            );
    }

    private parseWindowsOpen(p: Prepared): NluIntent | null {
        const text = p.joined;
        if (!WINDOW_WORDS.some(w => wordInText(w, text)) || !OPEN_WORDS.some(w => wordInText(w, text))) {
            return null;
        }
        const roomName = this.findRoom(text);
        const known = (t: string): boolean =>
            QUERY_WORDS.has(t) ||
            WINDOW_SMALL_WORDS.has(t) ||
            CATEGORY_SMALL_WORDS.has(t) ||
            WINDOW_WORDS.some(w => wordInText(w, t)) ||
            OPEN_WORDS.some(w => wordInText(w, t)) ||
            EVERYWHERE_WORDS.some(w => wordInText(w, t));
        if (!this.onlyKnownWords(p, roomName, known)) {
            return null; // "welche Fenster sind in Berlin offen": not a question about this house's windows
        }
        const windows = this.devices.filter(d => WINDOW_TYPES.has(d.type) && (!roomName || d.room === roomName));
        if (!windows.length) {
            return null; // no window devices known → let the LLM handle it
        }
        return {
            action: 'listByState',
            category: 'window',
            stateFilter: 'open',
            devices: windows,
            room: roomName || undefined,
            confidence: 0.9,
        };
    }

    /**
     * The room whose significant words all appear in the text (stem-tolerant); longest name wins. A room with a
     * Latin name also matches its Cyrillic spelling ("на сателите мобиль" → "Mobil"): a Russian voice gets Russian
     * letters from speech recognition, whatever the room is called. Anything more distant needs an nluAliases row.
     */
    private findRoom(text: string): string {
        let best = '';
        let bestLen = 0;
        const latinText = CYRILLIC_RE.test(text) ? cyrillicToLatin(text) : '';
        for (const name of this.rooms) {
            const n = normalize(name);
            const words = n.split(/\s+/).filter(w => w.length >= 3);
            if (!words.length) {
                continue;
            }
            const latinName = latinText && LATIN_NAME_RE.test(n);
            if (
                words.every(w => wordInText(w, text) || (latinName && wordInText(w, latinText))) &&
                n.length > bestLen
            ) {
                best = name;
                bestLen = n.length;
            }
        }
        if (best) {
            return best;
        }
        // No name in the text: a common room word of another language ("на кухне" for "Küche"). Two rooms of the
        // same kind ("Bad oben", "Bad unten") are no answer — the word then stays unmatched and the rules step back.
        const byWord = this.rooms.filter(name =>
            roomWordGroups(normalize(name)).some(g => g.some(w => roomWordInText(w, text))),
        );
        return byWord.length === 1 ? byWord[0] : '';
    }

    /** The words that may name a room in a command: its own words and the common room words of its kind. */
    private roomWords(room: string | undefined): string[] {
        if (!room) {
            return [];
        }
        const n = normalize(room);
        return [
            ...n.split(/\s+/).filter(Boolean),
            ...roomWordGroups(n)
                .flat()
                .flatMap(w => w.split(' ')),
        ];
    }

    /**
     * True when every word of the command is a known one (`known`) or names the room: a question that says more
     * ("Какие бывают перепады температуры в пустынях?") or names a place the house does not have is not one the
     * rules can answer, and it must never be answered for all rooms instead.
     */
    private onlyKnownWords(p: Prepared, room: string | undefined, known: (t: string) => boolean): boolean {
        const roomWords = this.roomWords(room);
        return p.tokens.every(t => known(t) || roomWords.some(w => roomWordFits(w, t)));
    }

    /**
     * Device whose significant name words all appear in the text (stem-tolerant for inflection).
     * Prefers devices in the matched room; the longest matching name wins.
     */
    private findDevice(text: string, roomName: string): NluDevice | null {
        const normRoom = roomName ? normalize(roomName) : '';
        const spaces: NluDevice[][] = [];
        if (roomName) {
            spaces.push(this.devices.filter(d => d.room === roomName));
        }
        spaces.push(this.devices.filter(d => !roomName || d.room !== roomName));

        for (const space of spaces) {
            let best: NluDevice | null = null;
            let bestLen = 0;
            for (const dev of space) {
                const nk = normalize(dev.name);
                if (!nk || (normRoom && normRoom.includes(nk))) {
                    continue; // skip a device whose name is part of the room name
                }
                const words = nk.split(/\s+/).filter(w => w.length >= 3);
                if (!words.length) {
                    continue;
                }
                if (words.every(w => wordInText(w, text)) && nk.length > bestLen) {
                    best = dev;
                    bestLen = nk.length;
                }
            }
            if (best) {
                return best;
            }
        }
        return null;
    }

    private findAction(tokens: Set<string>): 'on' | 'off' | null {
        for (const t of tokens) {
            if (TURN_OFF.has(t)) {
                return 'off';
            }
            if (TURN_ON.has(t)) {
                return 'on';
            }
        }
        return null;
    }

    private findLevel(text: string): number | null {
        const m = spelledNumbersToDigits(text).match(/(\d+(?:[.,]\d+)?)\s*(?:prozent|percent|процент\w*|%)/u);
        return m ? parseFloat(m[1].replace(',', '.')) : null;
    }

    private findColor(text: string): string | null {
        for (const [name, hex] of Object.entries(COLORS)) {
            if (wordInText(name, text)) {
                return hex;
            }
        }
        return null;
    }

    /**
     * Pick a control state id. Tries the ordered controlType keys (preferring `preferType`, then any type),
     * then falls back to any usable **non-metering** control — so a query/command never lands on a
     * CONSUMPTION/CURRENT/… measurement. `mustWrite` additionally requires the control to be writable.
     */
    private pickControl(device: NluDevice, order: string[], mustWrite: boolean, preferType?: string): string {
        const types = device.types || {};
        const usable = (key: string): boolean => !!device.controls[key] && (!mustWrite || !!device.writable[key]);
        if (preferType) {
            // 1. an ordered key of the preferred value type (e.g. a boolean switch for on/off).
            for (const key of order) {
                if (usable(key) && types[key] === preferType) {
                    return device.controls[key];
                }
            }
            // 2. ANY control of the preferred type (non-metering). Catches a boolean switch stored under a
            //    non-standard control key (e.g. `ON_SET`), so on/off never lands on a numeric level/dimmer
            //    control when a real boolean switch exists on the device.
            for (const [key, id] of Object.entries(device.controls)) {
                if (usable(key) && types[key] === preferType && !METER_SUFFIX.test(id)) {
                    return id;
                }
            }
        }
        // 3. an ordered key of any type.
        for (const key of order) {
            if (usable(key)) {
                return device.controls[key];
            }
        }
        // 4. fallback: any usable non-metering control.
        for (const [key, id] of Object.entries(device.controls)) {
            if (usable(key) && !METER_SUFFIX.test(id)) {
                return id;
            }
        }
        return '';
    }

    /** The ioBroker value type ('boolean'|'number'|…) of a device control by its state id, '' if unknown. */
    private valueTypeOf(device: NluDevice, stateId: string): string {
        for (const [key, id] of Object.entries(device.controls)) {
            if (id === stateId) {
                return device.types[key] || '';
            }
        }
        return '';
    }

    /**
     * The device's on/off switch control (state id) other than `excludeStateId`, so a level command can also
     * power the device on. Role-based: a writable control with a `switch…` role wins; otherwise any writable
     * boolean, non-metering control; '' if the device has no separate switch.
     */
    private findSwitch(device: NluDevice, excludeStateId: string): string {
        const roles = device.roles || {};
        let fallback = '';
        for (const [key, id] of Object.entries(device.controls)) {
            if (id === excludeStateId || !device.writable[key] || METER_SUFFIX.test(id)) {
                continue;
            }
            const role = roles[key] || '';
            if (/^switch(\.|$)/i.test(role)) {
                return id; // a role-confirmed switch is the best match
            }
            if (!fallback && device.types[key] === 'boolean') {
                fallback = id; // any writable boolean control as a fallback
            }
        }
        return fallback;
    }
}
