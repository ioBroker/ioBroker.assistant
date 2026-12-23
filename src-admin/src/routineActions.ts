/**
 * The actions of a routine as the editor shows them, and the JSON text the adapter stores
 * (`routines[].actions`, see `src/lib/routines.ts` `RoutineAction`). No React here.
 */

export type StateValue = string | number | boolean | null;

/** One line of the editor. */
export type EditorAction =
    | { kind: 'state'; id: string; value?: StateValue }
    | { kind: 'command'; command: string }
    | { kind: 'say'; say: string; room: string };

/** One routine of the settings (`native.routines`). */
export interface RoutineRow {
    name?: string;
    phrases?: string;
    /** JSON text; an array where a script wrote the settings. */
    actions?: unknown;
    reply?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

const KNOWN_KEYS = ['say', 'room', 'command', 'setState'];

/**
 * The stored actions as lines of the editor. An action that does several things becomes several lines, in the order the
 * adapter runs them (command, say, state). Null when the text is no list of actions the editor knows: then only the
 * JSON view shows it, and nothing hand-written gets lost.
 */
export function readActions(raw: unknown): EditorAction[] | null {
    let list: unknown = raw;
    if (raw === undefined || raw === null) {
        return [];
    }
    if (typeof raw === 'string') {
        if (!raw.trim()) {
            return [];
        }
        try {
            list = JSON.parse(raw);
        } catch {
            return null;
        }
    }
    if (!Array.isArray(list)) {
        return null;
    }
    const out: EditorAction[] = [];
    for (const item of list as unknown[]) {
        if (!isObject(item) || Object.keys(item).some(key => !KNOWN_KEYS.includes(key))) {
            return null;
        }
        const before = out.length;
        if (typeof item.command === 'string') {
            out.push({ kind: 'command', command: item.command });
        }
        if (typeof item.say === 'string') {
            out.push({ kind: 'say', say: item.say, room: typeof item.room === 'string' ? item.room : '' });
        }
        if (isObject(item.setState)) {
            const { id, value } = item.setState;
            if (value !== undefined && value !== null && typeof value === 'object') {
                return null;
            }
            out.push({ kind: 'state', id: typeof id === 'string' ? id : '', value: value as StateValue | undefined });
        }
        if (out.length === before) {
            return null;
        }
    }
    return out;
}

/** The lines of the editor as the JSON text the adapter reads; '' without any. */
export function writeActions(actions: EditorAction[]): string {
    if (!actions.length) {
        return '';
    }
    return JSON.stringify(
        actions.map(action => {
            if (action.kind === 'state') {
                return { setState: { id: action.id, value: action.value } };
            }
            if (action.kind === 'command') {
                return { command: action.command };
            }
            return action.room ? { say: action.say, room: action.room } : { say: action.say };
        }),
    );
}

/** How the value of a state is entered. */
export type ValueKind = 'boolean' | 'list' | 'number' | 'string' | 'any';

export interface ValueOption {
    value: StateValue;
    label: string;
}

/** Text of a state without a type of its own (or an unknown one): `true`, `21.5` and `text` as what they look like. */
export function parseLoose(text: string): StateValue | undefined {
    const trimmed = text.trim();
    if (!trimmed) {
        return undefined;
    }
    if (trimmed === 'true' || trimmed === 'false') {
        return trimmed === 'true';
    }
    return /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : text;
}

function typedKey(key: string, type: string | undefined): StateValue {
    if (type === 'number') {
        return Number(key);
    }
    if (type === 'boolean') {
        return key === 'true' || key === '1';
    }
    return type === 'string' ? key : (parseLoose(key) ?? key);
}

/** The values `common.states` allows, typed like the state; empty when it names none. */
export function valueOptions(common: Partial<ioBroker.StateCommon> | null | undefined): ValueOption[] {
    let states: unknown = common?.states;
    const type = common?.type;
    if (typeof states === 'string') {
        // the old form "0:off;1:on"
        const pairs = states
            .split(';')
            .map(part => [part.split(':')[0].trim(), part.split(':').slice(1).join(':').trim()])
            .filter(([key]) => key);
        states = Object.fromEntries(pairs);
    }
    if (Array.isArray(states)) {
        // a list names the values of a text state, and the positions 0, 1, 2 … of a number
        return states.map((label, i) => ({ value: type === 'number' ? i : String(label), label: String(label) }));
    }
    if (!isObject(states)) {
        return [];
    }
    return Object.entries(states)
        .map(([key, label]) => ({ value: typedKey(key, type), label: String(label || key) }))
        .filter(option => typeof option.value !== 'number' || !Number.isNaN(option.value));
}

export function valueKind(common: Partial<ioBroker.StateCommon> | null | undefined): ValueKind {
    if (valueOptions(common).length) {
        return 'list';
    }
    return common?.type === 'boolean' || common?.type === 'number' || common?.type === 'string' ? common.type : 'any';
}

/** The value for a state just chosen: the one entered before where it fits, else a start value (or none yet). */
export function fitValue(
    value: StateValue | undefined,
    common: Partial<ioBroker.StateCommon> | null | undefined,
): StateValue | undefined {
    switch (valueKind(common)) {
        case 'boolean':
            return typeof value === 'boolean' ? value : true;
        case 'number':
            return typeof value === 'number' ? value : undefined;
        case 'string':
            return typeof value === 'string' ? value : '';
        case 'list':
            return valueOptions(common).some(option => option.value === value) ? value : undefined;
        default:
            return value;
    }
}
