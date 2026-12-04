/**
 * Local TTS via Piper (https://github.com/rhasspy/piper). The binary + a voice model are downloaded
 * into the instance data dir on first use, then `piper --output_raw` is spawned to synthesise 16-bit
 * PCM. No cloud, no API key.
 *
 * ⚠️ Binary/voice download + spawn are platform-specific — validate on the target device.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { downloadFile, extractArchive, type VoiceLogger } from './download';
import type { TtsEngine, TtsResult } from './tts';
import { knownVoiceGender, type VoiceGender } from './voiceGender';

const PIPER_RELEASE = 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2';
/** Voice repository on Hugging Face; the revision follows in the path. */
const PIPER_VOICES = 'https://huggingface.co/rhasspy/piper-voices/resolve';
/**
 * Revision the voices come from. `main` moved to the format of Piper 1.5: five of the default voices (de thorsten,
 * fr siwis, es sharvard, pl darkman, pt tugão) got phonemes of several codepoints (diphthongs `aɪ`, `aʊ`, …) and a
 * re-exported model, and the binary above aborts on them with "Phonemes must be one codepoint (phoneme id map)"
 * (issue #55). The tag v1.0.0 has every default voice in the old format.
 */
const PIPER_VOICES_REVISION = 'v1.0.0';
/** Voices added after that tag exist only here. */
const PIPER_VOICES_LATEST = 'main';

/** Release asset for the current platform/arch. */
function piperAsset(): string {
    const p = process.platform;
    const a = process.arch;
    if (p === 'linux') {
        if (a === 'arm64') {
            return 'piper_linux_aarch64.tar.gz';
        }
        if (a === 'arm') {
            return 'piper_linux_armv7l.tar.gz';
        }
        return 'piper_linux_x86_64.tar.gz';
    }
    if (p === 'darwin') {
        return a === 'arm64' ? 'piper_macos_aarch64.tar.gz' : 'piper_macos_x64.tar.gz';
    }
    if (p === 'win32') {
        return 'piper_windows_amd64.zip';
    }
    throw new Error(`Piper: unsupported platform ${p}/${a}`);
}

/** Reasonable default Piper voice per language (rhasspy/piper-voices). */
const DEFAULT_VOICE: Record<string, string> = {
    de: 'de_DE-thorsten-medium',
    en: 'en_US-lessac-medium',
    ru: 'ru_RU-irina-medium',
    fr: 'fr_FR-siwis-medium',
    it: 'it_IT-riccardo-x_low',
    es: 'es_ES-sharvard-medium',
    nl: 'nl_NL-mls-medium',
    pl: 'pl_PL-darkman-medium',
    pt: 'pt_PT-tugão-medium',
    uk: 'uk_UA-ukrainian_tts-medium',
    zh: 'zh_CN-huayan-medium',
};

/** Build the two voice-file URLs (.onnx + .onnx.json) from a voice name like `de_DE-thorsten-medium`. */
function voiceUrls(repository: string, revision: string, voice: string): { onnx: string; json: string } {
    // name = <locale>-<speaker>-<quality>; path = <lang>/<locale>/<speaker>/<quality>/<name>.onnx
    const [locale, speaker, quality] = voice.split('-');
    const lang = locale.split('_')[0].toLowerCase();
    const base = `${repository}/${revision}/${lang}/${locale}/${speaker}/${quality}/${voice}`;
    return { onnx: `${base}.onnx`, json: `${base}.onnx.json` };
}

/**
 * What keeps the bundled Piper from speaking a voice with this config ('' = nothing): phonemes of more than one
 * codepoint, which it aborts on, or a config that is no JSON.
 */
export function voiceConfigProblem(config: string): string {
    let map: Record<string, unknown> | undefined;
    try {
        map = (JSON.parse(config) as { phoneme_id_map?: Record<string, unknown> }).phoneme_id_map;
    } catch {
        return 'has an unreadable config';
    }
    const multi = Object.keys(map || {}).filter(phoneme => [...phoneme].length !== 1);
    return multi.length ? `has phonemes of several characters (${multi.join(', ')})` : '';
}

function sampleRateOf(config: string): number {
    try {
        return (JSON.parse(config) as { audio?: { sample_rate?: number } }).audio?.sample_rate || 22050;
    } catch {
        return 22050;
    }
}

/** The text at `url`, or null when the file does not exist there (404). */
async function fetchText(url: string): Promise<string | null> {
    const res = await fetch(url);
    if (res.status === 404) {
        return null;
    }
    if (!res.ok) {
        throw new Error(`download ${url} failed: HTTP ${res.status}`);
    }
    return res.text();
}

export class PiperTts implements TtsEngine {
    private binaryPath = '';
    private ready: Promise<void> | null = null;
    /** Voices checked (and downloaded if needed) since the start. */
    private readonly voices = new Map<string, { onnx: string; sampleRate: number }>();
    /** Voices that exist only in a format this Piper cannot speak, with the reason — nothing is downloaded again. */
    private readonly unusable = new Map<string, string>();

    constructor(
        private readonly dataDir: string,
        /** Voice name (e.g. de_DE-thorsten-medium); '' → default per language. */
        private readonly voice: string,
        private readonly log: VoiceLogger,
        /** Where the voices come from (tests use a local server). */
        private readonly repository = PIPER_VOICES,
    ) {}

    voiceGender(lang: string): Promise<VoiceGender | ''> {
        return Promise.resolve(knownVoiceGender('piper', this.voiceFor(lang)));
    }

    /** Download + unpack the binary once; concurrent calls share one init. */
    private ensure(): Promise<void> {
        if (!this.ready) {
            this.ready = this.doEnsure().catch(e => {
                this.ready = null; // allow a retry on the next call
                throw e;
            });
        }
        return this.ready;
    }

