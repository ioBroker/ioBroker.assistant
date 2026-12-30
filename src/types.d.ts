import type { TriggerDef } from './lib/triggers';

export interface AdapterConfig {
    /**
     * `none` = no cloud LLM, only the local tiers answer. `pi-agent` = the adapter pi-agent is the cloud tier
     * (its model, key, tools and write permissions; see `lib/piAgent.ts`). `system` = provider, model and key
     * of the system-wide AI settings of admin (`system.ai`; see `lib/systemAi.ts`).
     */
    provider: 'system' | 'openai' | 'anthropic' | 'gemini' | 'deepseek' | 'openrouter' | 'custom' | 'none' | 'pi-agent';
    /** pi-agent instance for provider `pi-agent`, e.g. `pi-agent.0`. */
    piAgentInstance: string;
    /** How long to wait for pi-agent's answer, in seconds (default 60). */
    piAgentTimeoutSec: number;
    /**
     * Where the API key comes from:
     *  - 'manual':  stored directly in `apiKey` (encryptedNative/protectedNative)
     *  - 'manager': `credentialIdApiKey` holds the ID of a credential in the central
     *               ioBroker store (`system.credentials.*`), resolved at runtime
     */
    credentialType: 'manual' | 'manager';
    apiKey: string;
    credentialIdApiKey: string;
    model: string;
    baseUrl: string;
    maxTokens: number;
    allowWriteStates: boolean;
    allowObjectChange: boolean;
    readObjects: 'devices' | 'all';
    allowReadLogs: boolean;
    allowWriteLogs: boolean;
    allowHistory: boolean;
    allowFiles: boolean;
    allowSystemInfo: boolean;
    /** Per-device read/write override, keyed by the device's primary state id. Absent → coarse toggles. */
    deviceAcl: Record<string, { read: boolean; write: boolean }>;
    systemPrompt: string;
    /**
     * Confirm a successful switch command with a short beep on the satellite instead of speaking a
     * sentence — instant, where a spoken "Okay" costs a TTS round-trip. Queries, errors and text channels
     * are unaffected: there the answer is the information itself.
     */
    confirmWithTone: boolean;
    /**
     * Wait for the device to acknowledge a switch command (`ack:true`) before reporting success, and say so
     * when it never answers. Off by default: adapters that never acknowledge (MQTT, scripts,
     * `0_userdata`) would otherwise make every command look failed.
     */
    verifyWrites: boolean;
    /**
     * Optional second speech engine, used when the primary one fails (an outage, an expired key, an empty
     * quota). Typically a local engine behind a cloud one: `vosk` for speech-to-text, `piper` for
     * text-to-speech. Empty = no fallback.
     */
    sttFallback: '' | 'openai' | 'openrouter' | 'azure' | 'aws' | 'vosk' | 'parakeet';
    ttsFallback: '' | 'openai' | 'openrouter' | 'azure' | 'aws' | 'piper' | 'voice';
    /**
     * Longest text a satellite speaks, in characters (400 ≈ 25–30 s); a longer answer is cut at the last sentence
     * end before the limit. 0 = no limit, empty = 400.
     */
    ttsMaxChars: number;
    /**
     * Path to the ffmpeg binary ('' = `ffmpeg` from the PATH). Needed for sounds, Telegram voice messages,
     * MP3/Opus replies and speech engines that only deliver MP3.
     */
    ffmpegPath: string;
    /**
     * Phrase-triggered macros: a spoken or typed phrase runs a list of actions and answers with a fixed
     * reply. Matched before the rule-based NLU, because a macro the user wrote down must not be
     * reinterpreted. `actions` has the same shape as a trigger's plus `{command: "Licht im Salon aus"}`; the editor
     * of the settings stores it as JSON text.
     */
    routines: { name?: string; phrases: string; actions?: string; reply?: string }[];
    /** Tier-0: try the built-in rule-based NLU before the LLM (fast, offline, free) for simple commands. */
    useLocalNlu: boolean;
    /**
     * Who understands device commands in tier 0: `rules` = the built-in NLU (default), `smart-text2command` = the
     * adapter of that name (`smartT2cInstance`, see `lib/smartT2c.ts`); the rules then keep timers, alarms, time,
     * weather and volume.
     */
    nluEngine?: 'rules' | 'smart-text2command';
    /** smart-text2command instance for `nluEngine: 'smart-text2command'`, e.g. `smart-text2command.0`. */
    smartT2cInstance: string;
    /**
     * NLU synonym dictionary: rewrite spoken/typed variants to canonical terms before matching
     * (e.g. "TV" → "Fernseher", "Deckenlicht" → "Licht Wohnzimmer"). Applied to every input channel
     * (voice + text). `language` empty = all languages, else the ISO code it applies to.
     */
    nluAliases: { from: string; to: string; language?: string }[];
    /** Short-term conversation context: remember recent turns per source so follow-ups resolve. */
    useConversationContext: boolean;
    /** Long-term memory: persist durable facts across sessions and inject them into the LLM prompt. */
    useLongTermMemory: boolean;
    /**
     * Proactive triggers (states/clock → announce, write a state, or ask a question and act on the answer).
     * The settings table stores `when`, `onResponse` and `actions` as JSON text; everything is parsed in
     * `getTriggerDefs()`, so a trigger written by a script may use the structured form directly.
     */
    triggers: (Omit<TriggerDef, 'when' | 'onResponse' | 'actions'> & {
        when: TriggerDef['when'] | string;
        onResponse?: TriggerDef['onResponse'] | string;
        actions?: TriggerDef['actions'] | string;
    })[];
    /** Default for a trigger's `rephrase`: have the LLM reword trigger texts before they are spoken. */
    triggerRephrase: boolean;
    /**
     * Named announcement targets: a group of rooms ("upstairs") or a person's own speakers ("Denis"), so
     * an announcement, a question or a trigger can address them by name. `members` is a comma-separated
     * list of satellite ids, room names or device names; `kind` is `group` (default) or `person` and only
     * tells the LLM whether the name is a place or a human.
     */
    announceTargets: { name: string; members: string; kind?: string }[];
    /**
     * Presence sources: the states that tell whether somebody is at home, named per person. Deliberately
     * pointed at by the user instead of auto-detected — presence sits in a different place in every
     * installation (the `residents` adapter, a phone ping, a router client state, a `0_userdata` flag) and
     * ioBroker has no standard device type for it. `kind` is `person` (default), `guest` or `pet`;
     * `homeValue` overrides which value means "at home" (empty = the usual forms, see `interpretHome`).
     */
    presence: { id: string; name?: string; kind?: string; homeValue?: string }[];
    /**
     * YouTube players (youtube-remote devices) the assistant may play on; the first row is the default.
     * `id` is the device (`youtube-remote.0.<device>`) or its `youtube` state, `power` an optional state that
     * switches the TV on (`switch.power`, e.g. `samsungtv.0.<tv>.control.power`) — checked before playing.
     * `room` sends a request from that room's satellite to this player; `delay` is the TV's boot time in
     * seconds between "power on" and the play command (default 8).
     */
    youtubePlayers: { name?: string; id: string; power?: string; room?: string; delay?: number | string }[];
    /**
     * Spotify players: a spotify-premium instance and optionally its Spotify Connect device (name or id; empty =
     * the device that is active at Spotify); the first row is the default, `room` takes the requests of that room.
     */
    musicPlayers: { name?: string; instance: string; device?: string; room?: string; satellite?: string }[];
    /**
     * Reword system notifications with the LLM before speaking them (default on). Their raw texts are
     * written for a log viewer, so this is where the feature earns its keep; `direct` severity always
     * skips it.
     */
    notifyRephrase: boolean;
    /**
     * Weather source: the state prefix of a selected weather adapter to answer weather questions from.
     * For Open-Meteo it includes the location device (e.g. `open-meteo-weather.0.Berlin`); for others it is
     * the instance (e.g. `weatherunderground.0`). Empty = no weather answering.
     */
    weatherInstance: string;
    /** State of a rain sensor (boolean, or an amount above 0) that answers "is it raining?"; "" = none. */
    rainSensor: string;
    /** fullcalendar instance for commands for later ("Licht in 2 Stunden aus"), e.g. "fullcalendar.0"; "" = none */
    calendarInstance: string;
    /** Speak an announcement on the origin satellite when a countdown timer expires. */
    timerAnnounce: boolean;
    /** Speak an announcement on the origin satellite when an alarm (fixed clock time) fires. */
    alarmAnnounce: boolean;
    /** Uploaded sound (file in the instance's `sounds/` storage) played before the timer announcement. '' = none. */
    timerSound: string;
    /** Uploaded sound played before the alarm announcement. '' = none. */
    alarmSound: string;
    /** How long a fired timer/alarm keeps ringing (looping its sound) until stopped. 0 = play once. */
    ringSeconds: number;
    /** Tier-1a: use an on-demand-installed local LLM (node-llama-cpp) between NLU and the cloud LLM. */
    useLocalLlm: boolean;
    /** Legacy: direct URL of the GGUF model; used only while `localLlmModel` is empty ('' → Qwen2.5-1.5B). */
    localLlmModelUrl: string;
    /** File name of the active local model in `localLlmModelDir` (chosen in the "Local models" tab). */
    localLlmModel: string;
    /** Absolute directory of the local models; '' = `<instance data dir>/models`. */
    localLlmModelDir: string;
    /** Ask the local LLM before the cloud LLM; otherwise it only answers when the cloud fails. */
    localLlmFirst: boolean;
    /** Seconds after which a local LLM answer is aborted and the next tier takes over. */
    localLlmTimeoutSec: number;
    /** Hours of conversation history the admin chat shows (journal); 0 = do not record. */
    journalHours: number;

