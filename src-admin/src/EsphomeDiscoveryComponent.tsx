import React from 'react';

import {
    Alert,
    Box,
    Button,
    Chip,
    CircularProgress,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableRow,
    Tooltip,
    Typography,
} from '@mui/material';
import { Refresh as SearchIcon } from '@mui/icons-material';
import { ConfigGeneric, type ConfigGenericProps, type ConfigGenericState } from '@iobroker/json-config';
import { I18n } from '@iobroker/gui-components';

/** A device of the search (`discoverEsphome`, see `esphomeDiscovery.ts` `DiscoveredDevice`). */
interface Discovered {
    name: string;
    host: string;
    address: string;
    port: number;
    mac: string;
    friendlyName: string;
    version: string;
    platform: string;
    model: string;
    manufacturer: string;
    encryption: 'required' | 'supported' | '';
    configured: boolean;
    voice: boolean | null;
    features: string[];
    problem: string;
}

interface EsphomeDiscoveryState extends ConfigGenericState {
    alive: boolean;
    searching: boolean;
    devices: Discovered[] | null;
    error: string;
    /** Addresses added to the table since the search. */
    added: string[];
}

/** Table row of `esphomeDevices`. */
interface DeviceRow {
    /** Checkbox "Active"; rows from before it have none and are on. */
    enabled?: boolean;
    ip: string;
    port?: number | string;
    room?: string;
    speechLevel?: number | string | null;
    password?: string;
    encryptionKey?: string;
}

const DEFAULT_PORT = 6053;

function addressOf(device: { address: string; port: number }): string {
    return device.port === DEFAULT_PORT ? device.address : `${device.address}:${device.port}`;
}

/**
 * Satellites tab, below the table of ESPHome satellites: searches the network (mDNS) and lists the devices found,
 * each one not in the table asked by the adapter whether it is a voice satellite. "Add" puts a row into the table of
 * the form; saving applies it as usual.
 */
export default class EsphomeDiscoveryComponent extends ConfigGeneric<ConfigGenericProps, EsphomeDiscoveryState> {
    private aliveId = '';

    constructor(props: ConfigGenericProps) {
        super(props);
        this.state = { ...this.state, alive: false, searching: false, devices: null, error: '', added: [] };
    }

    private get instanceId(): string {
        const ctx = this.props.oContext;
        return `${ctx.adapterName}.${ctx.instance}`;
    }

    private get rows(): DeviceRow[] {
        const rows = ((this.props.data || {}) as { esphomeDevices?: unknown }).esphomeDevices;
        return Array.isArray(rows) ? (rows as DeviceRow[]) : [];
    }

    async componentDidMount(): Promise<void> {
        super.componentDidMount();
        this.aliveId = `system.adapter.${this.instanceId}.alive`;
        const socket = this.props.oContext.socket;
        try {
            const state = await socket.getState(this.aliveId);
            this.setState({ alive: !!state?.val });
        } catch {
            /* not running */
        }
        socket.subscribeState(this.aliveId, this.onAlive);
    }

    componentWillUnmount(): void {
        if (this.aliveId) {
            this.props.oContext.socket.unsubscribeState(this.aliveId, this.onAlive);
        }
        super.componentWillUnmount?.();
    }

    private onAlive = (_id: string, state: ioBroker.State | null | undefined): void => {
        this.setState({ alive: !!state?.val });
    };

    private search = async (): Promise<void> => {
        this.setState({ searching: true, error: '', devices: null, added: [] });
        try {
            const res = (await this.props.oContext.socket.sendTo(this.instanceId, 'discoverEsphome', {
                devices: this.rows,
            })) as { devices?: Discovered[]; error?: string } | undefined;
            if (!res) {
                this.setState({ error: I18n.t('custom_assistant_No answer') });
            } else if (res.error) {
                this.setState({ error: res.error });
            } else {
                this.setState({ devices: res.devices || [] });
            }
        } catch (e) {
            this.setState({ error: (e as Error).message });
        } finally {
            this.setState({ searching: false });
        }
    };

    /** A new row in the table of the form; the json-config table only shows it after a forced update. */
    private add(device: Discovered): void {
        const row: DeviceRow = {
            enabled: true,
            ip: device.address,
            port: device.port,
            room: '',
            speechLevel: null,
            password: '',
            encryptionKey: '',
        };
        const data = { ...((this.props.data || {}) as Record<string, unknown>), esphomeDevices: [...this.rows, row] };
        this.props.onChange(data, undefined, () => this.props.oContext.forceUpdate(['esphomeDevices'], data));
        this.setState({ added: [...this.state.added, addressOf(device)] });
    }

