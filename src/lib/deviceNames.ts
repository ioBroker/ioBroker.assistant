/**
 * Device and room names in more than one language. A house whose names are kept in German and Russian
 * (`common.name` `{de: "Stehlampe", ru: "Торшер"}`, or the smartName) can be talked to in both: a request is matched
 * against the names in its own language, the names in the other languages count as synonyms of them, and the
 * cloud model sees all of them.
 *
 * The languages of the names are those the assistant is spoken to in: the voice language, the language of the
 * system, and the languages of the wake words. Adapters fill `common.name` in all eleven ioBroker languages
 * themselves, mostly machine translated — those are not names anybody says, so the other languages are left out.
 */

import type { NluDevice } from './nlu';

/** The languages of ioBroker (`ioBroker.Languages`). */
const IOBROKER_LANGUAGES = new Set(['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn']);

/** A language code as ioBroker writes it ("de-DE" → "de", "zh-CN" → "zh-cn"), or '' when it is not one. */
export function ioBrokerLanguage(code: string | undefined): string {
    const lower = String(code || '')
        .trim()
        .toLowerCase()
        .replace('_', '-');
    if (IOBROKER_LANGUAGES.has(lower)) {
        return lower;
    }
    const base = lower.split('-')[0];
    return base === 'zh' ? 'zh-cn' : IOBROKER_LANGUAGES.has(base) ? base : '';
}

/**
 * The languages the names are matched and shown in, the primary one (the voice language) first.
 *
 * @param primary the voice language, else the language of the system
 * @param others the language of the system and those of the wake words; empty and unknown ones are skipped
 */
export function nameLanguages(primary: string, others: Iterable<string>): string[] {
    const languages: string[] = [];
    for (const code of [primary, ...others]) {
        const language = ioBrokerLanguage(code);
        if (language && !languages.includes(language)) {
            languages.push(language);
        }
    }
    return languages.length ? languages : ['en'];
}

/** The device model of one language, as the rules use it. */
export interface NamedModel {
    rooms: string[];
    devices: NluDevice[];
}

/**
 * Synonyms that turn the names of other languages into those of `model`: "Stehlampe" → "Торшер",
 * "Wohnzimmer" → "Гостиная". Devices are the same in every model (same states, `key`); a room is known by the
 * devices in it. Longer names first, so "Stehlampe Opa" is not cut into "Торшер Opa".
 *
 * @param model the model of the language the request is matched in
 * @param others the models of the other languages
 */
export function otherLanguageAliases(model: NamedModel, others: NamedModel[]): { from: string; to: string }[] {
    const byKey = new Map(model.devices.filter(d => d.key).map(d => [d.key!, d]));
    const aliases = new Map<string, string>();
    const add = (from: string, to: string): void => {
        const key = from.trim().toLowerCase();
        if (key && to.trim() && key !== to.trim().toLowerCase() && !aliases.has(key)) {
            aliases.set(key, to.trim());
        }
    };
    // own names win: a name that is a device here must not be rewritten into another one
    const own = new Set([...model.devices.map(d => d.name), ...model.rooms].map(n => n.trim().toLowerCase()));
    for (const other of others) {
        for (const device of other.devices) {
            const mine = device.key ? byKey.get(device.key) : undefined;
            if (!mine) {
                continue;
            }
            if (!own.has(device.name.trim().toLowerCase())) {
                add(device.name, mine.name);
            }
            if (device.room && mine.room && !own.has(device.room.trim().toLowerCase())) {
                add(device.room, mine.room);
            }
        }
    }
    return [...aliases]
        .map(([from, to]) => ({ from, to }))
        .sort((a, b) => b.from.length - a.from.length || a.from.localeCompare(b.from));
}

/**
 * The names of each device in the other languages, where they differ: key → ["Stehlampe"]. For the device list of the
 * cloud model, which then knows "Торшер / Stehlampe".
 *
 * @param model the model whose names are shown first
 * @param others the models of the other languages
 */
export function otherLanguageNames(model: NamedModel, others: NamedModel[]): Map<string, string[]> {
    const names = new Map<string, string[]>();
    for (const device of model.devices) {
        if (!device.key) {
            continue;
        }
        const seen = new Set([device.name.trim().toLowerCase()]);
        const list: string[] = [];
        for (const other of others) {
            const name = other.devices.find(d => d.key === device.key)?.name.trim() || '';
            if (name && !seen.has(name.toLowerCase())) {
                seen.add(name.toLowerCase());
                list.push(name);
            }
        }
        if (list.length) {
            names.set(device.key, list);
        }
    }
    return names;
}

/**
 * Which language a request names its devices in: the language of the question when it is one of the name
 * languages, else the one its wake word listens in, else the primary one.
 *
 * @param languages the name languages ({@link nameLanguages}), primary first
 * @param question the language the question was asked in, '' when unknown
 * @param listen the language of the wake word, '' when none
 */
export function requestNameLanguage(languages: string[], question: string, listen: string): string {
    for (const code of [question, listen]) {
        const language = ioBrokerLanguage(code);
        if (language && languages.includes(language)) {
            return language;
        }
    }
    return languages[0];
}