    // ── Voice / satellites (V1: cloud STT/TTS via OpenAI) ───────────────────────
    /** Start the UDP voice server for satellites (Hannah-compatible protocol). */
    voiceEnabled: boolean;
    /** Run the UDP voice server (for ESP/Hannah satellites). ioBroker-native satellites don't need it. */
    udpServerEnabled: boolean;
    /**
     * UDP port the voice server binds to (satellites send audio/control here). Named `port` so the
     * admin's "port in use" check picks it up.
     */
    port: number;
    /**
     * Interface the voice server binds to ('0.0.0.0' = all interfaces, or a specific host IP). Named
     * `bind` for the same admin convention.
     */
    bind: string;
    /** Also expose a Wyoming TCP endpoint (HA Voice PE / wyoming-satellite / ESPHome voice). */
    wyomingEnabled: boolean;
    /** TCP port for the Wyoming endpoint (default 10700). */
    wyomingPort: number;
    /**
     * Connect out to ESPHome voice satellites (ThirdReality Voice & Music Assistant, HA Voice PE,
     * linux-voice-assistant). Unlike the other transports the adapter is the *client* here: the device
     * listens on TCP 6053 and we dial it.
     */
    esphomeEnabled: boolean;
    /**
     * The satellites to connect to. `port` empty → 6053, `password` only if the device has one set, `speechLevel`
     * = lowest RMS that counts as speech (empty → 250; lower for quiet microphones such as a phone).
     */
    esphomeDevices: {
        /** false = switched off: not connected until switched on again, its satellite objects stay. Missing = on. */
        enabled?: boolean;
        ip: string;
        port?: number;
        password?: string;
        encryptionKey?: string;
        room?: string;
        speechLevel?: number;
    }[];
    /**
     * Per wake word of the ESPHome satellites (`lib/voice/wakeWordLanguage.ts`): the language of speech recognition ('' =
     * the voice language) and the purpose ('' = house and questions, `chat` = free questions only).
     */
    wakeWordLanguages: { wakeWord: string; language?: string; purpose?: '' | 'chat' }[];
    /** System prompt of the wake words for free questions only; '' = the built-in one (`main.freeTalkPrompt`). */
    freeTalkPrompt?: string;
    /**
     * Port of the small HTTP server that serves spoken replies to those devices — they fetch the audio
     * by URL instead of receiving it over their API socket.
     */
    esphomeMediaPort: number;
    /** Host/IP the devices should fetch that audio from ('' → the local address of each device socket). */
    esphomeMediaHost: string;
    /** Silence in ms that ends an utterance; these devices have no VAD of their own ('' → 900). */
    esphomeSilenceMs: number;
    /**
     * Keep recordings that never became a request (dropped as silence, or empty speech recognition) as WAV + JSON
     * in the file storage (`<instance>/captures/`, newest 50) — for diagnosing false wakes and quiet microphones.
     */
    esphomeSaveCaptures: boolean;
    /**
     * An ESPHome satellite that stays offline is looked up by its MAC (mDNS); answers it under another address, its
     * row gets that address and the instance restarts. Default on.
     */
    esphomeFollowAddress: boolean;
    /** Global voice language (ISO-639-1, '' = adapter/system language). Drives STT hint + TTS. */
    voiceLanguage: string;
    /** Dedicated OpenAI key for STT/TTS; empty → reuse the main key when provider === 'openai'. */
    voiceApiKey: string;
    /** OpenAI TTS voice id (alloy/echo/fable/onyx/nova/shimmer). */
    ttsVoice: string;
    /** OpenAI STT model ('' → 'whisper-1'; e.g. 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe'). */
    sttModel: string;
    /** OpenAI-compatible transcription server for the `openai` STT provider ('' = OpenAI), e.g. http://host:8000/v1. */
    sttBaseUrl: string;
    /** API key of that server (encrypted; '' = none needed). The OpenAI key is never sent there. */
    sttServerKey: string;
    /** OpenAI TTS model ('' → 'tts-1'; e.g. 'gpt-4o-mini-tts', 'tts-1-hd'). */
    ttsModel: string;