    private async doEnsure(): Promise<void> {
        // 1. binary
        const piperDir = path.join(this.dataDir, 'piper');
        const exe = path.join(piperDir, 'piper', process.platform === 'win32' ? 'piper.exe' : 'piper');
        if (!fs.existsSync(exe)) {
            const asset = piperAsset();
            const archive = path.join(piperDir, asset);
            await downloadFile(`${PIPER_RELEASE}/${asset}`, archive, this.log);
            await extractArchive(archive, piperDir, this.log);
            if (process.platform !== 'win32') {
                try {
                    fs.chmodSync(exe, 0o755);
                } catch {
                    /* best effort */
                }
            }
        }
        this.binaryPath = exe;
    }

    private voiceFor(lang: string): string {
        const iso = (lang || 'en').split('-')[0].toLowerCase();
        // The chosen voice speaks one language (de_DE-thorsten-medium: German). An answer in another language gets
        // the default voice of that language; a German voice would spell Cyrillic letters one by one.
        if (this.voice && this.voice.split('_')[0].toLowerCase() === iso) {
            return this.voice;
        }
        return DEFAULT_VOICE[iso] || this.voice || DEFAULT_VOICE.en;
    }

    /**
     * The model and sample rate of `voice`, downloaded if missing. A voice stored in the format of Piper 1.5 (by an
     * earlier version, which loaded from `main`) is replaced by the one of {@link PIPER_VOICES_REVISION}.
     */
    private async ensureVoice(voice: string): Promise<{ onnx: string; sampleRate: number }> {
        const known = this.voices.get(voice);
        if (known) {
            return known;
        }
        const unusable = this.unusable.get(voice);
        if (unusable) {
            throw new Error(unusable);
        }
        const dir = path.join(this.dataDir, 'piper-voices');
        const onnx = path.join(dir, `${voice}.onnx`);
        const json = path.join(dir, `${voice}.onnx.json`);
        let config = fs.existsSync(onnx) && fs.existsSync(json) ? fs.readFileSync(json, 'utf8') : '';
        const problem = config ? voiceConfigProblem(config) : 'missing';
        if (problem) {
            if (config) {
                this.log.info(
                    `Piper voice ${voice} ${problem} — loading it from piper-voices ${PIPER_VOICES_REVISION}`,
                );
            }
            config = await this.downloadVoice(voice, onnx, json);
        }
        const result = { onnx, sampleRate: sampleRateOf(config) };
        this.voices.set(voice, result);
        return result;
    }

    /** Download config and model of one revision: the pinned one, or `main` for a voice added after it. */
    private async downloadVoice(voice: string, onnx: string, json: string): Promise<string> {
        let revision = PIPER_VOICES_REVISION;
        let config = await fetchText(voiceUrls(this.repository, revision, voice).json);
        if (config === null) {
            revision = PIPER_VOICES_LATEST;
            config = await fetchText(voiceUrls(this.repository, revision, voice).json);
        }
        if (config === null) {
            throw new Error(`Piper voice ${voice} does not exist in rhasspy/piper-voices`);
        }
        const problem = voiceConfigProblem(config);
        if (problem) {
            // Checked before the model (tens of MB) is loaded.
            const message = `Piper voice ${voice} ${problem}: it exists only in the format of Piper 1.5, which the bundled Piper cannot speak — choose another voice`;
            this.unusable.set(voice, message);
            throw new Error(message);
        }
        // Model and config belong together: drop whatever is stored, the model first, the config last.
        fs.rmSync(json, { force: true });
        fs.rmSync(onnx, { force: true });
        await downloadFile(voiceUrls(this.repository, revision, voice).onnx, onnx, this.log);
        fs.writeFileSync(`${json}.part`, config);
        fs.renameSync(`${json}.part`, json);
        return config;
    }

    /** Warm-up: download the Piper binary + the voice for `lang` so the first command isn't slow. */
    async prepare(lang: string): Promise<void> {
        await this.ensure();
        await this.ensureVoice(this.voiceFor(lang));
    }

    async synthesize(text: string, lang: string): Promise<TtsResult> {
        await this.ensure();
        const voice = this.voiceFor(lang);
        const { onnx, sampleRate } = await this.ensureVoice(voice);

        return new Promise<TtsResult>((resolve, reject) => {
            const child = spawn(this.binaryPath, ['--model', onnx, '--output_raw'], {
                cwd: path.dirname(this.binaryPath), // finds bundled espeak-ng-data / libs
            });
            const chunks: Buffer[] = [];
            let lastLine = '';
            child.stdout.on('data', (d: Buffer) => chunks.push(d));
            child.stderr.on('data', (d: Buffer) => {
                const text = String(d).trim();
                this.log.debug(`piper: ${text}`);
                lastLine = text.split('\n').pop()?.trim() || lastLine;
            });
            child.on('error', e => reject(new Error(`piper failed: ${e.message}`)));
            child.on('close', (code, signal) => {
                if (code === 0) {
                    resolve({ pcm: Buffer.concat(chunks), sampleRate });
                } else {
                    // A crash ends with a signal (code null); its last line says why.
                    const end = signal ? `signal ${signal}` : `code ${code}`;
                    reject(new Error(`piper exited with ${end}${lastLine ? ` — ${lastLine}` : ''}`));
                }
            });
            child.stdin.end(text);
        });
    }
}

/** Voices offered in the settings dropdown for Piper (the built-in per-language defaults). */
export function listPiperVoices(): string[] {
    return Object.values(DEFAULT_VOICE);
}
