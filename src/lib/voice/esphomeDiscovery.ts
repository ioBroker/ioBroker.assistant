/**
 * Finding ESPHome voice satellites in the network.
 *
 * Every ESPHome device announces itself by mDNS as `_esphomelib._tcp` — the ESP32 firmware (Voice PE, Waveshare and
 * the like) and linux-voice-assistant (ThirdReality) alike, because that is how Home Assistant finds them. The
 * announcement names the device, its address and port, its MAC and whether its API is encrypted (TXT
 * `api_encryption`), but not whether it is a voice satellite: a light switch looks the same. That only the device
 * info says (`voice_assistant_feature_flags`), so a device found is asked once: Hello and DeviceInfoRequest, nothing
 * subscribed, then disconnect. Both firmwares take several API clients at a time, so this does not disturb a client
 * that is connected; an encrypted device cannot be asked without its key.
 *
 * The same search keeps a table row up to date when the router gives its device another address: the adapter keeps
 * the MAC of every satellite that connected once (`native.mac` of `satellites.<id>`), and a row that stays offline is
 * looked up by it ({@link movedDevices}).
 *
 * mDNS reaches only the own network segment: devices in another VLAN (without an mDNS reflector) and an ioBroker in
 * Docker without host networking find nothing — the address is then entered by hand, as before.
 */
import * as net from 'node:net';
import makeMdns from 'multicast-dns';

import { DEFAULT_PORT, esphomeAddress, esphomeDeviceEnabled, normalizeMac, type EsphomeDevice } from './esphome';
import { decode, encode, pb, type DeviceInfoResponse } from './esphomeProto';

export const ESPHOME_SERVICE = '_esphomelib._tcp.local';
/** How long a search listens for answers. Devices answer within a few hundred ms; a second query covers a lost one. */
export const BROWSE_MS = 4000;
/** How long a device may take to say what it is. */
export const PROBE_MS = 3000;
/** Devices asked at the same time. */
const PROBE_PARALLEL = 4;

/** `voice_assistant_feature_flags` of the device info (`VoiceAssistantFeature` in ESPHome's api.proto). */
export const VOICE_FEATURES: readonly (readonly [number, string])[] = [
    [1, 'voice'],
    [2, 'speaker'],
    [4, 'apiAudio'],
    [8, 'timers'],
    [16, 'announce'],
    [32, 'startConversation'],
];

/** Names of the voice features in a flag value. */
export function voiceFeatures(flags: number): string[] {
    return VOICE_FEATURES.filter(([bit]) => (flags & bit) !== 0).map(([, name]) => name);
}

/** What a device says about itself in its mDNS announcement. */
export interface FoundDevice {
    /** Instance name of the announcement = the device name in ESPHome (`3RSPK-A8E29151F889`). */
    name: string;
    /** Host name of the device (`3RSPK-A8E29151F889.local`), '' if it was not announced. */
    host: string;
    /** IPv4 address: of the A record, else the sender of the announcement. */
    address: string;
    port: number;
    /** {@link normalizeMac}, '' if not announced. */
    mac: string;
    friendlyName: string;
    /** ESPHome version (`2025.9.0`). */
    version: string;
    /** `ESP32`, `ThirdReality`, … */
    platform: string;
    board: string;
    /** `project_name` of the firmware (`esphome.voice-assistant` on a Voice PE), '' if none. */
    project: string;
    /** `required`: the device has an encryption key; `supported`: it could have one; '': plain text. */
    encryption: 'required' | 'supported' | '';
}

/** One DNS record as multicast-dns hands it over (`data` depends on the type). */
export interface MdnsRecord {
    name: string;
    type: string;
    data?: unknown;
}

export interface MdnsResponse {
    answers?: MdnsRecord[];
    additionals?: MdnsRecord[];
}

/** The part of a multicast-dns instance used here — tests pass a fake. */
export interface MdnsLike {
    on(event: 'response', listener: (response: MdnsResponse, rinfo: { address: string }) => void): unknown;
    on(event: 'error' | 'warning', listener: (error: Error) => void): unknown;
    query(query: { questions: { name: string; type: string }[] }): void;
    destroy(): void;
}

export interface BrowseOptions {
    timeoutMs?: number;
    /** IPv4 address of the network interface to search on; '' = all. */
    interface?: string;
    /** Creates the mDNS socket; the default binds UDP 5353, shared with other programs (`reuseAddr`). */
    mdns?: (options: { interface?: string }) => MdnsLike;
}

const SERVICE_SUFFIX = `.${ESPHOME_SERVICE}`;

