import React from 'react';

import {
    Alert,
    Box,
    Button,
    Chip,
    FormControl,
    FormHelperText,
    IconButton,
    InputLabel,
    MenuItem,
    Paper,
    Select,
    TextField,
    Tooltip,
    Typography,
} from '@mui/material';
import {
    Add as AddIcon,
    ArrowDownward as DownIcon,
    ArrowUpward as UpIcon,
    Delete as DeleteIcon,
    UnfoldLess as CollapseIcon,
    UnfoldMore as ExpandIcon,
} from '@mui/icons-material';
import { ConfigGeneric, type ConfigGenericProps, type ConfigGenericState } from '@iobroker/json-config';
import { DialogSelectID, I18n } from '@iobroker/gui-components';

import {
    fitValue,
    parseLoose,
    readActions,
    valueKind,
    valueOptions,
    writeActions,
    type EditorAction,
    type RoutineRow,
    type StateValue,
    type ValueOption,
} from './routineActions';

// Register this component's translations into the shared admin I18n (custom components don't auto-load them).
const translations: Record<string, Record<string, string>> = {};
const i18nModules = import.meta.glob('./i18n/*.json', { eager: true }) as Record<
    string,
    { default: Record<string, string> }
>;
for (const [p, mod] of Object.entries(i18nModules)) {
    const lang = p.split('/').pop()?.replace('.json', '') || 'en';
    translations[lang] = mod.default;
}
I18n.extendTranslations(translations);

const t = (key: string, ...args: (string | number)[]): string => I18n.t(`custom_assistant_${key}`, ...args);

/** Wait this long after the last key before an id typed by hand is looked up. */
const LOOKUP_MS = 500;

const KIND_LABELS: Record<EditorAction['kind'], string> = {
    state: 'Set a state',
    command: 'Run a command',
    say: 'Say something',
};

interface RoutinesState extends ConfigGenericState {
    rows: RoutineRow[];
    /** The routine being edited, -1 = none. */
    open: number;
    /** The open routine shows its actions as JSON. */
    json: boolean;
    /** The action whose state is being chosen, -1 = none. */
    selecting: number;
    /** Objects of the states used: null = there is no such object, undefined = not asked yet. */
    objects: Record<string, ioBroker.StateObject | null | undefined>;
}

/**
 * Commands tab: the routines. A phrase, what it does (set a state to a value, run a command in words, say something)
 * and the reply; the actions are stored as JSON text, which can still be edited directly.
 */
export default class RoutinesComponent extends ConfigGeneric<ConfigGenericProps, RoutinesState> {
    /** The routines as edited here: ahead of the state and of the form, which follow. */
    private rows: RoutineRow[];
    /** The routines of the form as seen last, and those put there from here that it does not show yet. */
    private seen: string;
    private sent: string[] = [];
    private lookupTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(props: ConfigGenericProps) {
        super(props);
        const rows = this.formRows;
        this.rows = rows;
        this.seen = JSON.stringify(rows);
        this.state = {
            ...this.state,
            rows,
            open: rows.length === 1 ? 0 : -1,
            json: false,
            selecting: -1,
            objects: {},
        };
    }

    private get formRows(): RoutineRow[] {
        const rows = ((this.props.data || {}) as { routines?: unknown }).routines;
        return Array.isArray(rows) ? (rows as RoutineRow[]).filter(row => row && typeof row === 'object') : [];
    }

    async componentDidMount(): Promise<void> {
        super.componentDidMount();
        await this.loadObjects();
    }

    /** Routines that came into the form from outside (import, reset) replace the edited ones. */
    componentDidUpdate(): void {
        const rows = this.formRows;
        const text = JSON.stringify(rows);
        if (text === this.seen) {
            return;
        }
        this.seen = text;
        const own = this.sent.indexOf(text);
        if (own >= 0) {
            this.sent.splice(0, own + 1);
            return;
        }
        this.sent = [];
        this.rows = rows;
        this.setState({ rows, open: -1, json: false, selecting: -1 });
        void this.loadObjects();
    }

    componentWillUnmount(): void {
        if (this.lookupTimer) {
            clearTimeout(this.lookupTimer);
        }
        super.componentWillUnmount?.();
    }