    /** Speech provider for recognition / synthesis (independently selectable). Vosk/Piper run locally. */
    sttProvider: 'openai' | 'openrouter' | 'azure' | 'aws' | 'vosk' | 'parakeet';
    /** Instance of ioBroker.voice for the STT provider `parakeet` and the TTS provider `voice`, e.g. 'voice.0'. */
    parakeetInstance: string;
    ttsProvider: 'openai' | 'openrouter' | 'azure' | 'aws' | 'piper' | 'voice';
    /**
     * OpenRouter speech: key (empty → the key of the LLM, if that is OpenRouter), models ('' → defaults of
     * voice/openrouter.ts) and voice (depends on the model; '' → the model's first voice for the language).
     */
    openrouterSpeechKey: string;
    openrouterSttModel: string;
    openrouterTtsModel: string;
    openrouterVoice: string;
    /** Azure Speech subscription key + region (used when a provider is 'azure'). */
    azureSpeechKey: string;
    azureSpeechRegion: string;
    /** Azure TTS voice name, e.g. 'de-DE-KatjaNeural' ('' → pick by language). */
    azureVoice: string;
    /** AWS credentials + region (used when a provider is 'aws'). */
    awsAccessKeyId: string;
    awsSecretAccessKey: string;
    awsRegion: string;
    /** AWS Polly voice id, e.g. 'Vicki' ('' → default per language). */
    awsVoice: string;

