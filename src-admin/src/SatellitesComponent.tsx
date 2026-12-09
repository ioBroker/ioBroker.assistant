import React from 'react';

import {
    Box,
    Button,
    Chip,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    IconButton,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableRow,
    TextField,
    Tooltip,
    Typography,
} from '@mui/material';
import {
    Campaign as AnnounceIcon,
    Circle as DotIcon,
    Delete as DeleteIcon,
    Settings as SettingsIcon,
} from '@mui/icons-material';
import { ConfigGeneric, type ConfigGenericProps, type ConfigGenericState } from '@iobroker/json-config';
import { I18n } from '@iobroker/gui-components';

import SatelliteSettingsDialog from './SatelliteSettingsDialog';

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

interface SatRow {
    status: string;
    room: string;
    host: string;
    alive: boolean;
    lastSeen: number;
}

interface SatellitesState extends ConfigGenericState {
    /** satellite state-id → its live values. */
    sats: Record<string, SatRow>;
    /** per-satellite (and '__all__') announcement composer text. */
    speak: Record<string, string>;
    /** Every state under `satellites.`, as `<satId>` → `<prop>` → value; feeds the settings dialog. */
    vals: Record<string, Record<string, ioBroker.StateValue>>;
    /** Satellite whose settings dialog is open, or null. */
    settingsFor: string | null;
    /** Control objects of that satellite, loaded when the dialog opens. */
    settingsObjects: Record<string, ioBroker.StateObject>;
    /** Names of its compound controls (media player, firmware update), keyed by object id under `controls.`. */
    settingsGroupNames: Record<string, string>;
    settingsLoading: boolean;
    /** Satellite the delete confirmation is open for, or null. */
    confirmDelete: string | null;
    /** Why the last delete failed, shown in the dialog. */
    deleteError: string;
}

/** Status chip colour per satellite state. */
const STATUS_COLOR: Record<string, 'default' | 'info' | 'warning' | 'success' | 'error'> = {
    idle: 'default',
    listening: 'info',
    processing: 'warning',
    speaking: 'success',
    offline: 'error',
    disabled: 'default',
};

const BROADCAST = '__all__';

/**
 * Live view of the voice satellites: reads `assistant.<n>.satellites.*` and shows each satellite's
 * status, room, reachability and last-seen time — plus a composer to push a test announcement to one
 * satellite (`satellites.<id>.tts`) or to all of them (`tts.text`).
 */
export default class SatellitesComponent extends ConfigGeneric<ConfigGenericProps, SatellitesState> {
    private pattern = '';

    constructor(props: ConfigGenericProps) {
        super(props);
        this.state = {
            ...this.state,
            sats: {},
            speak: {},
            vals: {},
            settingsFor: null,
            settingsObjects: {},
            settingsGroupNames: {},
            settingsLoading: false,
            confirmDelete: null,
            deleteError: '',
        };
    }

    private get instanceId(): string {
        const ctx = this.props.oContext;
        return `${ctx.adapterName}.${ctx.instance}`;
    }

    async componentDidMount(): Promise<void> {
        super.componentDidMount();
        this.pattern = `${this.instanceId}.satellites.*`;
        try {
            const states = (await this.props.oContext.socket.getForeignStates(this.pattern)) as Record<
                string,
                ioBroker.State | null | undefined
            >;
            const sats: Record<string, SatRow> = {};
            const vals: Record<string, Record<string, ioBroker.StateValue>> = {};
            for (const [id, st] of Object.entries(states || {})) {
                this.applyToMap(sats, id, st);
                this.applyToVals(vals, id, st);
            }
            this.setState({ sats, vals });
        } catch {
            /* states may not exist yet */
        }
        this.props.oContext.socket.subscribeState(this.pattern, this.onState);
    }

    componentWillUnmount(): void {
        if (this.pattern) {
            this.props.oContext.socket.unsubscribeState(this.pattern, this.onState);
        }
        super.componentWillUnmount?.();
    }

    /** Split a full state id into `{ satId, prop }` (satIds are sanitised → contain no dots). */
    private parse(fullId: string): { satId: string; prop: string } | null {
        const prefix = `${this.instanceId}.satellites.`;
        if (!fullId.startsWith(prefix)) {
            return null;
        }
        const rest = fullId.slice(prefix.length);
        const dot = rest.indexOf('.');
        return dot < 0 ? null : { satId: rest.slice(0, dot), prop: rest.slice(dot + 1) };
    }