    private status(device: Discovered, added: boolean): React.JSX.Element[] {
        const chips: React.JSX.Element[] = [];
        if (device.configured || added) {
            chips.push(
                <Chip
                    key="table"
                    size="small"
                    label={I18n.t(added ? 'custom_assistant_Added' : 'custom_assistant_In the table')}
                />,
            );
            if (!added) {
                return chips;
            }
        }
        if (device.voice === true) {
            chips.push(
                <Tooltip
                    key="voice"
                    title={device.features.join(', ')}
                >
                    <Chip
                        size="small"
                        color="success"
                        label={I18n.t('custom_assistant_Voice satellite')}
                    />
                </Tooltip>,
            );
        } else if (device.voice === false) {
            chips.push(
                <Chip
                    key="voice"
                    size="small"
                    variant="outlined"
                    label={I18n.t('custom_assistant_No voice assistant')}
                />,
            );
        } else if (device.problem === 'encrypted') {
            chips.push(
                <Tooltip
                    key="problem"
                    title={I18n.t('custom_assistant_Add it and enter its encryption key in the table')}
                >
                    <Chip
                        size="small"
                        color="warning"
                        label={I18n.t('custom_assistant_Encrypted, key needed')}
                    />
                </Tooltip>,
            );
        } else if (device.problem) {
            chips.push(
                <Chip
                    key="problem"
                    size="small"
                    color="warning"
                    variant="outlined"
                    label={I18n.t('custom_assistant_No response')}
                />,
            );
        }
        return chips;
    }

    private renderDevices(devices: Discovered[]): React.JSX.Element {
        if (!devices.length) {
            return (
                <Typography
                    variant="body2"
                    sx={{ mt: 1, opacity: 0.8 }}
                >
                    {I18n.t(
                        'custom_assistant_No ESPHome device answered. The search reaches only devices in the same network segment (not in another VLAN, not from Docker without host network): enter the address by hand.',
                    )}
                </Typography>
            );
        }
        return (
            <Table
                size="small"
                sx={{ mt: 1 }}
            >
                <TableHead>
                    <TableRow>
                        <TableCell>{I18n.t('custom_assistant_Device')}</TableCell>
                        <TableCell>{I18n.t('custom_assistant_Model')}</TableCell>
                        <TableCell>{I18n.t('custom_assistant_Address')}</TableCell>
                        <TableCell>{I18n.t('custom_assistant_Status')}</TableCell>
                        <TableCell />
                    </TableRow>
                </TableHead>
                <TableBody>
                    {devices.map(device => {
                        const added = this.state.added.includes(addressOf(device));
                        const canAdd = !device.configured && !added && device.voice !== false;
                        const model = [device.manufacturer, device.model || device.platform].filter(Boolean).join(' ');
                        return (
                            <TableRow
                                key={`${device.name}|${device.address}`}
                                sx={{ opacity: device.voice === false ? 0.6 : 1 }}
                            >
                                <TableCell>
                                    <div>{device.friendlyName || device.name}</div>
                                    {device.friendlyName && device.friendlyName !== device.name ? (
                                        <Typography
                                            variant="caption"
                                            sx={{ opacity: 0.7 }}
                                        >
                                            {device.name}
                                        </Typography>
                                    ) : null}
                                </TableCell>
                                <TableCell>
                                    <div>{model}</div>
                                    {device.version ? (
                                        <Typography
                                            variant="caption"
                                            sx={{ opacity: 0.7 }}
                                        >
                                            ESPHome {device.version}
                                        </Typography>
                                    ) : null}
                                </TableCell>
                                <TableCell>{addressOf(device)}</TableCell>
                                <TableCell>
                                    <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
                                        {this.status(device, added)}
                                    </Box>
                                </TableCell>
                                <TableCell align="right">
                                    {canAdd ? (
                                        <Button
                                            size="small"
                                            variant="outlined"
                                            onClick={() => this.add(device)}
                                        >
                                            {I18n.t('custom_assistant_Add')}
                                        </Button>
                                    ) : null}
                                </TableCell>
                            </TableRow>
                        );
                    })}
                </TableBody>
            </Table>
        );
    }

    renderItem(): React.JSX.Element {
        const { alive, searching, devices, error, added } = this.state;
        return (
            <Box sx={{ mb: 2 }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                    <Button
                        variant="contained"
                        size="small"
                        disabled={!alive || searching}
                        startIcon={searching ? <CircularProgress size={16} /> : <SearchIcon />}
                        onClick={this.search}
                    >
                        {I18n.t('custom_assistant_Search the network for ESPHome satellites')}
                    </Button>
                    <Typography
                        variant="body2"
                        sx={{ opacity: 0.7 }}
                    >
                        {!alive
                            ? I18n.t('custom_assistant_Start the instance to search')
                            : searching
                              ? I18n.t('custom_assistant_Searching, about 5 seconds')
                              : ''}
                    </Typography>
                </Box>
                {error ? (
                    <Alert
                        severity="error"
                        sx={{ mt: 1 }}
                    >
                        {error}
                    </Alert>
                ) : null}
                {devices ? this.renderDevices(devices) : null}
                {added.length ? (
                    <Alert
                        severity="info"
                        sx={{ mt: 1 }}
                    >
                        {I18n.t(
                            'custom_assistant_Enter the room in the new row (and the key of an encrypted device), then save.',
                        )}
                    </Alert>
                ) : null}
            </Box>
        );
    }
}
