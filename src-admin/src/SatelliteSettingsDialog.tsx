import React from 'react';

import {
    Alert,
    Box,
    Button,
    Chip,
    CircularProgress,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    Divider,
    FormControl,
    InputLabel,
    LinearProgress,
    MenuItem,
    Select,
    Slider,
    Switch,
    TextField,
    Tooltip,
    Typography,
} from '@mui/material';
import { Person as CustomIcon, UploadFile as UploadIcon } from '@mui/icons-material';
import { I18n } from '@iobroker/gui-components';

/** One wake word as the device describes it. */
interface WakeWord {
    id: string;
    phrase: string;
    languages: string[];
    /** Uploaded by the user (rather than shipped with the firmware) — can be deleted again. */
    custom?: boolean;
}

/** `satellites.<id>.availableWakeWords` as the adapter writes it. */
interface WakeWordList {
    max: number;
    words: WakeWord[];
    /**
     * False: the device was offered wake words from ioBroker and listed none of them — its firmware takes only its
     * own (like the Android app). Missing: not known yet, or the device takes them.
     */
    ownWords?: boolean;
}

/** Files picked for an upload, read and waiting for the user to confirm the phrase. */
interface PendingUpload {
    fileName: string;
    /** The `.tflite`, base64. */
    model: string;
    /** The `.json` that came with it, as text. */
    config: string;
    configName: string;
    phrase: string;
}

/** A wake word shipped with the adapter, installed with one click. */
interface BundledWakeWord {
    id: string;
    phrase: string;
    languages: string[];
    /** Already stored like an upload — then it is in the device's list. */
    installed: boolean;
}

/**
 * `20261103-085427-9b0f-microwakeword-iobroker.tflite` → `261103_iobroker`: the short name of a training run's
 * output, as the adapter gives it (`trainingName` in `wakeWords.ts`). `null` without a training date in the name.
 */
function trainingName(fileName: string): string | null {
    let date = '';
    const words = fileName
        .replace(/^.*[\\/]/, '')
        .toLowerCase()
        .replace(/\.(tflite|json|onnx)$/, '')
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/ß/g, 'ss')
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
        .filter(token => {
            const m = !date && /^20(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(token);
            if (m) {
                date = `${m[1]}${m[2]}${m[3]}`;
                return false;
            }
            return !(
                /^\d{4,}$/.test(token) ||
                (/^[0-9a-f]{4,8}$/.test(token) && /\d/.test(token) && /[a-f]/.test(token)) ||
                ['microwakeword', 'openwakeword', 'wakeword'].includes(token)
            );
        });
    return date ? `${date}_${words.join('_') || 'wake_word'}`.slice(0, 40) : null;
}

/** `hey_hannah.tflite` → `Hey Hannah`, the phrase guess for a model without its JSON. */
function phraseFromFileName(name: string): string {
    return name
        .replace(/\.tflite$/i, '')
        .split(/[_\-\s]+/)
        .filter(Boolean)
        .map(w => w[0].toUpperCase() + w.slice(1))
        .join(' ');
}

function readAsBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
        reader.onerror = () => reject(reader.error || new Error('read failed'));
        reader.readAsDataURL(file);
    });
}

export interface SatelliteSettingsProps {
    /** `assistant.0` */
    instanceId: string;
    /** Sanitised satellite state id, i.e. the segment under `satellites.`. */
    satId: string;
    room: string;
    /** Live values of every state under this satellite, keyed by the part after `satellites.<satId>.`. */
    values: Record<string, ioBroker.StateValue>;
    /** Object definitions of the control states, keyed the same way. Empty while still loading. */
    objects: Record<string, ioBroker.StateObject>;
    /** Names of the compound controls (channels), keyed by their object id under `controls.`. */
    groupNames?: Record<string, string>;
    loading: boolean;
    /** Write a value; `prop` is relative to `satellites.<satId>.`. */
    onWrite: (prop: string, value: ioBroker.StateValue) => void;
    /** sendTo the adapter instance (wake-word upload/delete). */
    sendTo: (command: string, message: Record<string, unknown>) => Promise<unknown>;
    onClose: () => void;
}

/**
 * A number as the device meant it: with as many decimals as the step has (step 0.001 → 0.5, not 0.5000000237…),
 * otherwise without the float noise. Objects created before the adapter cleaned the device's float32 values still
 * carry it, so the dialog does not rely on that.
 */