    private async loadObjects(): Promise<void> {
        const ids = new Set<string>();
        for (const row of this.rows) {
            for (const action of readActions(row.actions) || []) {
                if (action.kind === 'state' && action.id) {
                    ids.add(action.id);
                }
            }
        }
        await Promise.all([...ids].map(id => this.loadObject(id)));
    }

    private async loadObject(id: string): Promise<ioBroker.StateObject | null> {
        const known = this.state.objects[id];
        if (known) {
            return known;
        }
        let obj: ioBroker.StateObject | null = null;
        try {
            const found = (await this.props.oContext.socket.getObject(id)) as ioBroker.Object | null | undefined;
            obj = found?.type === 'state' ? found : null;
        } catch {
            /* no such object, or no right to read it */
        }
        this.setState(state => ({ objects: { ...state.objects, [id]: obj } }));
        return obj;
    }

    private nameOf(obj: ioBroker.StateObject | null | undefined): string {
        const name = obj?.common?.name;
        if (name && typeof name === 'object') {
            return name[I18n.getLanguage()] || name.en || Object.values(name)[0] || '';
        }
        return name || '';
    }

    private setRows(rows: RoutineRow[]): void {
        const text = JSON.stringify(rows);
        if (text !== (this.sent.at(-1) ?? this.seen)) {
            this.sent.push(text);
        }
        this.rows = rows;
        this.setState({ rows });
        this.props.onChange({ ...((this.props.data || {}) as Record<string, unknown>), routines: rows });
    }