    private applyToMap(map: Record<string, SatRow>, fullId: string, st: ioBroker.State | null | undefined): void {
        const p = this.parse(fullId);
        if (!p) {
            return;
        }
        const row = map[p.satId] || { status: 'idle', room: '', host: '', alive: false, lastSeen: 0 };
        if (p.prop === 'status') {
            row.status = String(st?.val ?? 'idle');
        } else if (p.prop === 'room') {
            row.room = String(st?.val ?? '');
        } else if (p.prop === 'host') {
            row.host = String(st?.val ?? '');
        } else if (p.prop === 'alive') {
            row.alive = !!st?.val;
        } else if (p.prop === 'lastSeen') {
            row.lastSeen = Number(st?.val) || 0;
        }
        map[p.satId] = row;
    }

    /** Keep the raw value of every satellite state — the settings dialog renders from these. */
    private applyToVals(
        map: Record<string, Record<string, ioBroker.StateValue>>,
        fullId: string,
        st: ioBroker.State | null | undefined,
    ): void {
        const p = this.parse(fullId);
        if (!p) {
            return;
        }
        map[p.satId] = { ...(map[p.satId] || {}), [p.prop]: st?.val ?? null };
    }

    private onState = (id: string, st: ioBroker.State | null | undefined): void => {
        this.setState(prev => {
            const sats = { ...prev.sats };
            // clone the affected row so React sees the change
            const p = this.parse(id);
            if (p && sats[p.satId]) {
                sats[p.satId] = { ...sats[p.satId] };
            }
            this.applyToMap(sats, id, st);
            const vals = { ...prev.vals };
            this.applyToVals(vals, id, st);
            return { sats, vals };
        });
    };

    /**
     * Open the settings dialog for one satellite. The controls are rendered from their object
     * definitions (min/max/step, the `states` list, the type), so they are fetched here rather than
     * guessed — which is what keeps the dialog working for devices with a different set of knobs.
     */
    private async openSettings(satId: string): Promise<void> {
        this.setState({ settingsFor: satId, settingsObjects: {}, settingsLoading: true });
        const prefix = `${this.instanceId}.satellites.${satId}.`;
        try {
            const objs = (await this.props.oContext.socket.getForeignObjects(`${prefix}controls.*`, 'state')) as Record<
                string,
                ioBroker.StateObject
            >;
            const byProp: Record<string, ioBroker.StateObject> = {};
            for (const [id, obj] of Object.entries(objs || {})) {
                if (obj?.common) {
                    byProp[id.slice(prefix.length)] = obj;
                }
            }
            // Compound controls (media player, firmware update) are channels: their name is the group heading.
            const channels = (await this.props.oContext.socket
                .getForeignObjects(`${prefix}controls.*`, 'channel')
                .catch(() => ({}))) as Record<string, ioBroker.ChannelObject>;
            const groupNames: Record<string, string> = {};
            const lang = I18n.getLanguage();
            for (const [id, obj] of Object.entries(channels || {})) {
                const name = obj?.common?.name;
                const text = typeof name === 'string' ? name : name ? name[lang] || name.en || '' : '';
                if (text) {
                    groupNames[id.slice(`${prefix}controls.`.length)] = text;
                }
            }
            this.setState({ settingsObjects: byProp, settingsGroupNames: groupNames, settingsLoading: false });
        } catch {
            this.setState({ settingsLoading: false });
        }
    }

    /** Write one setting. Not acked — the adapter acks with whatever the device really took. */
    private writeSetting(satId: string, prop: string, value: ioBroker.StateValue): void {
        this.props.oContext.socket
            .setState(`${this.instanceId}.satellites.${satId}.${prop}`, { val: value, ack: false })
            .catch(() => {});
    }

    /** Push the composer text to one satellite (or all) by writing the corresponding tts state. */
    private announce(satId: string): void {
        const text = (this.state.speak[satId] || '').trim();
        if (!text) {
            return;
        }
        const target =
            satId === BROADCAST ? `${this.instanceId}.tts.text` : `${this.instanceId}.satellites.${satId}.tts`;
        this.props.oContext.socket.setState(target, { val: text, ack: false }).catch(() => {});
        this.setState(prev => ({ speak: { ...prev.speak, [satId]: '' } }));
    }