/** TXT data as multicast-dns decodes it (a list of `key=value` buffers) → lower-case keys and their values. */
export function parseTxt(data: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    const entries = Array.isArray(data) ? (data as unknown[]) : data == null ? [] : [data];
    for (const entry of entries) {
        const text = Buffer.isBuffer(entry) ? entry.toString('utf8') : typeof entry === 'string' ? entry : '';
        const eq = text.indexOf('=');
        if (eq > 0) {
            out[text.slice(0, eq).toLowerCase()] = text.slice(eq + 1);
        }
    }
    return out;
}

/** Puts the records of all answers together: one answer can hold everything, or the PTR alone and the rest later. */
class Announcements {
    /** Instance name (lower case) → its spelling and who announced it. */
    private readonly instances = new Map<string, { name: string; from: string }>();
    private readonly srv = new Map<string, { target: string; port: number }>();
    private readonly txt = new Map<string, Record<string, string>>();
    private readonly hosts = new Map<string, string>();

    add(response: MdnsResponse, from: string): void {
        const records = [...(response.answers || []), ...(response.additionals || [])];
        for (const record of records) {
            const key = String(record?.name || '').toLowerCase();
            if (record.type === 'PTR' && key === ESPHOME_SERVICE && typeof record.data === 'string') {
                const instance = record.data.toLowerCase();
                if (instance.endsWith(SERVICE_SUFFIX) && !this.instances.has(instance)) {
                    this.instances.set(instance, { name: record.data, from });
                }
            } else if (record.type === 'SRV' && key.endsWith(SERVICE_SUFFIX)) {
                const data = record.data as { target?: unknown; port?: unknown } | undefined;
                if (typeof data?.target === 'string' && data.target) {
                    this.srv.set(key, { target: data.target, port: Number(data.port) || DEFAULT_PORT });
                }
            } else if (record.type === 'TXT' && key.endsWith(SERVICE_SUFFIX)) {
                this.txt.set(key, parseTxt(record.data));
            } else if (record.type === 'A' && typeof record.data === 'string' && net.isIPv4(record.data)) {
                this.hosts.set(key, record.data);
            }
        }
    }

    /** Questions for what an announcement left out: SRV and TXT of an instance, the address of its host. */
    missing(): { name: string; type: string }[] {
        const questions: { name: string; type: string }[] = [];
        for (const [key, { name }] of this.instances) {
            const srv = this.srv.get(key);
            if (!srv) {
                questions.push({ name, type: 'SRV' });
            } else if (!this.hosts.has(srv.target.toLowerCase())) {
                questions.push({ name: srv.target, type: 'A' });
            }
            if (!this.txt.has(key)) {
                questions.push({ name, type: 'TXT' });
            }
        }
        return questions;
    }

    devices(): FoundDevice[] {
        const devices: FoundDevice[] = [];
        for (const [key, { name, from }] of this.instances) {
            const srv = this.srv.get(key);
            const txt = this.txt.get(key) || {};
            const address = (srv && this.hosts.get(srv.target.toLowerCase())) || (net.isIPv4(from) ? from : '');
            if (!address) {
                continue;
            }
            devices.push({
                name: name.slice(0, name.length - SERVICE_SUFFIX.length),
                host: srv?.target || '',
                address,
                port: srv?.port || DEFAULT_PORT,
                mac: normalizeMac(txt.mac),
                friendlyName: txt.friendly_name || '',
                version: txt.version || '',
                platform: txt.platform || '',
                board: txt.board || '',
                project: txt.project_name || '',
                encryption: txt.api_encryption ? 'required' : txt.api_encryption_supported ? 'supported' : '',
            });
        }
        return devices.sort((a, b) => a.name.localeCompare(b.name));
    }
}

function defaultMdns(options: { interface?: string }): MdnsLike {
    return makeMdns(options.interface ? { interface: options.interface } : undefined) as unknown as MdnsLike;
}

/**
 * Ask the network for ESPHome devices and collect the answers for `timeoutMs`. Rejects only if mDNS could not be
 * used at all (e.g. UDP 5353 taken without sharing) and nothing was found.
 */