function formatNumber(value: number, step?: number): string {
    if (!Number.isFinite(value)) {
        return String(value);
    }
    if (step && step > 0 && step < 1) {
        const decimals = Math.min(6, Math.ceil(-Math.log10(step) - 1e-6));
        return String(Number(value.toFixed(decimals)));
    }
    return String(Number(value.toPrecision(7)));
}

/** Leaf of a compound control: `progress` of `controls.firmware.progress`, '' for a scalar control. */
function leafOf(prop: string): string {
    const rest = prop.replace(/^controls\./, '');
    const dot = rest.indexOf('.');
    return dot < 0 ? '' : rest.slice(dot + 1);
}

/** Order of a firmware update's rows: what is installed, what is available, the buttons, the progress. */
const UPDATE_ORDER = ['currentVersion', 'latestVersion', 'check', 'install', 'progress'];

/** Order of a light's rows: on/off first, then what else it can do. */
const LIGHT_ORDER = ['on', 'brightness', 'color', 'effect'];

/** The rows of a group in a sensible order: a light's as in {@link LIGHT_ORDER}, anything else by name. */
function sortLeaves(propsInGroup: string[]): string[] {
    const rank = (prop: string): number => {
        const i = LIGHT_ORDER.indexOf(leafOf(prop));
        return i < 0 ? LIGHT_ORDER.length : i;
    };
    return [...propsInGroup].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** A firmware update entity: the channel the adapter builds with the versions, the progress and the button. */
function isUpdateGroup(propsInGroup: string[]): boolean {
    const leaves = propsInGroup.map(leafOf);
    return leaves.includes('latestVersion') && leaves.includes('install') && leaves.includes('progress');
}

/** Controls whose value is the device telling us something, not something to set. */
function isReadOnly(obj: ioBroker.StateObject): boolean {
    return obj.common.write === false;
}

/**
 * Per-satellite settings, opened from the gear button in the satellites table.
 *
 * Everything here is rendered from the **object metadata** the adapter wrote when the device announced
 * its entities — `min`/`max`/`step` for a number, `states` for a select, the type for a switch. Nothing
 * is hard-coded per product, so a device with a different set of knobs gets the right controls without
 * a change here. Values are written straight to the states; the adapter forwards them to the device and
 * writes back what the device actually accepted, so a clamped value visibly snaps into place.
 */
export default function SatelliteSettingsDialog(props: SatelliteSettingsProps): React.JSX.Element {
    const { values, objects, loading, onWrite } = props;

    // ── wake words ──────────────────────────────────────────────────────────
    const available: WakeWordList | null = React.useMemo(() => {
        try {
            const raw = values.availableWakeWords;
            return raw ? (JSON.parse(String(raw)) as WakeWordList) : null;
        } catch {
            return null;
        }
    }, [values.availableWakeWords]);

    const active = String(values.wakeWords ?? '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

    const toggleWakeWord = (id: string): void => {
        const next = active.includes(id) ? active.filter(w => w !== id) : [...active, id];
        onWrite('wakeWords', next.join(','));
    };

    const max = available?.max || 0;
    const full = max > 0 && active.length >= max;

    // ── own wake words: upload / delete ─────────────────────────────────────
    const fileInput = React.useRef<HTMLInputElement>(null);
    const [upload, setUpload] = React.useState<PendingUpload | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [notice, setNotice] = React.useState<{ severity: 'success' | 'error' | 'info'; text: string } | null>(null);
    const [confirmDelete, setConfirmDelete] = React.useState<WakeWord | null>(null);
    const [bundled, setBundled] = React.useState<BundledWakeWord[]>([]);

    const { sendTo } = props;
    const loadBundled = React.useCallback(async (): Promise<void> => {
        try {
            const res = (await sendTo('listWakeWords', {})) as { bundled?: BundledWakeWord[] };
            setBundled(Array.isArray(res?.bundled) ? res.bundled : []);
        } catch {
            setBundled([]); // an adapter without shipped wake words, or not running
        }
    }, [sendTo]);
    // Once per opened dialog (`sendTo` is a new function on every render); installing or deleting reloads it.
    React.useEffect(() => {
        void loadBundled();
    }, []);

    /**
     * One click: the adapter stores the shipped wake word, offers it and switches it on at this satellite. It answers
     * once the device has answered (it downloads the model meanwhile), so a success here is the device's word.
     */
    const installBundled = async (word: BundledWakeWord): Promise<void> => {
        setNotice({ severity: 'info', text: I18n.t('custom_assistant_wake_word_waiting', word.phrase) });
        setBusy(true);
        try {
            const res = (await sendTo('installWakeWord', { id: word.id, satellite: props.satId })) as {
                error?: string;
                phrase?: string;
                activated?: boolean;
                replaced?: string[];
                full?: boolean;
                pending?: boolean;
                ownWords?: boolean;
            };
            const phrase = res?.phrase || word.phrase;
            if (res?.error) {
                setNotice({ severity: 'error', text: res.error });
            } else if (res?.full) {
                setNotice({
                    severity: 'error',
                    text: I18n.t('custom_assistant_wake_word_installed_full', phrase, phrase),
                });
            } else if (res?.pending) {
                setNotice({ severity: 'info', text: I18n.t('custom_assistant_wake_word_pending', phrase) });
            } else if (!res?.activated) {
                setNotice({
                    severity: 'error',
                    text:
                        res?.ownWords === false
                            ? I18n.t('custom_assistant_no_own_wake_words')
                            : I18n.t('custom_assistant_wake_word_not_taken', phrase),
                });
            } else if (res?.replaced?.length) {
                setNotice({
                    severity: 'success',
                    text: I18n.t('custom_assistant_wake_word_installed_replaced', phrase, res.replaced.join(', ')),
                });
            } else {
                setNotice({ severity: 'success', text: I18n.t('custom_assistant_wake_word_installed', phrase) });
            }
        } catch (e) {
            setNotice({ severity: 'error', text: String((e as Error).message || e) });
        } finally {
            setBusy(false);
            void loadBundled();
        }
    };

    /** False when the device ignores wake words from ioBroker: then neither shipped nor uploaded ones can work there. */
    const takesOwn = available?.ownWords !== false;
    /** Shipped wake words not yet in the device's list — once installed they are ordinary chips above. */
    const shipped = takesOwn ? bundled.filter(b => !b.installed && !available?.words?.some(w => w.id === b.id)) : [];

    /** Read the picked files: one `.tflite`, optionally its `.json` (whose phrase pre-fills the form). */
    const onFilesPicked = async (files: FileList | null): Promise<void> => {
        setNotice(null);
        const list = Array.from(files || []);
        const model = list.find(f => /\.tflite$/i.test(f.name));
        const json = list.find(f => /\.json$/i.test(f.name));
        if (!model) {
            setNotice({ severity: 'error', text: I18n.t('custom_assistant_Please select a .tflite model file') });
            return;
        }
        try {
            const config = json ? await json.text() : '';
            let phrase = '';
            try {
                const parsed = config ? (JSON.parse(config) as { wake_word?: unknown }) : {};
                phrase = typeof parsed.wake_word === 'string' ? parsed.wake_word : '';
            } catch {
                // the adapter reports a broken JSON properly
            }
            setUpload({
                fileName: model.name,
                model: await readAsBase64(model),
                config,
                configName: json?.name || '',
                // A training run's JSON says only "ioBroker" — every version would look the same in the list.
                phrase: trainingName(model.name) || phrase || phraseFromFileName(model.name),
            });
        } catch (e) {
            setNotice({ severity: 'error', text: String((e as Error).message || e) });
        }
    };

    const sendUpload = async (): Promise<void> => {
        if (!upload) {
            return;
        }
        setBusy(true);
        try {
            const res = (await sendTo('uploadWakeWord', {
                model: upload.model,
                fileName: upload.fileName,
                config: upload.config || undefined,
                phrase: upload.phrase.trim(),
            })) as { error?: string; phrase?: string };
            if (res?.error) {
                setNotice({ severity: 'error', text: res.error });
            } else {
                setUpload(null);
                setNotice({
                    severity: 'success',
                    text: I18n.t('custom_assistant_wake_word_uploaded', res?.phrase || upload.phrase),
                });
            }
        } catch (e) {
            setNotice({ severity: 'error', text: String((e as Error).message || e) });
        } finally {
            setBusy(false);
            void loadBundled(); // the same files as a shipped one: that one is installed now
        }
    };

    const deleteWakeWord = async (word: WakeWord): Promise<void> => {
        setConfirmDelete(null);
        setBusy(true);
        try {
            const res = (await sendTo('deleteWakeWord', { id: word.id })) as { error?: string };
            setNotice(
                res?.error
                    ? { severity: 'error', text: res.error }
                    : { severity: 'success', text: I18n.t('custom_assistant_wake_word_deleted', word.phrase) },
            );
        } catch (e) {
            setNotice({ severity: 'error', text: String((e as Error).message || e) });
        } finally {
            setBusy(false);
            // A deleted shipped wake word can be installed again.
            void loadBundled();
        }
    };

    /**
     * A firmware update: the install button only when another version is available and nothing is running, the
     * progress as a bar only while the update runs (indeterminate until the device reports a percentage). The
     * "update running" flag is what the bar shows, so it gets no row of its own.
     */
    function renderUpdateGroup(group: string, propsInGroup: string[]): (React.JSX.Element | null)[] {
        const value = (leaf: string): ioBroker.StateValue | undefined => values[`controls.${group}.${leaf}`];
        const current = String(value('currentVersion') ?? '');
        const latest = String(value('latestVersion') ?? '');
        const running = value('inProgress') === true;
        const progress = Math.min(100, Math.max(0, Number(value('progress')) || 0));
        const rank = (prop: string): number => {
            const i = UPDATE_ORDER.indexOf(leafOf(prop));
            return i < 0 ? UPDATE_ORDER.length : i;
        };
        return [...propsInGroup]
            .sort((a, b) => rank(a) - rank(b))
            .map(prop => {
                const leaf = leafOf(prop);
                if (leaf === 'inProgress') {
                    return null;
                }
                if (leaf === 'install') {
                    return latest && latest !== current && !running ? renderControl(prop) : null;
                }
                if (leaf === 'check') {
                    // The device looks for a new version only now and then; this asks it to look now.
                    return running ? null : renderControl(prop);
                }
                if (leaf === 'progress') {
                    if (!running) {
                        return null;
                    }
                    const name = objects[prop]?.common?.name;
                    return (
                        <Box key={prop}>
                            <Typography
                                variant="caption"
                                sx={{ opacity: 0.7 }}
                            >
                                {typeof name === 'string' ? name : leaf}
                                {progress > 0 ? ` ${Math.round(progress)} %` : ''}
                            </Typography>
                            <LinearProgress
                                variant={progress > 0 ? 'determinate' : 'indeterminate'}
                                value={progress}
                                sx={{ height: 8, borderRadius: 4 }}
                            />
                        </Box>
                    );
                }
                return renderControl(prop);
            });
    }

    // ── the colour of a light ───────────────────────────────────────────────
    // The picker reports every step of a drag; the device only gets the colour the drag rested on.
    const [colorDrafts, setColorDrafts] = React.useState<Record<string, string>>({});
    const colorTimers = React.useRef<Record<string, ReturnType<typeof setTimeout>>>({});
    const reportedColors = Object.keys(objects)
        .filter(prop => objects[prop]?.common?.role === 'level.color.rgb')
        .map(prop => String(values[prop] ?? ''))
        .join('|');
    // What the device reports replaces what the picker still shows.
    React.useEffect(() => setColorDrafts({}), [reportedColors]);
    React.useEffect(() => () => Object.values(colorTimers.current).forEach(timer => clearTimeout(timer)), []);
    const pickColor = (prop: string, color: string): void => {
        setColorDrafts(drafts => ({ ...drafts, [prop]: color }));
        clearTimeout(colorTimers.current[prop]);
        colorTimers.current[prop] = setTimeout(() => onWrite(prop, color), 300);
    };

    // ── controls, grouped so the compound ones stay together ────────────────
    const controlProps = Object.keys(objects).sort();
    /** `controls.<objectId>` (scalar) or `controls.<objectId>.<leaf>` (media player, firmware). */
    const groups = new Map<string, string[]>();
    for (const prop of controlProps) {
        const rest = prop.replace(/^controls\./, '');
        const dot = rest.indexOf('.');
        const group = dot < 0 ? rest : rest.slice(0, dot);
        groups.set(group, [...(groups.get(group) || []), prop]);
    }

    function renderControl(prop: string): React.JSX.Element | null {
        const obj = objects[prop];
        const common = obj.common;
        const label = common.name && typeof common.name === 'string' ? common.name : prop;
        const value = values[prop];

        // A button (firmware install): fire and forget.
        if (common.role === 'button') {
            return (
                <Button
                    key={prop}
                    size="small"
                    variant="outlined"
                    onClick={() => onWrite(prop, true)}
                >
                    {label}
                </Button>
            );
        }

        if (isReadOnly(obj)) {
            return (
                <Box key={prop}>
                    <Typography
                        variant="caption"
                        sx={{ opacity: 0.7 }}
                    >
                        {label}
                    </Typography>
                    <Typography variant="body2">
                        {value === undefined || value === null
                            ? '—'
                            : typeof value === 'number'
                              ? formatNumber(value, common.step)
                              : String(value)}
                    </Typography>
                </Box>
            );
        }

        if (common.type === 'boolean') {
            return (
                <Box
                    key={prop}
                    sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
                >
                    <Typography variant="body2">{label}</Typography>
                    <Switch
                        size="small"
                        checked={!!value}
                        onChange={e => onWrite(prop, e.target.checked)}
                    />
                </Box>
            );
        }

        if (common.states) {
            // `states` may be a value→label map or a plain list of values.
            const options: Record<string, string> = Array.isArray(common.states)
                ? Object.fromEntries((common.states as string[]).map((s: string) => [s, s]))
                : (common.states as Record<string, string>);
            return (
                <FormControl
                    key={prop}
                    size="small"
                    fullWidth
                >
                    <InputLabel>{label}</InputLabel>
                    <Select
                        label={label}
                        value={value === undefined || value === null ? '' : String(value)}
                        onChange={e => onWrite(prop, e.target.value)}
                    >
                        {Object.entries(options).map(([k, v]) => (
                            <MenuItem
                                key={k}
                                value={k}
                            >
                                {v}
                            </MenuItem>
                        ))}
                    </Select>
                </FormControl>
            );
        }

        if (common.type === 'number' && common.min !== undefined && common.max !== undefined) {
            const num = Number(value ?? common.min);
            const step = common.step ? Number(common.step.toPrecision(7)) : 1;
            return (
                <Box key={prop}>
                    <Typography variant="body2">
                        {label}
                        <Typography
                            component="span"
                            variant="caption"
                            sx={{ ml: 1, opacity: 0.7 }}
                        >
                            {formatNumber(num, step)}
                            {common.unit || ''} ({formatNumber(common.min, step)}…{formatNumber(common.max, step)})
                        </Typography>
                    </Typography>
                    <Slider
                        size="small"
                        value={Number.isFinite(num) ? num : common.min}
                        min={common.min}
                        max={common.max}
                        step={step}
                        // Only write when the drag ends — otherwise every pixel is a device round-trip.
                        onChangeCommitted={(_e, v) => {
                            const n = Array.isArray(v) ? v[0] : v;
                            onWrite(prop, Number(formatNumber(n, step)));
                        }}
                        valueLabelDisplay="auto"
                        valueLabelFormat={v => formatNumber(v, step)}
                    />
                </Box>
            );
        }

        // The colour of a light (an LED ring): the browser's own colour picker.
        if (common.role === 'level.color.rgb') {
            const reported = typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : '#ffffff';
            return (
                <Box
                    key={prop}
                    sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
                >
                    <Typography variant="body2">{label}</Typography>
                    <input
                        type="color"
                        value={colorDrafts[prop] ?? reported}
                        onChange={e => pickColor(prop, e.target.value)}
                        style={{
                            width: 48,
                            height: 28,
                            padding: 0,
                            border: 'none',
                            background: 'none',
                            cursor: 'pointer',
                        }}
                    />
                </Box>
            );
        }

        // Free text (a label on the device's screen). Keyed by the value, so the field shows what the device took
        // once it reports back; written only when it changed, so leaving the field sends nothing.
        const shown = value === undefined || value === null ? '' : String(value);
        const write = (text: string): void => {
            if (text !== shown) {
                onWrite(prop, text);
            }
        };
        return (
            <TextField
                key={`${prop}\n${shown}`}
                size="small"
                fullWidth
                label={label}
                defaultValue={shown}
                onBlur={e => write(e.target.value)}
                onKeyDown={e => {
                    if (e.key === 'Enter') {
                        write((e.target as HTMLInputElement).value);
                    }
                }}
            />
        );
    }

    return (
        <Dialog
            open
            onClose={props.onClose}
            maxWidth="sm"
            fullWidth
        >
            <DialogTitle>
                {I18n.t('custom_assistant_Settings for %s', props.satId)}
                {props.room ? (
                    <Typography
                        variant="caption"
                        sx={{ ml: 1, opacity: 0.7 }}
                    >
                        {props.room}
                    </Typography>
                ) : null}
            </DialogTitle>
            <DialogContent dividers>
                {loading ? (
                    <Box sx={{ display: 'flex', justifyContent: 'center', p: 3 }}>
                        <CircularProgress size={28} />
                    </Box>
                ) : (
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        {available?.words?.length ? (
                            <Box>
                                <Typography variant="subtitle2">
                                    {I18n.t('custom_assistant_Wake words')}
                                    <Typography
                                        component="span"
                                        variant="caption"
                                        sx={{ ml: 1, opacity: 0.7 }}
                                    >
                                        {I18n.t('custom_assistant_%s of %s active', active.length, max)}
                                    </Typography>
                                </Typography>
                                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 1 }}>
                                    {available.words.map(w => {
                                        const on = active.includes(w.id);
                                        return (
                                            <Tooltip
                                                key={w.id}
                                                title={
                                                    w.custom
                                                        ? `${I18n.t('custom_assistant_Uploaded wake word')} · ${w.id}${w.languages.length ? ` · ${w.languages.join(', ')}` : ''}`
                                                        : w.languages.join(', ')
                                                }
                                            >
                                                <Chip
                                                    size="small"
                                                    label={w.phrase || w.id}
                                                    color={on ? 'primary' : 'default'}
                                                    variant={on ? 'filled' : 'outlined'}
                                                    icon={w.custom ? <CustomIcon /> : undefined}
                                                    // A full device would silently drop the extra one.
                                                    disabled={(!on && full) || busy}
                                                    onClick={() => toggleWakeWord(w.id)}
                                                    onDelete={w.custom ? () => setConfirmDelete(w) : undefined}
                                                    // The admin theme flattens an outlined chip almost
                                                    // into the background, which turns nine of them into
                                                    // one wall of text. Force a visible frame.
                                                    sx={{
                                                        border: '1px solid',
                                                        borderColor: on ? 'primary.main' : 'text.secondary',
                                                        bgcolor: on ? undefined : 'action.hover',
                                                        fontWeight: on ? 600 : 400,
                                                    }}
                                                />
                                            </Tooltip>
                                        );
                                    })}
                                </Box>
                                <Typography
                                    variant="caption"
                                    sx={{ display: 'block', mt: 0.5, opacity: 0.7 }}
                                >
                                    {I18n.t('custom_assistant_wake_word_hint')}
                                </Typography>

                                {shipped.length ? (
                                    <Box
                                        sx={{
                                            display: 'flex',
                                            flexWrap: 'wrap',
                                            alignItems: 'center',
                                            gap: 0.5,
                                            mt: 1,
                                        }}
                                    >
                                        <Typography
                                            variant="caption"
                                            sx={{ mr: 0.5, opacity: 0.7 }}
                                        >
                                            {I18n.t('custom_assistant_Shipped with the adapter')}:
                                        </Typography>
                                        {shipped.map(b => (
                                            <Tooltip
                                                key={b.id}
                                                title={`${b.languages.length ? `${b.languages.join(', ')} · ` : ''}${I18n.t('custom_assistant_bundled_wake_word_hint')}`}
                                            >
                                                <Chip
                                                    size="small"
                                                    variant="outlined"
                                                    color="primary"
                                                    label={b.phrase}
                                                    icon={<UploadIcon />}
                                                    disabled={busy}
                                                    onClick={() => void installBundled(b)}
                                                    sx={{ borderStyle: 'dashed' }}
                                                />
                                            </Tooltip>
                                        ))}
                                    </Box>
                                ) : null}

                                {confirmDelete ? (
                                    <Alert
                                        severity="warning"
                                        sx={{ mt: 1 }}
                                        action={
                                            <>
                                                <Button
                                                    color="inherit"
                                                    size="small"
                                                    onClick={() => void deleteWakeWord(confirmDelete)}
                                                >
                                                    {I18n.t('custom_assistant_Delete')}
                                                </Button>
                                                <Button
                                                    color="inherit"
                                                    size="small"
                                                    onClick={() => setConfirmDelete(null)}
                                                >
                                                    {I18n.t('custom_assistant_Cancel')}
                                                </Button>
                                            </>
                                        }
                                    >
                                        {I18n.t('custom_assistant_delete_wake_word_confirm', confirmDelete.phrase)}
                                    </Alert>
                                ) : null}

                                <input
                                    ref={fileInput}
                                    type="file"
                                    accept=".tflite,.json"
                                    multiple
                                    style={{ display: 'none' }}
                                    onChange={e => {
                                        void onFilesPicked(e.target.files);
                                        // Picking the same files again must fire onChange again.
                                        e.target.value = '';
                                    }}
                                />
                                {upload ? (
                                    <Box
                                        sx={{
                                            mt: 1,
                                            p: 1.5,
                                            border: '1px solid',
                                            borderColor: 'divider',
                                            borderRadius: 1,
                                            display: 'flex',
                                            flexDirection: 'column',
                                            gap: 1,
                                        }}
                                    >
                                        <Typography
                                            variant="caption"
                                            sx={{ opacity: 0.7 }}
                                        >
                                            {upload.fileName}
                                            {upload.configName ? ` + ${upload.configName}` : ''}
                                        </Typography>
                                        <TextField
                                            size="small"
                                            fullWidth
                                            autoFocus
                                            label={I18n.t('custom_assistant_Wake word phrase')}
                                            helperText={I18n.t('custom_assistant_wake_word_phrase_hint')}
                                            value={upload.phrase}
                                            onChange={e => setUpload({ ...upload, phrase: e.target.value })}
                                            onKeyDown={e => {
                                                if (e.key === 'Enter' && upload.phrase.trim()) {
                                                    void sendUpload();
                                                }
                                            }}
                                        />
                                        <Box sx={{ display: 'flex', gap: 1, justifyContent: 'flex-end' }}>
                                            <Button
                                                size="small"
                                                disabled={busy}
                                                onClick={() => setUpload(null)}
                                            >
                                                {I18n.t('custom_assistant_Cancel')}
                                            </Button>
                                            <Button
                                                size="small"
                                                variant="contained"
                                                disabled={busy || !upload.phrase.trim()}
                                                startIcon={busy ? <CircularProgress size={14} /> : <UploadIcon />}
                                                onClick={() => void sendUpload()}
                                            >
                                                {I18n.t('custom_assistant_Upload')}
                                            </Button>
                                        </Box>
                                    </Box>
                                ) : takesOwn ? (
                                    <Tooltip title={I18n.t('custom_assistant_wake_word_upload_hint')}>
                                        <Button
                                            size="small"
                                            variant="outlined"
                                            sx={{ mt: 1 }}
                                            startIcon={<UploadIcon />}
                                            disabled={busy}
                                            onClick={() => fileInput.current?.click()}
                                        >
                                            {I18n.t('custom_assistant_Upload own wake word')}
                                        </Button>
                                    </Tooltip>
                                ) : (
                                    // An upload would be offered to this device too, and silently ignored.
                                    <Alert
                                        severity="info"
                                        sx={{ mt: 1 }}
                                    >
                                        {I18n.t('custom_assistant_no_own_wake_words')}
                                    </Alert>
                                )}
                                {notice ? (
                                    <Alert
                                        severity={notice.severity}
                                        sx={{ mt: 1 }}
                                        onClose={() => setNotice(null)}
                                    >
                                        {notice.text}
                                    </Alert>
                                ) : null}
                            </Box>
                        ) : null}

                        {available?.words?.length && groups.size ? <Divider /> : null}

                        {[...groups.entries()].map(([group, propsInGroup]) => (
                            <Box
                                key={group}
                                sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}
                            >
                                {propsInGroup.length > 1 ? (
                                    <Typography
                                        variant="subtitle2"
                                        sx={{ opacity: 0.8 }}
                                    >
                                        {props.groupNames?.[group] || group}
                                    </Typography>
                                ) : null}
                                {isUpdateGroup(propsInGroup)
                                    ? renderUpdateGroup(group, propsInGroup)
                                    : sortLeaves(propsInGroup).map(renderControl)}
                            </Box>
                        ))}

                        {!groups.size && !available ? (
                            <Typography
                                variant="body2"
                                sx={{ opacity: 0.7 }}
                            >
                                {I18n.t('custom_assistant_This satellite exposes no settings.')}
                            </Typography>
                        ) : null}
                    </Box>
                )}
            </DialogContent>
            <DialogActions>
                <Button onClick={props.onClose}>{I18n.t('custom_assistant_Close')}</Button>
            </DialogActions>
        </Dialog>
    );
}