    /**
     * Forget an offline satellite: the adapter deletes its objects. A satellite that is still configured comes
     * back on its next connect; one whose row was removed (or a UDP/native one that is gone) stays away.
     */
    private async deleteSatellite(satId: string): Promise<void> {
        try {
            const res = (await this.props.oContext.socket.sendTo(this.instanceId, 'deleteSatellite', {
                id: satId,
            })) as { ok?: boolean; error?: string } | undefined;
            if (res?.error) {
                this.setState({ deleteError: res.error });
                return;
            }
        } catch (e) {
            this.setState({ deleteError: String((e as Error)?.message || e) });
            return;
        }
        this.setState(prev => {
            const sats = { ...prev.sats };
            const vals = { ...prev.vals };
            delete sats[satId];
            delete vals[satId];
            return { sats, vals, confirmDelete: null, deleteError: '' };
        });
    }

    /** Compact relative time, e.g. "5 s", "2 min", "1 h", "3 d" — or "—" when never seen. */
    private ago(ts: number): string {
        if (!ts) {
            return '—';
        }
        const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
        if (s < 60) {
            return `${s} s`;
        }
        if (s < 3600) {
            return `${Math.round(s / 60)} min`;
        }
        if (s < 86400) {
            return `${Math.round(s / 3600)} h`;
        }
        return `${Math.round(s / 86400)} d`;
    }

    private renderComposer(satId: string, placeholder: string): React.JSX.Element {
        const value = this.state.speak[satId] || '';
        return (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                <TextField
                    size="small"
                    variant="outlined"
                    placeholder={placeholder}
                    value={value}
                    onChange={e => this.setState(prev => ({ speak: { ...prev.speak, [satId]: e.target.value } }))}
                    onKeyDown={e => {
                        if (e.key === 'Enter') {
                            e.preventDefault();
                            this.announce(satId);
                        }
                    }}
                    sx={{ minWidth: 180 }}
                />
                <Tooltip title={I18n.t('custom_assistant_Send announcement')}>
                    <span>
                        <IconButton
                            size="small"
                            color="primary"
                            disabled={!value.trim()}
                            onClick={() => this.announce(satId)}
                        >
                            <AnnounceIcon />
                        </IconButton>
                    </span>
                </Tooltip>
            </Box>
        );
    }