export function browseEsphome(options: BrowseOptions = {}): Promise<FoundDevice[]> {
    const timeoutMs = options.timeoutMs || BROWSE_MS;
    return new Promise((resolve, reject) => {
        let mdns: MdnsLike;
        try {
            mdns = (options.mdns || defaultMdns)({ interface: options.interface || undefined });
        } catch (e) {
            reject(e as Error);
            return;
        }
        const announcements = new Announcements();
        const asked = new Set<string>();
        let failed: Error | null = null;
        let done = false;
        let again: NodeJS.Timeout | undefined;
        let end: NodeJS.Timeout | undefined;

        const ask = (questions: { name: string; type: string }[]): void => {
            const fresh = questions.filter(q => {
                const key = `${q.type} ${q.name.toLowerCase()}`;
                return !asked.has(key) && !!asked.add(key);
            });
            if (fresh.length) {
                try {
                    mdns.query({ questions: fresh });
                } catch (e) {
                    failed = e as Error;
                }
            }
        };
        const browse = (): void => {
            try {
                mdns.query({ questions: [{ name: ESPHOME_SERVICE, type: 'PTR' }] });
            } catch (e) {
                failed = e as Error;
            }
        };
        const finish = (): void => {
            if (done) {
                return;
            }
            done = true;
            clearTimeout(again);
            clearTimeout(end);
            try {
                mdns.destroy();
            } catch {
                /* already closed */
            }
            const devices = announcements.devices();
            if (failed && !devices.length) {
                reject(failed);
            } else {
                resolve(devices);
            }
        };

        mdns.on('response', (response, rinfo) => {
            announcements.add(response, rinfo?.address || '');
            ask(announcements.missing());
        });
        mdns.on('error', error => {
            failed = error;
            finish();
        });
        // Malformed packets of other devices in the network — not ours to report.
        mdns.on('warning', () => {});

        browse();
        if (!done) {
            again = setTimeout(browse, Math.min(1000, Math.round(timeoutMs / 3)));
            end = setTimeout(finish, timeoutMs);
        }
    });
}

/** What a device says when asked (`DeviceInfoResponse`). */
export interface DeviceInfo {
    name: string;
    friendlyName: string;
    model: string;
    manufacturer: string;
    mac: string;
    version: string;
    /** `voice_assistant_feature_flags`, 0 = no voice assistant. */
    voiceFlags: number;
}

export type ProbeResult =
    | { ok: true; info: DeviceInfo }
    | { ok: false; error: 'encrypted' | 'timeout' | 'unreachable' | 'protocol'; message: string };

interface DeviceInfoWithFlags extends DeviceInfoResponse {
    getVoiceAssistantFeatureFlags?(): number;
}

/**
 * Ask a device what it is: Hello and DeviceInfoRequest over the plain-text API, then disconnect. Both are allowed
 * before authentication, and nothing is subscribed — another client of the device sees nothing of it.
 */
export function probeEsphome(host: string, port: number = DEFAULT_PORT, timeoutMs = PROBE_MS): Promise<ProbeResult> {
    return new Promise(resolve => {
        let rx: Buffer = Buffer.alloc(0);
        let settled = false;
        const socket = net.createConnection({ host, port });
        const settle = (result: ProbeResult): void => {
            if (settled) {
                return;
            }
            settled = true;
            socket.setTimeout(0);
            if (result.ok) {
                try {
                    socket.write(encode(new pb.DisconnectRequest()));
                } catch {
                    /* gone already */
                }
                socket.end();
                setTimeout(() => socket.destroy(), 200).unref();
            } else {
                socket.destroy();
            }
            resolve(result);
        };
        // Inactivity: no connection, or no answer after our request.
        socket.setTimeout(timeoutMs);
        socket.on('timeout', () =>
            settle({ ok: false, error: 'timeout', message: `no answer within ${timeoutMs / 1000} s` }),
        );
        socket.setNoDelay(true);
        socket.on('connect', () => {
            const hello = new pb.HelloRequest();
            hello.setClientInfo('ioBroker.assistant (search)');
            hello.setApiVersionMajor(1);
            hello.setApiVersionMinor(10);
            socket.write(Buffer.concat([encode(hello), encode(new pb.DeviceInfoRequest())]));
        });
        socket.on('data', data => {
            rx = rx.length ? Buffer.concat([rx, data]) : data;
            let frames;
            try {
                ({ frames, rest: rx } = decode(rx));
            } catch (e) {
                // A device with an encryption key answers plain text with a frame of the encrypted transport.
                const encrypted = rx[0] === 1;
                settle({
                    ok: false,
                    error: encrypted ? 'encrypted' : 'protocol',
                    message: encrypted ? 'the API is encrypted' : (e as Error).message,
                });
                return;
            }
            for (const frame of frames) {
                if (frame.name === 'DeviceInfoResponse' && frame.message) {
                    const info = frame.message as DeviceInfoWithFlags;
                    settle({
                        ok: true,
                        info: {
                            name: info.getName() || '',
                            friendlyName: info.getFriendlyName?.() || '',
                            model: info.getModel() || '',
                            manufacturer: info.getManufacturer?.() || '',
                            mac: normalizeMac(info.getMacAddress?.()),
                            version: info.getEsphomeVersion() || '',
                            voiceFlags: info.getVoiceAssistantFeatureFlags?.() || 0,
                        },
                    });
                    return;
                }
            }
        });
        socket.on('error', e => settle({ ok: false, error: 'unreachable', message: e.message }));
        socket.on('close', () =>
            settle({ ok: false, error: 'protocol', message: 'the device closed the connection without an answer' }),
        );
    });
}