    /** Local Vosk model name/dir ('' → small default per language, auto-downloaded). */
    voskModel: string;
    /** Local Piper voice name, e.g. 'de_DE-thorsten-medium' ('' → default per language). */
    piperVoice: string;
    /** Voice of ioBroker.voice, e.g. 'supertonic:M2' or 'de_DE-thorsten-low' ('' → 'supertonic:F1'). */
    voiceAdapterVoice: string;
    /**
     * Voice of the TTS provider per answer language, e.g. ru → ru_RU-dmitri-medium; empty = the voice above. `gender`
     * ('female' | 'male' | '') is how the assistant speaks of itself in that language («я сделала»).
     */
    ttsVoices?: { language: string; voice: string; model?: string; gender?: string; stt?: string }[];

    /**
     * Where the speech credentials come from:
     *  - 'manual':  the encrypted key/region fields above
     *  - 'manager': the central credential store, picked via the *CredentialId fields below
     */
    voiceCredentialType: 'manual' | 'manager';
    /** Store credential id (type 'ai') for OpenAI speech (manager mode). values: { key }. */
    voiceCredentialId: string;
    /** Store credential id (type 'azure') for Azure speech (manager mode). values: { key, region }. */
    azureCredentialId: string;
    /** Store credential id (type 'aws') for AWS speech (manager mode). values: { accessKeyId, secretAccessKey, region }. */
    awsCredentialId: string;
    /** Store credential id (type 'ai') for OpenRouter speech (manager mode). values: { key }. */
    openrouterCredentialId: string;
}