    private patchRow(index: number, patch: Partial<RoutineRow>): void {
        this.setRows(this.rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
    }

    private setActions(index: number, actions: EditorAction[]): void {
        this.patchRow(index, { actions: writeActions(actions) });
    }

    private setAction(index: number, line: number, action: EditorAction): void {
        const actions = readActions(this.rows[index]?.actions) || [];
        this.setActions(
            index,
            actions.map((a, i) => (i === line ? action : a)),
        );
    }

    private addRoutine = (): void => {
        const rows = [...this.rows, { name: '', phrases: '', actions: '', reply: '' }];
        this.setRows(rows);
        this.setState({ open: rows.length - 1, json: false });
    };

    /** Once the object of a state just chosen is known, the value has to fit its type. */
    private async adoptState(index: number, line: number, id: string): Promise<void> {
        const obj = id ? await this.loadObject(id) : null;
        const action = (readActions(this.rows[index]?.actions) || [])[line];
        if (obj && action?.kind === 'state' && action.id === id) {
            const value = fitValue(action.value, obj.common);
            if (value !== action.value) {
                this.setAction(index, line, { ...action, value });
            }
        }
    }

    private setStateId(index: number, line: number, action: EditorAction & { kind: 'state' }, id: string): void {
        this.setAction(index, line, { ...action, id });
        if (this.lookupTimer) {
            clearTimeout(this.lookupTimer);
        }
        this.lookupTimer = setTimeout(() => void this.adoptState(index, line, id), LOOKUP_MS);
    }

    private valueText(value: StateValue | undefined, options: ValueOption[]): string {
        if (value === undefined) {
            return '?';
        }
        const option = options.find(o => o.value === value);
        if (option) {
            return option.label;
        }
        return typeof value === 'boolean' ? t(value ? 'On (true)' : 'Off (false)') : String(value);
    }

    /** What an action does, for the closed routine. */
    private summary(action: EditorAction): string {
        if (action.kind === 'command') {
            return `"${action.command}"`;
        }
        if (action.kind === 'say') {
            return `${t('Say something')}: "${action.say}"`;
        }
        const obj = this.state.objects[action.id];
        return `${this.nameOf(obj) || action.id || '?'} = ${this.valueText(action.value, valueOptions(obj?.common))}`;
    }

    private renderValue(index: number, line: number, action: EditorAction & { kind: 'state' }): React.JSX.Element {
        const common = this.state.objects[action.id]?.common;
        const kind = valueKind(common);
        const set = (value: StateValue | undefined): void => this.setAction(index, line, { ...action, value });
        const missing = !!action.id && action.value === undefined;
        const label = common?.unit ? `${t('Value')} (${common.unit})` : t('Value');
        const sx = { width: 200 };

        if (kind === 'boolean' || kind === 'list') {
            const options: ValueOption[] =
                kind === 'list'
                    ? valueOptions(common)
                    : [
                          { value: true, label: t('On (true)') },
                          { value: false, label: t('Off (false)') },
                      ];
            // a value written by hand that the state does not know stays visible
            if (action.value !== undefined && !options.some(o => o.value === action.value)) {
                options.push({ value: action.value, label: JSON.stringify(action.value) });
            }
            const selected = options.findIndex(o => o.value === action.value);
            return (
                <FormControl
                    variant="standard"
                    error={missing}
                    sx={sx}
                >
                    <InputLabel>{label}</InputLabel>
                    <Select
                        value={selected < 0 ? '' : String(selected)}
                        onChange={e => set(options[Number(e.target.value)]?.value)}
                    >
                        {options.map((option, i) => (
                            <MenuItem
                                key={i}
                                value={String(i)}
                            >
                                {option.label}
                            </MenuItem>
                        ))}
                    </Select>
                    {missing ? <FormHelperText>{t('Enter a value')}</FormHelperText> : null}
                </FormControl>
            );
        }
        const range =
            kind === 'number' && common?.min !== undefined && common?.max !== undefined
                ? `${common.min} … ${common.max}`
                : '';
        return (
            <TextField
                variant="standard"
                label={label}
                type={kind === 'number' ? 'number' : 'text'}
                value={action.value ?? ''}
                error={missing}
                helperText={missing ? t('Enter a value') : range}
                slotProps={{
                    htmlInput:
                        kind === 'number' ? { min: common?.min, max: common?.max, step: common?.step ?? 'any' } : {},
                }}
                onChange={e => {
                    const text = e.target.value;
                    if (kind === 'number') {
                        set(text === '' ? undefined : Number(text));
                    } else {
                        set(kind === 'string' ? text : parseLoose(text));
                    }
                }}
                sx={sx}
            />
        );
    }

    private renderStateAction(
        index: number,
        line: number,
        action: EditorAction & { kind: 'state' },
    ): React.JSX.Element {
        const obj = this.state.objects[action.id];
        let hint = this.nameOf(obj);
        let error = false;
        if (action.id && obj === null) {
            hint = t('There is no such state');
            error = true;
        } else if (obj?.common?.write === false) {
            hint = `${hint} (${t('read only')})`;
            error = true;
        }
        return (
            <>
                <TextField
                    variant="standard"
                    label={t('State')}
                    value={action.id}
                    error={error}
                    helperText={hint}
                    onChange={e => this.setStateId(index, line, action, e.target.value.trim())}
                    sx={{ flex: '1 1 280px' }}
                />
                <Button
                    variant="outlined"
                    size="small"
                    sx={{ mt: 1.5 }}
                    onClick={() => this.setState({ selecting: line })}
                >
                    {t('Choose')}
                </Button>
                {this.renderValue(index, line, action)}
            </>
        );
    }

    private renderAction(index: number, actions: EditorAction[], line: number): React.JSX.Element {
        const action = actions[line];
        const move = (to: number): void => {
            const next = [...actions];
            next.splice(to, 0, ...next.splice(line, 1));
            this.setActions(index, next);
        };
        return (
            <Box
                key={line}
                sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 2, py: 1 }}
            >
                <Chip
                    size="small"
                    variant="outlined"
                    label={t(KIND_LABELS[action.kind])}
                    sx={{ mt: 2, width: 150 }}
                />
                {action.kind === 'state' ? this.renderStateAction(index, line, action) : null}
                {action.kind === 'command' ? (
                    <TextField
                        variant="standard"
                        label={t('Command')}
                        placeholder={t('Turn off the light in the kitchen')}
                        helperText={t('Runs as if you had said it')}
                        value={action.command}
                        onChange={e => this.setAction(index, line, { ...action, command: e.target.value })}
                        sx={{ flex: '1 1 280px' }}
                    />
                ) : null}
                {action.kind === 'say' ? (
                    <>
                        <TextField
                            variant="standard"
                            label={t('Text')}
                            value={action.say}
                            onChange={e => this.setAction(index, line, { ...action, say: e.target.value })}
                            sx={{ flex: '1 1 280px' }}
                        />
                        <TextField
                            variant="standard"
                            label={t('Room or satellite')}
                            helperText={t('Empty: where the phrase was said')}
                            value={action.room}
                            onChange={e => this.setAction(index, line, { ...action, room: e.target.value })}
                            sx={{ width: 200 }}
                        />
                    </>
                ) : null}
                <Box sx={{ whiteSpace: 'nowrap', mt: 1 }}>
                    <IconButton
                        size="small"
                        disabled={!line}
                        onClick={() => move(line - 1)}
                    >
                        <UpIcon fontSize="small" />
                    </IconButton>
                    <IconButton
                        size="small"
                        disabled={line === actions.length - 1}
                        onClick={() => move(line + 1)}
                    >
                        <DownIcon fontSize="small" />
                    </IconButton>
                    <IconButton
                        size="small"
                        onClick={() =>
                            this.setActions(
                                index,
                                actions.filter((_, i) => i !== line),
                            )
                        }
                    >
                        <DeleteIcon fontSize="small" />
                    </IconButton>
                </Box>
            </Box>
        );
    }

    private renderActions(index: number, row: RoutineRow): React.JSX.Element {
        const actions = readActions(row.actions);
        const json = this.state.json || !actions;
        const add = (action: EditorAction): void => this.setActions(index, [...(actions || []), action]);
        const text = typeof row.actions === 'string' ? row.actions : row.actions ? JSON.stringify(row.actions) : '';
        return (
            <Box sx={{ mt: 2 }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <Typography variant="subtitle2">{t('Then')}</Typography>
                    <Button
                        size="small"
                        disabled={!actions}
                        onClick={() => {
                            this.setState({ json: !json });
                            void this.loadObjects(); // of the states written by hand
                        }}
                    >
                        {json ? t('Show as list') : 'JSON'}
                    </Button>
                </Box>
                {json ? (
                    <TextField
                        variant="outlined"
                        fullWidth
                        multiline
                        minRows={3}
                        value={text}
                        error={!actions}
                        helperText={
                            actions
                                ? '[{"setState":{"id":"0_userdata.0.scene","value":true}},{"command":"..."},{"say":"...","room":"..."}]'
                                : t('This is no valid list of actions')
                        }
                        onChange={e => this.patchRow(index, { actions: e.target.value })}
                        sx={{ mt: 1 }}
                    />
                ) : (
                    <>
                        {actions.map((_, line) => this.renderAction(index, actions, line))}
                        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mt: 1 }}>
                            <Button
                                size="small"
                                variant="outlined"
                                startIcon={<AddIcon />}
                                onClick={() => add({ kind: 'state', id: '' })}
                            >
                                {t(KIND_LABELS.state)}
                            </Button>
                            <Button
                                size="small"
                                variant="outlined"
                                startIcon={<AddIcon />}
                                onClick={() => add({ kind: 'command', command: '' })}
                            >
                                {t(KIND_LABELS.command)}
                            </Button>
                            <Button
                                size="small"
                                variant="outlined"
                                startIcon={<AddIcon />}
                                onClick={() => add({ kind: 'say', say: '', room: '' })}
                            >
                                {t(KIND_LABELS.say)}
                            </Button>
                        </Box>
                    </>
                )}
            </Box>
        );
    }

    private renderRoutine(row: RoutineRow, index: number): React.JSX.Element {
        const open = this.state.open === index;
        const actions = readActions(row.actions);
        const phrases = String(row.phrases || '')
            .split(/[\r\n,;]+/)
            .map(phrase => phrase.trim())
            .filter(Boolean);
        const summary = actions ? actions.map(action => this.summary(action)).join(' · ') : 'JSON';
        return (
            <Paper
                key={index}
                variant="outlined"
                sx={{ p: 1.5, mb: 1 }}
            >
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <Box
                        sx={{ flex: 1, minWidth: 0, cursor: 'pointer' }}
                        onClick={() => this.setState({ open: open ? -1 : index, json: false })}
                    >
                        <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
                            <Typography variant="subtitle1">{row.name || phrases[0] || t('New routine')}</Typography>
                            {open
                                ? null
                                : phrases.map((phrase, i) => (
                                      <Chip
                                          key={i}
                                          size="small"
                                          label={phrase}
                                      />
                                  ))}
                        </Box>
                        {open ? null : (
                            <Typography
                                variant="body2"
                                noWrap
                                sx={{ opacity: 0.7 }}
                            >
                                {[summary, row.reply ? `${t('Reply')}: "${row.reply}"` : '']
                                    .filter(Boolean)
                                    .join(' · ')}
                            </Typography>
                        )}
                    </Box>
                    <IconButton
                        size="small"
                        onClick={() => this.setState({ open: open ? -1 : index, json: false })}
                    >
                        {open ? <CollapseIcon /> : <ExpandIcon />}
                    </IconButton>
                    <Tooltip title={t('Delete')}>
                        <IconButton
                            size="small"
                            onClick={() => {
                                this.setRows(this.rows.filter((_, i) => i !== index));
                                this.setState({ open: -1, json: false });
                            }}
                        >
                            <DeleteIcon />
                        </IconButton>
                    </Tooltip>
                </Box>
                {open ? (
                    <>
                        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 2, mt: 1 }}>
                            <TextField
                                variant="standard"
                                label={t('When I say')}
                                placeholder={t('good night, I am going to bed')}
                                helperText={t('Several phrases separated by commas; found anywhere in the sentence')}
                                value={row.phrases || ''}
                                error={!phrases.length}
                                onChange={e => this.patchRow(index, { phrases: e.target.value })}
                                sx={{ flex: '2 1 320px' }}
                            />
                            <TextField
                                variant="standard"
                                label={t('Name')}
                                helperText={t('Empty: the first phrase')}
                                value={row.name || ''}
                                onChange={e => this.patchRow(index, { name: e.target.value })}
                                sx={{ flex: '1 1 200px' }}
                            />
                        </Box>
                        {this.renderActions(index, row)}
                        <TextField
                            variant="standard"
                            fullWidth
                            label={t('Reply')}
                            helperText={t('Empty: the answers of the commands, otherwise nothing')}
                            value={row.reply || ''}
                            onChange={e => this.patchRow(index, { reply: e.target.value })}
                            sx={{ mt: 2 }}
                        />
                    </>
                ) : null}
            </Paper>
        );
    }

    private renderSelectDialog(): React.JSX.Element | null {
        const { selecting, open, rows } = this.state;
        const action = selecting < 0 ? undefined : (readActions(rows[open]?.actions) || [])[selecting];
        if (action?.kind !== 'state') {
            return null;
        }
        const ctx = this.props.oContext;
        return (
            <DialogSelectID
                imagePrefix={ctx.imagePrefix ?? '../..'}
                dialogName={`admin.${ctx.adapterName}`}
                themeType={ctx.themeType}
                theme={ctx.theme}
                types={['state']}
                socket={ctx.socket}
                selected={action.id}
                onClose={() => this.setState({ selecting: -1 })}
                onOk={selected => {
                    const id = Array.isArray(selected) ? selected[0] : selected;
                    this.setState({ selecting: -1 });
                    if (id) {
                        this.setAction(open, selecting, { ...action, id });
                        void this.adoptState(open, selecting, id);
                    }
                }}
            />
        );
    }

    renderItem(): React.JSX.Element {
        const { rows } = this.state;
        const writes = rows.some(row => (readActions(row.actions) || []).some(action => action.kind !== 'say'));
        const blocked = writes && !(this.props.data as { allowWriteStates?: boolean } | undefined)?.allowWriteStates;
        return (
            <Box sx={{ mt: 2, mb: 2 }}>
                <Typography variant="h6">{t('Routines')}</Typography>
                <Typography
                    variant="body2"
                    sx={{ opacity: 0.8, mb: 1 }}
                >
                    {t('routines_hint')}
                </Typography>
                {blocked ? (
                    <Alert
                        severity="warning"
                        sx={{ mb: 1 }}
                    >
                        {t('routines_no_write')}
                    </Alert>
                ) : null}
                {rows.map((row, index) => this.renderRoutine(row, index))}
                <Button
                    variant="contained"
                    size="small"
                    startIcon={<AddIcon />}
                    onClick={this.addRoutine}
                >
                    {t('Add routine')}
                </Button>
                {this.renderSelectDialog()}
            </Box>
        );
    }
}