/** A satellite the adapter connected to once: the address of its table row and the MAC it reported. */
export interface KnownSatellite {
    address: string;
    mac: string;
}

/** A device of the search, with what it said when asked. */
export interface DiscoveredDevice extends FoundDevice {
    /** A row of the table points to it already (by address, host name or the MAC of its satellite). */
    configured: boolean;
    model: string;
    manufacturer: string;
    /** true = voice satellite, false = an ESPHome device without voice assistant, null = could not be asked. */
    voice: boolean | null;
    /** {@link voiceFeatures} */
    features: string[];
    /** Why it could not be asked ({@link ProbeResult} error), '' if it was or did not need to be. */
    problem: string;
}

/** The table row that belongs to a device found, -1 if none. */
export function rowOf(rows: EsphomeDevice[], device: FoundDevice, known: KnownSatellite[]): number {
    const address = esphomeAddress({ ip: device.address, port: device.port });
    const host = device.host.toLowerCase().replace(/\.$/, '');
    const name = device.name.toLowerCase();
    const byMac = device.mac ? known.find(k => k.mac === device.mac)?.address : undefined;
    return rows.findIndex(row => {
        const own = esphomeAddress(row);
        const ip = (row.ip || '').trim().toLowerCase().replace(/\.$/, '');
        const samePort = (Number(row.port) || DEFAULT_PORT) === device.port;
        return (
            own === address ||
            own === byMac ||
            (samePort && !!ip && (ip === host || ip === name || ip === `${name}.local`))
        );
    });
}

/** Run `work` over `items`, at most `parallel` at a time. */
async function inBatches<T, R>(items: T[], parallel: number, work: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array<R>(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const i = next++;
            out[i] = await work(items[i]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, worker));
    return out;
}

/**
 * Search the network and ask every device found that is not in the table yet. Voice satellites first, then
 * devices that could not be asked, then the others; devices of the table last.
 */
export async function discoverSatellites(options: {
    rows: EsphomeDevice[];
    known: KnownSatellite[];
    browse: () => Promise<FoundDevice[]>;
    probe?: (host: string, port: number) => Promise<ProbeResult>;
}): Promise<DiscoveredDevice[]> {
    const probe = options.probe || probeEsphome;
    const found = await options.browse();
    const devices = await inBatches(found, PROBE_PARALLEL, async (device): Promise<DiscoveredDevice> => {
        const result: DiscoveredDevice = {
            ...device,
            configured: rowOf(options.rows, device, options.known) >= 0,
            model: '',
            manufacturer: '',
            voice: null,
            features: [],
            problem: '',
        };
        if (result.configured) {
            return result;
        }
        if (device.encryption === 'required') {
            result.problem = 'encrypted';
            return result;
        }
        const answer = await probe(device.address, device.port);
        if (!answer.ok) {
            result.problem = answer.error;
            return result;
        }
        const { info } = answer;
        result.friendlyName = result.friendlyName || info.friendlyName;
        result.model = info.model;
        result.manufacturer = info.manufacturer;
        result.mac = result.mac || info.mac;
        result.version = result.version || info.version;
        result.voice = (info.voiceFlags & 1) !== 0;
        result.features = voiceFeatures(info.voiceFlags);
        return result;
    });
    const rank = (d: DiscoveredDevice): number => (d.configured ? 3 : d.voice === true ? 0 : d.voice === null ? 1 : 2);
    return devices.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** A table row whose device now answers under another address. */
export interface MovedDevice {
    /** Index of the row in the table. */
    index: number;
    from: string;
    ip: string;
    port: number;
}

/**
 * Rows to point to a new address: the row is switched on and `offline`, its IP is an address (a host name is the
 * resolver's business), its satellite reported a MAC once, and a device with that MAC answers under another address
 * that no other row has.
 */
export function movedDevices(
    rows: EsphomeDevice[],
    known: KnownSatellite[],
    found: FoundDevice[],
    offline: (address: string) => boolean,
): MovedDevice[] {
    const addresses = rows.map(row => esphomeAddress(row));
    const moved: MovedDevice[] = [];
    rows.forEach((row, index) => {
        const from = addresses[index];
        // A row switched off is offline on purpose: it is not connected, so there is nothing to follow.
        if (!from || !esphomeDeviceEnabled(row) || !net.isIPv4((row.ip || '').trim()) || !offline(from)) {
            return;
        }
        const mac = known.find(k => k.address === from)?.mac;
        if (!mac) {
            return;
        }
        const now = found.filter(d => d.mac === mac);
        if (now.length !== 1) {
            return;
        }
        const to = esphomeAddress({ ip: now[0].address, port: now[0].port });
        if (to !== from && !addresses.includes(to) && !moved.some(m => esphomeAddress(m) === to)) {
            moved.push({ index, from, ip: now[0].address, port: now[0].port });
        }
    });
    return moved;
}