    renderItem(): React.JSX.Element {
        const ids = Object.keys(this.state.sats).sort();

        return (
            // Room on the right for Admin's floating assistant button, which otherwise covers the
            // settings/remove button of the satellite in the bottom row.
            <Box sx={{ width: '100%', pr: 8, boxSizing: 'border-box' }}>
                <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
                    <Typography variant="h6">{I18n.t('custom_assistant_Satellites')}</Typography>
                    {ids.length
                        ? this.renderComposer(BROADCAST, I18n.t('custom_assistant_Speak on all satellites'))
                        : null}
                </Box>

                {!ids.length ? (
                    <Typography
                        sx={{ p: 2, opacity: 0.7 }}
                        variant="body2"
                    >
                        {I18n.t('custom_assistant_No satellites registered yet.')}
                    </Typography>
                ) : (
                    <Table
                        size="small"
                        sx={{ '& td, & th': { px: 1 } }}
                    >
                        <TableHead>
                            <TableRow>
                                <TableCell />
                                <TableCell>{I18n.t('custom_assistant_Satellite')}</TableCell>
                                <TableCell>{I18n.t('custom_assistant_room')}</TableCell>
                                <TableCell>{I18n.t('custom_assistant_Host')}</TableCell>
                                <TableCell>{I18n.t('custom_assistant_Status')}</TableCell>
                                <TableCell>{I18n.t('custom_assistant_Last seen')}</TableCell>
                                <TableCell>{I18n.t('custom_assistant_Announcement')}</TableCell>
                                <TableCell />
                            </TableRow>
                        </TableHead>
                        <TableBody>
                            {ids.map(id => {
                                const s = this.state.sats[id];
                                // Switched off in the table of ESPHome satellites: offline on purpose, not broken.
                                const disabled = !s.alive && s.status === 'disabled';
                                return (
                                    <TableRow
                                        key={id}
                                        sx={disabled ? { '& td': { opacity: 0.6 } } : undefined}
                                    >
                                        <TableCell sx={{ width: 24 }}>
                                            <Tooltip
                                                title={
                                                    s.alive
                                                        ? I18n.t('custom_assistant_online')
                                                        : disabled
                                                          ? I18n.t('custom_assistant_Switched off in the settings')
                                                          : I18n.t('custom_assistant_offline')
                                                }
                                            >
                                                <DotIcon
                                                    sx={{
                                                        fontSize: '0.8rem',
                                                        color: s.alive
                                                            ? 'success.main'
                                                            : disabled
                                                              ? 'text.disabled'
                                                              : 'error.main',
                                                    }}
                                                />
                                            </Tooltip>
                                        </TableCell>
                                        <TableCell>{id}</TableCell>
                                        <TableCell>{s.room || '—'}</TableCell>
                                        <TableCell>{s.host || '—'}</TableCell>
                                        <TableCell>
                                            <Chip
                                                size="small"
                                                variant="outlined"
                                                color={STATUS_COLOR[s.status] || 'default'}
                                                label={I18n.t(`custom_assistant_sat_${s.status}`)}
                                            />
                                        </TableCell>
                                        <TableCell>
                                            <Tooltip title={s.lastSeen ? new Date(s.lastSeen).toLocaleString() : ''}>
                                                <span>{this.ago(s.lastSeen)}</span>
                                            </Tooltip>
                                        </TableCell>
                                        <TableCell>
                                            {this.renderComposer(id, I18n.t('custom_assistant_Type a message…'))}
                                        </TableCell>
                                        <TableCell sx={{ width: 40 }}>
                                            {s.alive ? (
                                                <Tooltip title={I18n.t('custom_assistant_Device settings')}>
                                                    <IconButton
                                                        size="small"
                                                        onClick={() => void this.openSettings(id)}
                                                    >
                                                        <SettingsIcon />
                                                    </IconButton>
                                                </Tooltip>
                                            ) : (
                                                // The settings live on the device, so there is nothing to change
                                                // while it is away — but a satellite that is gone can be removed.
                                                <Tooltip title={I18n.t('custom_assistant_Remove satellite')}>
                                                    <IconButton
                                                        size="small"
                                                        onClick={() =>
                                                            this.setState({ confirmDelete: id, deleteError: '' })
                                                        }
                                                    >
                                                        <DeleteIcon />
                                                    </IconButton>
                                                </Tooltip>
                                            )}
                                        </TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                )}

                {this.state.settingsFor ? (
                    <SatelliteSettingsDialog
                        instanceId={this.instanceId}
                        satId={this.state.settingsFor}
                        room={this.state.sats[this.state.settingsFor]?.room || ''}
                        values={this.state.vals[this.state.settingsFor] || {}}
                        objects={this.state.settingsObjects}
                        groupNames={this.state.settingsGroupNames}
                        loading={this.state.settingsLoading}
                        onWrite={(prop, value) => this.writeSetting(this.state.settingsFor as string, prop, value)}
                        sendTo={(command, message) =>
                            this.props.oContext.socket.sendTo(this.instanceId, command, message)
                        }
                        onClose={() =>
                            this.setState({ settingsFor: null, settingsObjects: {}, settingsGroupNames: {} })
                        }
                    />
                ) : null}

                <Dialog
                    open={!!this.state.confirmDelete}
                    onClose={() => this.setState({ confirmDelete: null, deleteError: '' })}
                >
                    <DialogTitle>{I18n.t('custom_assistant_Remove satellite')}</DialogTitle>
                    <DialogContent>
                        <Typography variant="body2">
                            {I18n.t(
                                'custom_assistant_Remove satellite %s and all its states?',
                                this.state.confirmDelete || '',
                            )}
                        </Typography>
                        <Typography
                            variant="body2"
                            sx={{ mt: 1, opacity: 0.7 }}
                        >
                            {I18n.t(
                                'custom_assistant_A satellite that is still configured appears again when it connects.',
                            )}
                        </Typography>
                        {this.state.deleteError ? (
                            <Typography
                                variant="body2"
                                color="error"
                                sx={{ mt: 1 }}
                            >
                                {this.state.deleteError}
                            </Typography>
                        ) : null}
                    </DialogContent>
                    <DialogActions>
                        <Button
                            color="error"
                            variant="contained"
                            onClick={() => void this.deleteSatellite(this.state.confirmDelete as string)}
                        >
                            {I18n.t('custom_assistant_Delete')}
                        </Button>
                        <Button onClick={() => this.setState({ confirmDelete: null, deleteError: '' })}>
                            {I18n.t('custom_assistant_Cancel')}
                        </Button>
                    </DialogActions>
                </Dialog>
            </Box>
        );
    }
}
