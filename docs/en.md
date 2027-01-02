# ioBroker.assistant — User Guide

A voice and text **assistant for ioBroker**. It answers free questions **and** questions about your
**ioBroker states, devices and weather**, and it can **control devices** — driven by a Large Language
Model (LLM) with tool-calling over the native ioBroker API. No rule trees, no virtual-device tree to
maintain.

Optionally it works with **satellites** (microphone + speaker boxes in each room) for hands-free voice.

---

## 1. What can it do?

- **Answer questions** — general knowledge and about your home: *"Is a window still open?"*, *"How warm
  is it in the living room?"*, *"How much did the heating pump consume today?"*
- **Answer by category, offline** — *"How is the air in here?"*, *"How warm is it everywhere?"*,
  *"How bright is it?"* are answered from every sensor of that kind, without naming a device and
  without the cloud.
- **Control devices** — *"Turn off the living-room light"*, *"Set the blinds to 50 %"*, *"Make the
  kitchen warm white"*.
- **Text or voice** — write to a state / use the built-in test chat, or talk to a satellite.
- **Weather** — answers weather questions from a **weather adapter you already run** (see §4), with no
  extra service and no extra API key.
- **Runs cheap and private where possible** — a tiered pipeline tries a fast **offline rule engine**,
  then optionally a **small local LLM**, and only escalates to the **cloud LLM** when needed.
- **Timers and alarms** — *"set a timer for 10 minutes"*, *"wake me at 6:30 on weekdays"*; they ring
  with a sound of your choice and are silenced by saying *"stop"* (§11).
- **Routines and proactive triggers** — one phrase runs several actions (*"good night"*), and the
  assistant starts by itself: it says something, switches something, or **asks you** and acts on
  your answer (§10).
- **Announcements and system notifications** — to a room, a group or one person's speakers;
  ioBroker notifications are reworded into a speakable sentence, and Do-Not-Disturb is respected
  (§9).
- **It knows who is at home** and **remembers what you tell it** — presence from the states you
  already have, plus a long-term memory you can read and edit (§4, §11).
- **Fine-grained permissions** — decide what the assistant may read/write, down to **per-device** access.

---

## 2. How it works (concept)

### The tiered answer pipeline

Every request runs through up to three tiers, stopping at the first that can answer. The first tab of the
settings, **Flow**, shows this chain as a diagram — sources → speech recognition → local decision → local LLM →
cloud → speech output — with what is set up right now (provider, reserve, voice, language, and how long speech
recognition and output took in the journal); a click on a step opens its settings.

1. **Rule-based NLU (offline, instant)** — recognises simple commands (on/off, dimming, colour, status)
   in **German, English and Russian**, including **several commands in one sentence**: *"Turn the light on
   and set the blind to 30 %"* — and one verb for several devices: *"Turn the light and the lamp on"*
   (separated by *and / then*, a comma or a semicolon). No model, no cloud. Toggle: *Answer simple commands
   locally*. Instead of the built-in rules, the adapter **smart-text2command** can understand the device
   commands (*Device commands understood by*, see below).
2. **Local LLM (optional)** — a small model (via `node-llama-cpp`) installed on demand, for general
   questions. It escalates to the cloud when it needs live device data. Toggle: *Use a local LLM*.
   With a cloud provider it is the **fallback**: it answers when the cloud fails (offline, quota, outage).
   *Ask the local model first* puts it before the cloud instead — that saves cloud calls, but on a
   Raspberry Pi a small model needs 10–25 seconds per question, often only to hand it on. It is stopped
   after *Local model timeout* and leaves one CPU core free for ioBroker.
3. **Cloud LLM (tool-calling)** — the full assistant. It gets a compact list of your devices in its prompt
   and calls tools (read states, set states, history, logs …) over the native ioBroker API.

**Scripts always go to the cloud.** When a sentence contains *script*, *Skript* or *Скрипт* (also German
compounds such as *Lichtskript*, *скрипте*, *JavaScript*, *Blockly*), routines, rule engine and local LLM are
skipped — they would read the details as a command of their own (*"write a script that switches the kitchen
light every hour"* was answered with the time). When the cloud model asks back (*"Which light?"*), the reply
within 2 minutes goes to the cloud as well. Without a cloud provider this does not apply.

### Providers

One active LLM provider: **OpenAI, Anthropic (Claude), Google Gemini, DeepSeek, OpenRouter**, or any
**OpenAI-compatible** endpoint (e.g. Groq, a local server) via a custom base URL. For a local server
the API key and the model may stay empty: the model is then taken from the server's model list.

**System-wide AI settings (admin)** — the default for new instances — takes provider, model and API key from
the system settings of admin (tab "AI", admin 8.3.5 and newer), where they are set up once for all adapters. A
change there restarts the instance. An instance that has a provider but no key of its own uses them as well.
The maximum answer length stays the one of this adapter.

**None (local only)** runs without any cloud LLM. Then only the local tiers answer — routines, the
rule-based commands, timers and alarms, and the local model if enabled; everything else gets a short
"I didn't understand that".

**Adapter pi-agent** hands everything the local tiers cannot answer to an instance of the adapter
[pi-agent](https://github.com/sadam6752-tech/ioBroker.pi-agent) instead of running an own tool loop. pi-agent
stores every model and tool call before it runs (a request interrupted by a restart continues, a write is never
repeated), has its own write permissions with confirmations, and can take the system-wide AI settings of admin
(System settings, tab "AI"). Model and key are set up there, not here. Every request source (satellite, chat,
Telegram user) gets a conversation of its own in pi-agent; style, follow-up marker, memory and device list go
along as its instructions, time, weather and presence in front of each question. The tools of this adapter
(timers, memory, announcements, YouTube) are not available to pi-agent — timers and alarms are still handled by
the rule-based commands; music and YouTube on the players of their tables are understood without a model, even with
"Answer simple commands locally" switched off. Separate conversations need pi-agent with `conversation` support in `ask` (newer than
0.3.0); older versions answer everything in one conversation. If pi-agent is not running or fails, the local
model answers, if enabled. A request from a satellite also carries `satellite` (its id under
`assistant.0.satellites.*`) and `tts` (the full id of its `tts` state): pi-agent can keep them with a reminder or a
background task and speak there later by writing the text to that state. Chat and Telegram requests carry neither.
Without pi-agent yet, **Install pi-agent** next to the instance field installs it on the host of this instance
(from the repository the system uses, else the newest version from npm), creates an instance and selects it; then
save the settings. It takes a few minutes, the log shows the steps.

### Satellites (voice)

A **satellite** is a microphone + speaker in a room. The **wake word** ("Hey Jarvis" …) is detected
**on the satellite**; it then records your sentence, the assistant turns it into text (STT), answers, and
speaks the reply back (TTS). Speech recognition and synthesis run **centrally in the assistant** — the
satellites stay simple. See §7.

---

## 3. What you need

**Minimum (text assistant):**

- An **ioBroker** installation with a recent Admin and js-controller (≥ 7.2 recommended, needed for the
  central credential store).
- **One** of:
  - an **API key** for an LLM provider (OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter, or a custom endpoint)
    — here or once in the system-wide AI settings of admin —, **or**
  - enough CPU/RAM to run the **local LLM** (small models recommended on Raspberry Pi / arm64).

**Additionally for voice / satellites:**

- A **speech provider**: OpenAI, OpenRouter, Azure or AWS (cloud), **or** local **Vosk** or the adapter
  **ai-parakeet** (STT) + **Piper** (TTS) — no cloud.
- One or more **satellite devices** with a microphone and speaker (e.g. a Raspberry Pi with a USB
  speakerphone). **ffmpeg** is required on the satellite host (Windows and Linux).
- **Node.js ≥ 22** on the satellite device.

---

## 4. Installation & basic setup (text)

1. Install the **ioBroker.assistant** adapter from the ioBroker admin and create an instance.
2. Open the instance settings → **AI** tab:
   - **Provider** — *System-wide AI settings (admin)* if provider and key are set up in the system settings
     of admin (tab "AI"); nothing else is needed then. Otherwise pick your LLM provider.
   - **Credential mode** — *Store key in adapter* (simplest) or *Central credential store* (js-controller
     ≥ 7.2; the adapter only stores the credential id, the key stays in the store).
   - **API key** (or select the credential).
   - Click **Test connection**. On success, pick a **Model** (the dropdown loads the provider's models;
     you can also type a model id).
3. *(Optional)* enable **Answer simple commands locally** (offline rule engine, tab **Commands**) and/or
   **Use a local LLM** (tab **Local models**: click **Install local model** — downloads engine + model; watch
   the progress; see below).
4. Set **Access / permissions** on the tab **Devices** (see §6) and save.

### Local models

The tab **Local models** keeps several GGUF models side by side:

- **Active model**: the model the instance loads. Saving restarts the instance; switching is not done at
  runtime. **Use** in the table puts a model into this field.
- **Model folder**: absolute path, e.g. on an SSD; empty = `<data folder of the instance>/models`. The
  button next to the field browses the folders on the disk of the host the instance runs on (Admin 8.3.11
  and a js-controller that can list folders for it; otherwise type the path). The table lists the folder
  from the form at once, before saving. Models in an old folder are not moved.
- **Table**: size of each model, sum and free disk space; statistics per model (asked / answered /
  handed over, failures = timeouts and errors, tokens per second, time to the first token, answer time,
  load time, last use). Statistics survive restarts and can be reset per model. The active and the loaded
  model cannot be deleted.
- **Add a model**: presets with description, parameters, size and the languages the authors name (a
  warning if the assistant's language is not among them), or an own link to a `.gguf` file (Hugging Face
  page links and `hf:org/repo/file.gguf` work). The free space is checked first; a file that is not a
  GGUF model (e.g. an HTML error page) is thrown away. Downloads can run in parallel and be cancelled.
- **Benchmark** (button at the loaded model): asks the model test questions in the assistant's language
  and in English. Questions about the home must be handed over (the local model has no tools),
  general questions answered with the right fact. The result (correct, missed and needless hand-overs,
  wrong answers, tokens/s) is stored with the model; click it for every question and answer. These
  are the real numbers of this host: published benchmarks say nothing about this role.

The speed class of a preset is an estimate from its size, not a measurement. Very small models tend to
"confirm" a switch command they cannot carry out ("Okay, the light is on"). The benchmark shows that as a
missed hand-over.

### Using it as text

- Write your question into the state **`assistant.0.text.request`** → the answer appears in
  **`assistant.0.text.response`**. The origin is recorded in `text.querySource`.
- Or from a script: `sendTo('assistant.0', 'ask', { text: 'Is a window open?' }, cb)`.
- Or use the **Test chat** tab in the adapter settings (works while the instance is running).
- Or via **Telegram**: select the assistant instance in the telegram adapter. Text messages and **voice
  messages** then go to the assistant; the answer comes back to the same chat, for a voice message with the
  recognized text in front (🎤 …). Voice messages need voice enabled with a speech recognition engine on the
  Voice tab, and **ffmpeg** on the ioBroker host (Telegram sends OGG/Opus). This needs a telegram version
  that forwards voice messages.
- A script can send a recording instead of text: `sendTo('assistant.0', 'ask', { audio: <base64>,
  format: 'ogg', source: 'script' }, cb)` → `{ answer, heard }` (`heard` = the recognized text). `wav` and
  `pcm` (16-bit mono, `sampleRate`) need no ffmpeg, everything else (ogg, mp3, m4a …) does.
- Only the text of a recording, without an answer: `sendTo('assistant.0', 'transcribe', { audio: <base64>,
  format: 'webm', language: 'de' }, cb)` → `{ text }`, with the speech recognition of the Voice tab. The admin
  adapter uses it when Mio of the health page listens with the speech recognition of the assistant.
- A **free question** without anything of the house: `sendTo('assistant.0', 'ask', { text, purpose: 'chat' }, cb)`
  — like a wake word for free questions (§6): no routines and commands, the cloud model without the device list
  and its tools, in a conversation of its own. The summary of Mio on the health page of admin asks this way.
- A **question on its own**: `sendTo('assistant.0', 'ask', { text, once: true }, cb)` — answered without the earlier
  turns of its conversation, and kept for no later one; pi-agent starts its conversation anew (if it knows `once`).
  The summary of Mio asks this way too: with the earlier summaries in the history, a model repeated them and then
  wrote garbled text.
- A text of **more than 40 words** is no command: routines, the rules and smart-text2command are skipped, the
  cloud tier answers it (a prompt of another adapter mentioning "Seite 21_Alarm" would otherwise set an alarm).
- **Photos** from Telegram go to the cloud model with their caption as the question (without one: "What is in
  this picture?"); an album is one question. A script sends pictures the same way: `sendTo('assistant.0', 'ask',
  { text, images: [{ data: <base64>, mimeType: 'image/jpeg' }] }, cb)` — JPEG, PNG, GIF or WebP, at most 4, each
  under 3.75 MB. Rules, routines and the local model are skipped (they cannot see), so it needs a cloud provider
  whose model takes pictures (or pi-agent with picture support); without one the answer says so. Later turns of
  the conversation only know that there was a picture, they do not get it again.
- **Videos** are never sent as content: Telegram stores them and `ask` only gets where -
  `video: { url, mimeType, durationSec, size }` with an `iobdisk://` URL (on the disk of Telegram's host,
  js-controller 8.0+, readable from any host), or `video: { adapter, path, ... }` of the file storage with an
  older js-controller. The assistant does not look at videos yet — a video
  without a question gets a short answer saying so, with a question the model is told about it.

The chat shows every request live — also those from satellites, Telegram and scripts. **Click a question
or an answer** to open its details for debugging: speech recognition (recording length, duration,
levels), which tier answered and why the earlier ones did not (e.g. which part of a command could not
run locally), the full prompt and every round of the language model with token counts, all tool calls
with complete arguments and results, the states read and written, and speech synthesis — as a timeline,
and as JSON to copy or download. Details are kept for the latest 200 requests.

**Dialog** (the button with the speaking head left of the input field): the microphone of the browser stays
open, and everything you say becomes a question — without a wake word and without a click, until you press the
button again. The browser notices when you stop talking (a pause of about a second, longer after a longer
request), the recording goes to the assistant and is recognized by the speech recognition of the Voice tab, the
answer is read aloud with the voice of the satellites (the browser's voice if there is no speech output), and
then it listens again. While it thinks and speaks it does not listen, so it does not answer itself. The answers
are kept as short as for a satellite. It needs voice enabled with a speech recognition engine, and the admin
over https or on localhost (browsers allow the microphone only there). Every utterance goes to the speech
recognition — with a cloud engine also a cough or a conversation in the room; a recording without recognizable
text is dropped silently.

### Weather

Weather questions (*"What's the weather like?"*, *"Will it rain tomorrow?"*) are answered from a weather
adapter you already run — no extra service, no extra API key:

1. Install and start a weather adapter (Open-Meteo, Weather Underground, OpenWeatherMap, Bright Sky/DWD,
   Pirate Weather, AccuWeather, DasWetter, Yr) and let it fetch data once.
2. Instance settings → **Weather source**: the dropdown lists the installed weather instances (Open-Meteo
   and DasWetter list each location separately). Pick one and save.

From then on the LLM gets the current conditions plus today/tomorrow injected into the context of **every**
request (cached for 5 minutes) and answers straight from it; for days further out it additionally calls the
`get_weather` tool. From a script: `sendTo('assistant.0', 'getWeather', { when: 'week' }, cb)`.
Other weather adapters can be selected too — they are then read best-effort as raw data.

If you have a **rain sensor** of your own, enter its state next to the weather source. *"Is it raining?"* is then
answered from the sensor ("Yes, it is raining."), also without a weather adapter, and the LLM gets to know it as
well. Questions about later (*"Will it rain?"*, *"Is it raining tomorrow?"*) stay with the weather adapter.

---

### Who is at home

Tell the assistant which states say whether somebody is at home — one row per person in the **Presence**
table on the Services tab. Any state works, because presence sits in a different place in every house:

| Column | Meaning |
|---|---|
| **State id** | e.g. `residents.0.denis.presence`, `ping.0.phone-denis.alive`, `0_userdata.0.anna_home`. |
| **Name** | How the assistant refers to the person (defaults to the last part of the state id). |
| **Kind** | `person` (default), `guest`, or `pet` — a pet never makes the house count as occupied. |
| **Home value** | Leave empty for the usual forms (`true`, `1`, `home`, `anwesend`), or enter the exact value that means at home. |

A value that is none of the known forms leaves that person's presence **unknown** rather than "away" — the
assistant will not claim somebody is out when it cannot tell.

What it is used for:

- **The assistant knows who is around.** It can answer "Who is at home?" or "Is Anna here?", and it has
  the information at hand when a request depends on it ("switch off everything"). The line goes into every
  question, so it is never stale.
- **Announcements to an empty house can be held back** — opt in per announcement:
  `sendTo('assistant.0', 'notify', { text: 'The washing machine is done', onlyWhenHome: true })`. With no
  presence configured nothing is ever held back.
- **Triggers** can use it like any other state, which is also how you greet somebody:

```json
{ "state": "assistant.0.presence.anyoneHome", "value": true }
```

…with `Say: Welcome home!`, or per person on their own presence state. Add
`"also": { "state": "assistant.0.presence.anyoneHome", "value": true }` to a trigger that should only run
while somebody is there.

States: **`presence.anyoneHome`** (somebody human is in), **`presence.count`**, **`presence.list`** (JSON
per person), **`presence.lastArrival`** / **`presence.lastDeparture`** (who it was).

---

### YouTube on the TV

With the [youtube-remote](https://github.com/ioBroker/ioBroker.youtube-remote) adapter the assistant plays
YouTube on your TV: *"play the channel Sailing OceanAir"*, *"spiele das Video … im Schlafzimmer ab"*,
*"pause YouTube"*, *"what is playing on the TV?"*. Fill the **YouTube players** table on the Services tab:

| Column | Example |
|---|---|
| **Name** | `TV` — how you call it |
| **Player** | `youtube-remote.0` — the instance; it finds its paired TV itself, also after pairing again (several TVs in one instance: pick one of them in the list) |
| **TV power** | `samsungtv.0.samsung-the-frame-55.control.power` — optional |
| **Room** | `Living room` — a request from a satellite in this room goes to this player |
| **Start delay** | `8` — seconds the TV needs after power-on before YouTube takes a command |

The **first row is the default** when you name no player (and the request does not come from a room that has
one). Then the assistant:

1. **searches YouTube** for the channel, video or playlist. If you do not say which ("play Sailing Ocean Air on
   YouTube"), a channel of that name wins — spelled as the speech recognition heard it, a letter off does not
   matter —, otherwise videos are searched. The search needs no API key, it uses the same interface
   as the YouTube web page. A channel plays its newest uploads.
2. **checks the TV**: if the power state is off, it switches it on, answers right away ("switching the TV
   on, then …") and starts playing once the TV reports on plus the start delay — sent a second time if the
   freshly booted app missed the first.
3. **plays** by writing the found id to the player's `youtube` state and waits until youtube-remote confirms.

A power state that is a **button** (a toggle key) is never pressed — it would switch a running TV off; use a
state with role `switch.power` that reports whether the TV is on. Simple phrasings ("spiele den Kanal X
(auf dem Fernseher) ab", "play the channel X", "включи канал X") are understood without the LLM; everything
else (pause, skip, volume, status, "the other one") goes through the LLM tools `play_youtube` and
`youtube_player`. Needs **Allow writing states**.

**Music clips on the TV:** *"play the clip Bohemian Rhapsody by Queen"*, *"play the music video Thriller by
Michael Jackson in the living room"*, *"spiel den Clip … von …"*, *"включи клип …"* — a clip (also music video,
Musikvideo, Videoclip, клип) is searched on YouTube as the video "title artist" and plays on a TV of the YouTube
table. A song or album that names a TV (*"play the song Yesterday on the TV"*, *"… on YouTube"*) takes the same way
(album = playlist); without a Spotify player (next section) every song does.

### Music from Spotify

With the [spotify-premium](https://github.com/iobroker-community-adapters/ioBroker.spotify-premium) adapter the
assistant plays music on a **Spotify Connect device** (phone, computer, Echo, Sonos, TV, spotifyd, …): *"play
Bohemian Rhapsody by Queen"*, *"play the album A Night at the Opera in the kitchen"*, *"play my playlist Party"*,
*"play some music by Queen"*, *"spiel das Lied Yesterday von den Beatles"*, *"включи песню Группа крови группы
Кино"*. Spotify gives no audio file: the device plays, the assistant only searches and sends the command. The login
at Spotify stays in spotify-premium — it needs version 3.3.0 or newer (the messages `search`, `play`); an older one
is reported as "too old". Fill the **Music players** table on the Services tab:

| Column | Example |
|---|---|
| **Name** | `Kitchen` — how you call it |
| **Instance** | `spotify-premium.0`, or an adapter with the shared commands `media.getPlayers`, `media.search` and `media.play` (see "Commands of other adapters") |
| **Device** | `Echo Kitchen` — name of the Connect device, or the player of the other adapter; the list shows the devices that are online now. Empty = the device that plays at Spotify right now |
| **Room** | `Kitchen` — a request from a satellite in this room goes to this player |
| **Satellite** | the satellite that is this player (a speaker with a microphone) or plays through it |

**Without a named player the device you speak to plays**: the row of its satellite, else a player named like the
satellite, else the player in its room. If there is none, the assistant says so and names the players instead of
starting the music in another room. From the chat or Telegram the first row plays. The assistant searches like
this:

- **title by artist** — first with Spotify's field filters (`track:… artist:…`), if that finds nothing (speech
  recognition often hears names a bit differently) as free text; the hit with matching title and artist wins,
  else Spotify's first.
- **playlist** — your own playlists first, then the catalog.
- **"… on Spotify"** without a kind word — an artist, playlist, album or track of that name.
- **"play the Piano Guys"** without a kind word — the same search, but it plays only an artist, playlist, album or
  track named like it; otherwise the sentence goes on to the LLM ("play with the dog").

If a named device sleeps (Spotify answers 404), spotify-premium transfers the playback to it and tries once more.
A sentence needs "play"/"spiel" or a kind word (song, track, album, band, artist, playlist, music); "включи
Queen" without a kind word goes to the device commands and the LLM. If the sentence names a TV or
"YouTube", the song plays through YouTube (see above). Pause, skip, volume and "what is playing?" go through the LLM
tool `music_player`, playing through `play_music`; scripts use
`sendTo('assistant.0', 'playMusic', {query, artist, kind, player})`. Needs **Allow writing states**.

### Commands of other adapters ("Ruf … an", "Zeige … auf …", "Schick mir ein Bild …")

Adapters that answer the message `help` and mark their commands with the shared catalog (`HELP.md` in this
repository) work without any setting here. A few seconds after the start, and again every 9 minutes, the assistant asks
every running instance with `common.supportedMessages.help` for its commands; the message `getStandards` shows what it
found (`{refresh: true}` asks again at once). Understood without a model:

| Said | Family | Example adapters |
| --- | --- | --- |
| "Ruf Anna an", "call the kitchen", "позвони Анне" | `phone.call` | asterisk-docker |
| "Schick mir ein Bild der Haustür", "send Anna a photo of the drive" | `camera.snapshot` → `message.send` | cameras, frigate → telegram |
| "Zeige die Einfahrt auf dem Fernseher", "zeige die Ansicht Wetter", "zeige den Text Essen ist fertig auf …" | `screen.show` | aura, satellite-display |
| "Spiel Queen im Wohnzimmer" on a player of another adapter | `media.getPlayers`, `media.search`, `media.play` | music-assistant |

Only names the adapters list are taken (cameras of `camera.getCameras`, screens of `screen.getScreens`, recipients of
`message.getRecipients`, players of `media.getPlayers`); a sentence whose names fit nothing goes on to the next step.
"Mir" is the chat the request came from (Telegram), otherwise the default recipient of the messenger. Without a named
screen the one in the room of the satellite is used; "zeig mir die Haustür" in a Telegram chat sends the picture into the
chat. Showing something and playing music need "Allow control". The trace of a request shows every message to another
adapter as the step "Adapter command".

### Routines (a phrase that does several things)

Like a routine of Alexa: a phrase, a list of actions, one reply. On the Commands tab, under **Routines**, click
**Add routine**:

- **When I say**: the phrases, separated by commas (`good night, I am going to bed`).
- **Then**: any number of actions, run one after the other:
  - **Set a state**: choose the state and enter the value. The field follows the state: on/off, a list, a number with
    its limits and unit, or text. A state of your own (`0_userdata.0.…`) can start a script.
  - **Run a command**: a sentence that runs as if you had said it (`blinds to 30 %`, `what is the weather like?`),
    through every tier from the rules to the cloud model. A command starts no other routine.
  - **Say something**: a text, where the phrase was said or in another room.
- **Reply**: what the assistant says at the end. Empty: the answers of the commands, otherwise nothing. With "Confirm
  switch commands with a beep" a tone replaces the silence when everything worked.

The button **JSON** shows the same actions as text:
`[{"setState":{"id":"hm-rpc.0.ABC.1.STATE","value":false}},{"command":"close the blinds"},{"say":"Sleep well","room":"Bath"}]`.

Setting states and controlling devices needs "Allow writing states" on the Devices tab.

The phrase is found anywhere in the sentence ("could you do good night please"), and case, punctuation and
umlauts do not matter (`Büro` = `buero`). Only whole words count, so a routine on `light` is not triggered
by "light switch". If two routines match, the **longer** phrase wins.

Routines are checked **before** the offline rule engine and before the LLM. That is the point: in "Good
night, and the light off too" the rule engine would find "light" and do only that half, and the LLM would
cost a round-trip for a decision you already made. In JSON the actions have the same shape as a trigger's; only
`command` exists for routines alone.

---

### Commands for later (calendar)

*"Turn off the light in the living room in 2 hours"*, *"Rollo morgen um 7:30 auf 50 Prozent"*, *"выключи свет
через полчаса"* — a command with a delay or a clock time becomes **an event in the calendar** of the
**fullcalendar** adapter instead of running now. Pick the fullcalendar instance under **Calendar for commands
for later** on the Services tab. The event is then in the calendar (visible, editable, deletable there),
survives restarts, and the answer says when it happens: *"Okay, Licht (Wohnzimmer) will be turned off at
22:30."*

- Delay: *in 10 minutes, in an hour, in einer halben Stunde, nach 2 Stunden, через 2 часа, через час*.
- Clock time: *at 10 pm, um 22 Uhr, um 7:30, morgen um 7 Uhr, в 22:00, в 10 вечера*. A time already past
  today without a day means tomorrow.
- What is unclear the rule engine does **not** do — neither now nor later —, it goes to the AI: *"Licht um 7
  aus"* (7 o'clock?), *"every Monday at 7"*, *"light on and off again in 2 hours"*.
- Without a calendar instance such commands go to the AI.
- The cloud AI gets the tools `schedule_state`, `list_scheduled` and `cancel_scheduled` ("what is planned
  today?", "delete that event"). Planning follows the same rights as switching (**Allow writing states** and
  the device rights). pi-agent has no such tools, but can read the plan from the states
  `fullcalendar.0.events.today`/`.tomorrow`/`.next`.


### What the offline rule engine answers

Before any model is asked, a rule engine tries the request — instant, free and working without the
internet. It is worth knowing what it covers, because these are the sentences that will never cost you a
cloud call:

- **Switching and setting** — "turn the living-room light off", "set the blinds to 30 %", "make the
  kitchen warm white". Several commands in one sentence work too ("switch the light on and the blind to
  30 %"), including one verb for several devices ("switch the light and the lamp on").
- **Status** — "is the kitchen light on?", "how warm is it in the bedroom?"
- **Aggregates** — "which windows are open?" checks every window, optionally in one room.
- **By category, without naming a device** — "how is the air in here?", "how warm is it everywhere?",
  "how bright is it?", "how humid is it?". Every sensor of that kind answers; a room name filters them,
  "everywhere" removes the filter again. For air quality the number also gets a word ("good", "moderate"),
  because an IAQ of 85 means nothing read out loud.
- **Timers, alarms, time and date** — see §11.
- **Weather** — "how's the weather?", "will it rain tomorrow?", "how warm will it be the day after
  tomorrow?", read straight from the configured weather adapter; "is it raining?" from your rain sensor, if one is
  configured (§4). Other places ("weather in Berlin") and
  later days ("at the weekend") go to the LLM and its weather tool.
- **Volume of the speaker you are talking to** — "louder", "quieter", "volume 5" (a 1–10 scale),
  "volume 40 percent", "volume in the bedroom to 3". A named device wins here too: "TV louder" is about
  the TV.

Two rules decide what wins: a **named device** beats a category ("how warm is the radiator" is about that
thermostat), and a **routine** beats everything (see above). Anything the engine cannot resolve falls
through to the LLM, so you lose nothing by it being wrong.

#### Synonym dictionary

The engine matches your device and room names, which is a problem when nobody says them that way. The
**Synonym dictionary** table on the Commands tab rewrites what was said before matching: `TV` →
`Fernseher`, `couch light` → `Licht Wohnzimmer`. Leave the language column empty to apply a row to every
language. It applies to voice **and** text, so the chat and Telegram benefit from the same entries.

With **Remember the conversation** on, follow-ups work per source for a few minutes: "turn the light on" —
"and the kitchen too", "turn it back off". The thread is kept in memory only, one per channel (chat,
Telegram, each satellite).

#### Device commands by smart-text2command

The adapter [smart-text2command](https://github.com/oweitman/ioBroker.smart-text2command) understands commands
with a locally trained language model (NLP.js) instead of fixed rules: it learns your phrasing from examples, has
custom intents (a fixed reply, `sendTo`) and **asks back** when the room, the device or the value is unclear. On
the tab **Commands** (or the tab **Flow**) set *Device commands understood by* to **smart-text2command** and choose
the instance (a button installs it when there is none).

- **It decides with its own approvals.** A device is only switched when it is enabled there and the action is
  approved. The write settings of this adapter (*Allow controlling states*, the device list) do not apply to it —
  they still apply to the local and the cloud model.
- **What it does not understand goes on** (unclear intent, unknown room, a device it has not approved, several
  commands in one sentence) — to the local and the cloud model, as if it had not been asked.
- **Timers, alarms, the time, the weather and the volume** stay with the built-in rules. A sentence with a device
  command goes to smart-text2command as a whole, even when it also contains a timer.
- **Questions**: its question ("Which temperature? Living room or bedroom?") opens the microphone of the
  satellite; the next utterance of the same satellite or chat is the answer ("living room"). If it does not fit
  the question, it is handled as a new request. An open question lasts five minutes.
- It understands **German and English**. A request in another language goes straight on. It knows a device by every
  name of its translated `common.name` once it supports that (proposed together with Russian).
- With *Confirm switch commands with a beep*, it is a beep instead of the sentence here too.

The chat journal shows the stage as **smart-text2command** with the recognised intent; the details show its whole
answer.

---

## 5. Permissions & per-device access

Under **Access / permissions** you control what the assistant may do:

- **Object read access** — only devices/rooms/functions, or any object.
- **Allow writing states** (control devices), **allow object/file changes** (dangerous), reading **logs**,
  **history**, **files**, **system info**, writing **logs**.
- **Per-device ACL** (Devices tab) — a list of all detected devices (type + room). For each device you can
  allow/deny **read** and **write** individually. Locks default to write-denied; sensors/cameras are
  read-only. Buttons are hidden everywhere. You can also **rename** a device (multi-language) and
  auto-**translate** the name.

The permissions apply to **all** tiers (rule engine, local LLM, cloud LLM).

### Device names in several languages

A device can have a name in each language, e.g. `Stehlampe` in German and `Торшер` in Russian — for a household that
speaks two languages, or to present in German and speak Russian at home. The assistant then understands both and
answers with the name in the language of the request:

- "Schalte die Stehlampe ein" and "Включи торшер" switch the same lamp; the answer says "Stehlampe" or "Торшер".
- The language of the request is the language of its wake word (table **Language and purpose per wake word**) or, in
  the chat and in Telegram, the language the question is written in.
- The cloud model sees both names in the device list (`Торшер / Stehlampe`); the speech recognition gets the names in
  the language it listens in.
- The languages are the voice language, the system language and the languages of the wake word table.

To translate all names at once, use **Translate all names** on the tab **Devices**: choose the two languages, check
the proposals of the model (or of pi-agent) and save. The name goes into the device's own name (`smartName`) where it
has one, otherwise into the name of its channel or device, which then becomes a translated name
(`{"de": "Stehlampe", "ru": "Торшер"}`) — that one is also what the admin, the visualisation and smart-text2command
show. Devices that have a name in the target language already, or whose name is written in another script (a
Cyrillic name is no German one), are left out.

---

## 6. Voice — the satellite concept

Voice is optional and off by default. Turn on **Enable voice (STT/TTS)** on the **Voice** tab. This makes
speech recognition/synthesis available; **it does not open any network port**. Then choose:

- **Voice language** — used for STT and the spoken reply.
- **Speech-to-text provider** — OpenAI, OpenRouter, Azure, AWS, **Vosk** (local, offline) or **ai-parakeet**
  (local, offline, an adapter of its own).
- **Text-to-speech provider** — OpenAI, OpenRouter, Azure, AWS, **Piper** (local, offline) or **ioBroker.voice**
  (local, offline, an adapter of its own). ioBroker.voice speaks with **Supertonic 3**, which sounds more natural than
  Piper: `supertonic:F1` to `F5` (female) and `M1` to `M5` (male), each in 31 languages. It needs a version of
  ioBroker.voice with Supertonic 3 and a fast CPU (Raspberry Pi 5 or better) on the host of that instance; the model
  (139 MB) is downloaded on first use. Its Piper voices can be chosen too.
- Provider keys (separate from the LLM key; a *Speech credential mode* mirrors manual/manager). Voices and
  local models load into dropdowns.
- **Voice per answer language** — an answer in another language than the satellites listen in is spoken in its own
  language: the language pi-agent (0.10.1+) reports for the answer, otherwise what its letters tell (Cyrillic,
  Greek, Chinese …; Latin letters do not tell German from English). A voice set above for one language
  (`de_DE-thorsten-medium`, `de-DE-KatjaNeural`, Polly `Vicki`) is only used for that language; other languages
  get the provider's default voice, or the voice of their row in this table (e.g. `ru` → `ru_RU-dmitri-medium`).
  Piper loads the voices of the table at the start (~60 MB each). OpenAI voices speak every language.
  Piper voices come from the tag `v1.0.0` of rhasspy/piper-voices: on `main` several voices (German
  `thorsten`, French `siwis`, Spanish `sharvard`, Polish `darkman`, Portuguese `tugão`) are now in the format of
  Piper 1.5, which the bundled Piper cannot speak. A voice stored in that format is replaced at the next start; a
  voice that exists only in that format is reported in the log — choose another one.
  With OpenAI and OpenRouter a row can also name its own **TTS model**, which replaces the model set above for that
  language (e.g. `ru` → `elevenlabs/eleven-multilingual-v2`, the rest stays on `eleven-flash-v2.5`). A row with a
  model but no voice keeps the voice above for OpenAI; another OpenRouter model takes its first voice for the language,
  because the voices belong to the model. Azure, AWS and Piper have no model choice — there it is the voice alone.
  Voice and model are offered in drop-downs (the voices for the language and model of the row); ▶ at the end of a
  row speaks a test sentence in its language with exactly this row, also before saving.
  The column **Voice gender** (female/male) tells the assistant how to speak of itself in that language: a female
  Russian voice says "я сделала", a male one "я сделал". It applies to the cloud model and pi-agent (one line in the
  system prompt) and to the fixed Russian answers ("Сделала громче"). "Automatic" takes the gender from the voice list
  of Azure and AWS, or from the name of a known voice (OpenAI, Piper speakers like `thorsten`/`irina`, Gemini,
  ElevenLabs, HeyGen and Kokoro on OpenRouter); the log tells at the start what was found and where it is missing.
  Not known are e.g. Azure without a voice set for the language and Piper voices with several speakers — set the
  column there. Without a gender the fixed answers stay female as before. For the voice set above, a row with only
  language and gender is enough.
  The column **Speech recognition** picks the speech-to-text provider for the language of the row, because one model
  is rarely good in all of them: ioBroker.voice with Canary is fast and exact in Russian but garbles German, which
  Whisper gets right. The language is the one the satellite listens in, or the language of the wake word (table
  "Language and purpose per wake word"), so it is known before the recording. Each provider uses the instance, server, model and key
  set above (their fields appear as soon as a row uses the provider), and the fallback above applies to every row.
  "As above" (empty) keeps the speech-to-text provider above; without such a row nothing changes.
  A question in another language gets its answer in that language too: Cyrillic tells Russian, and English and
  German are told apart by their small words ("what time is it" on a German satellite → English answer and
  voice). This is what the built-in answers (time, devices, timers …) use; short commands like "Licht an" stay in
  the configured language.

**OpenRouter** gives one key for the speech models of many vendors: Whisper, Deepgram, ElevenLabs Scribe,
Voxtral for recognition; ElevenLabs, Gemini TTS, Microsoft MAI-Voice, Deepgram Aura, Kokoro and more for the
voice. The model fields list what OpenRouter offers (ids as `vendor/model`), and the voice field lists the
voices of the chosen model. Defaults: `openai/whisper-large-v3-turbo` and `elevenlabs/eleven-flash-v2.5`.
Without an OpenRouter key on the Voice tab, the key of the AI provider is used if that is OpenRouter (also
from the system-wide AI settings). Unlike OpenAI, OpenRouter ignores vocabulary hints, so device and room
names are not passed to recognition. MiniMax voices only come as mp3 and need **ffmpeg** on the ioBroker host.

**Own Whisper server** (local recognition, e.g. whisper-large-v3-turbo in a container next to ioBroker):
choose *OpenAI (Whisper)* as speech-to-text provider and enter the server under **Speech recognition server**,
e.g. `http://192.168.1.10:8000/v1`. Any server with the OpenAI endpoint `/v1/audio/transcriptions` works
(speaches/faster-whisper-server, LocalAI, vLLM; whisper.cpp's `whisper-server` only when started with
`--inference-path /v1/audio/transcriptions`). An address without a path gets `/v1`. Put the model into
**OpenAI STT model** as the server names it (speaches: `Systran/faster-whisper-large-v3-turbo`). No OpenAI key is
needed for it, and the OpenAI key is never sent there; if the server wants a key of its own, it goes into
**Key of the speech recognition server**. Vocabulary hints (room and device names) are passed as with OpenAI.

**ai-parakeet** (local recognition with NVIDIA Parakeet TDT 0.6B v3 on the CPU, 25 European languages that the
model detects itself): choose *ai-parakeet (local adapter)* as speech-to-text provider or fallback, and its
instance. Without one, **Install ai-parakeet** installs the adapter on the host of this instance and creates an
instance; on its first start it downloads the model (about 670 MB), and it then needs about 1.1 GB of memory. The
audio goes to it over the ioBroker message bus, so the instance may run on another host and needs no address or
key here. Room and device names go along as its prompt. If the instance is not running, the fallback engine takes
over. On a Raspberry Pi 5 a spoken command takes 0.5–1 s, and it recognises much better than Vosk.

**Test voice and recognition** (at the bottom of the Voice tab, with the settings as they are in the form —
also unsaved): *Speech output* speaks a test sentence in the browser and shows sample rate, length and
synthesis time (a voice too high or too low means a wrong sample rate). *Speech recognition* records the
browser microphone (only over https or on localhost), takes an audio file (wav, mp3, …; anything but wav needs
ffmpeg), or speaks the test sentence and recognizes it again — that tests both engines without a microphone.
The instance must be running.

### Kinds of satellites / transports

|                       | **ioBroker-native satellite** (recommended)        | **UDP satellite** (ESP / Hannah)              | **ESPHome satellite** (ThirdReality, HA Voice PE)                       |
|-----------------------|----------------------------------------------------|-----------------------------------------------|-------------------------------------------------------------------------|
| Adapter               | `ioBroker.assistant-satellite` on the device       | ESP firmware, or the same adapter in UDP mode | none — the device's stock firmware                                      |
| Transport             | Audio over the ioBroker **message bus** (`sendTo`) | Raw audio **UDP stream** (Hannah protocol)    | ESPHome native API over **TCP 6053**; the adapter dials the device      |
| Port on the assistant | **none**                                           | UDP port (enable *Run the UDP voice server*)  | none inbound — but an HTTP **media server** the device fetches replies from |
| STT/TTS               | central, in the assistant                          | central, in the assistant                     | central, in the assistant                                               |
| Best for              | Raspberry Pi / PC satellites                       | ESP32 devices, existing Hannah satellites     | ready-made voice speakers you do not want to flash                      |

- For **ioBroker-native** satellites you need nothing extra on the assistant beyond *Enable voice*.
- For **ESP/UDP** satellites, additionally enable **Run the UDP voice server** (opens the UDP port).
- For **ESPHome** satellites enable **Also drive ESPHome voice satellites** — see below.
- **Wyoming**: optionally enable the **Wyoming TCP endpoint** so `wyoming-satellite` and other
  Rhasspy-style clients can stream to the assistant (default port 10700). Note that ESPHome voice
  devices — **including the Home Assistant Voice PE** — do *not* speak Wyoming; use the ESPHome
  transport for those.

### ESPHome voice satellites (ThirdReality, HA Voice PE)

Ready-made voice speakers running the **ESPHome voice assistant** — the ThirdReality *Voice & Music
Assistant*, the *Home Assistant Voice PE*, or any box running `linux-voice-assistant` — work the other
way round from every other transport: they do not connect to a server, they **are** one, listening on
**TCP 6053**. So the adapter dials *them*, the way Home Assistant would.

Nothing has to be installed or flashed on the device and no ESPHome tooling is involved — "ESPHome
native API" is simply the protocol the stock firmware already speaks.

1. Enable **Also drive ESPHome voice satellites** on the Satellites tab.
2. Add one row per device: **address** (e.g. `192.168.1.195`), **port** (empty = 6053), **room**, and a
   **password** only if the device really has an API password set.
   If the device uses the encrypted API, also enter its **encryption key** — see below.
   Or let the adapter find them: **Search the network for ESPHome satellites** (below the table, the instance
   has to run) — see *Finding satellites*.
3. Save. The adapter connects, logs the device name and its active wake word, and the satellite shows up
   under `assistant.0.satellites.*` like any other.

**Finding satellites.** Every ESPHome device announces itself in the network (mDNS, `_esphomelib._tcp`), the
same way Home Assistant finds it. The search lists the devices that answer within about 5 seconds and asks each
one that is not in the table yet what it is — a short connection that subscribes to nothing, so it does not
disturb another client of the device. *Voice satellite* devices get an **Add** button that puts a row with
their address into the table; fill in the room and save. *No voice assistant* is an ESPHome device without one
(a light switch, a display). *Encrypted, key needed*: the device has an encryption key, so it cannot be asked
without it — add it and enter the key in the row. mDNS only reaches the own network segment: a device in
another VLAN (without an mDNS reflector) or an ioBroker in Docker without host networking finds nothing; enter
the address by hand then. With **Bind address** set, the search runs on that interface only.

**Address changes.** With **Follow address changes** (on by default) the adapter looks for a satellite by its
MAC address when it stays offline — 2 minutes after the start, then every 5 minutes. If the router gave it
another address, its row gets the new one (the log says *answers under … now (same MAC)*) and the instance
restarts. This needs a row with an IP address (a host name follows by itself) and a satellite that was connected
at least once, because that is where the MAC comes from.

**Switching a satellite off.** Untick **Active** in its row and save: the adapter no longer connects to the
device (it gets no requests and no announcements, its address is not followed) until it is ticked again. Its
states under `satellites.<id>` and its settings stay; the Satellites tab shows it greyed out as *switched off*.

Wake word, echo cancellation and playback stay on the device; the adapter does speech recognition, the
answer and speech synthesis. Announcements (`tts.text`, `satellites.<id>.tts`, timers, alarms) reach
these devices too.

**Encrypted devices.** An ESPHome device with encryption switched on (ESPHome's Noise protocol) is
refused without its key; the log then says *device uses the encrypted (noise) ESPHome API*. The key is the
44-character base64 string of the device's configuration:

```yaml
api:
  encryption:
    key: "…44 characters…"
```

For a self-built device it is in that YAML (or in the ESPHome dashboard under the device's *Show API
key*). Ready-made firmware such as TECHO5 on a converted Echo Dot shows it in its own setup or documentation.
Copy it into the column **Encryption key** of the device's row. Leave the API password empty: ESPHome removed
it in 2026.1; only an older firmware that has both a key and a password needs both columns. If the device
does not answer the encrypted handshake within 15 s, that is logged once as a warning and the adapter dials
again. A wrong key is logged once as a warning (*the device rejected the encryption key*); the adapter keeps
trying, so correcting the key and saving is enough. Leave the column empty for devices without encryption. The key and the
password are stored encrypted.

Two things work differently here:

- **The adapter decides when you stopped talking.** These devices stream until the server tells them to
  stop, so end-of-speech detection runs in the adapter. Tune **End of speech after (ms of silence)**
  (default 900) if replies cut you off or the assistant waits too long; after 2.5 seconds of speech half
  as much again is allowed, so a pause for thought does not end a longer request. Before the recording
  goes to speech recognition, the device's chirp or beep and the silence before and after the speech are
  cut off, and quiet speech is amplified (up to ×10). Speech has to reach the
  device's **Speech threshold** (column in the device table, empty = RMS 250). A device that reacts to
  the wake word but then hears nothing has a quieter microphone than that (a phone running a satellite
  app is typically below 200): lower the threshold for that row, e.g. to 100. The log says so when it
  drops an utterance that came close, and the debug line `captured … (peak RMS …, speech/silence gate …)`
  shows the levels. A sound only counts as speech once it has lasted about 200 ms — a click or a knock
  after a false wake is not sent to speech recognition (which tends to invent a sentence for it). If
  nobody starts speaking within 5 seconds of the wake word (8 seconds after a follow-up question), the
  microphone is closed again — a false wake no longer keeps it open for 12 seconds. If the device stops
  sending audio without ending the stream, the recording is closed after 2 seconds instead of keeping
  the satellite in "listening" for half a minute. To find out what set a satellite off, enable **Keep dropped recordings for diagnosis**:
  recordings dropped as silence or returned empty by the speech recognition are stored as WAV plus a JSON
  (reason, wake word, detector levels, RMS per 100 ms) under Admin → Files → `assistant.0/captures` — the
  newest 50. They contain audio from the room, so switch it off again afterwards. Without any recording,
  the request details in the Chat tab show the level profile (RMS per 100 ms), where speech started and
  why the recording ended — enough to see whether a request was cut off.
- **The spoken reply is fetched, not pushed.** The device plays a URL, so the adapter runs a small HTTP
  server (**Media server port**, default `8099`) serving each clip for a couple of minutes. It must be
  reachable **from the device**; the address is taken from each device connection automatically and only
  needs setting by hand behind NAT, Docker or a VLAN.

#### Dialog mode

"ioBroker, dialog mode on" — from then on the satellite listens again by itself after every answer, without the
wake word: just keep talking. "Dialog mode off" (or a bare "stop") switches back to normal. Also understood:
"conversation mode on", "exit dialogue mode", "Dialogmodus an", "включи режим диалога"; a question about it ("is
dialog mode on?") switches nothing.

- **Pauses are fine.** As long as nobody speaks the microphone stays open; a request may take up to 20 seconds.
- **Nothing understood** (a cough, the TV, an empty transcription): no answer, no error — the satellite just keeps
  listening. A command that is otherwise only confirmed with the confirmation tone plays the tone and then keeps
  listening.
- **It ends by itself** after 5 minutes without an understood request, when the device is stopped (stop button,
  wake word during the answer), when it goes offline or when the voice pipeline fails — and when the device does
  not listen again after an answer, e.g. because it stopped the answer itself (its stop word, a tap). The log then
  says how much of the answer was played.
- **The state `satellites.<id>.dialog`** shows the mode and switches it too (script, VIS): `true` on an idle
  satellite plays the confirmation tone and opens the microphone after it.
- The microphone is open all the time: everything in the room that is detected as speech goes to the speech
  recognition (costs with a cloud STT) and to the assistant as a request.
- ESPHome satellites only — there the answer opens the microphone via `continue_conversation`. The Chat tab has
  the dialog button for the same.

#### Wake words

The wake word runs **on the device**, but which of its built-in models listen can be set from here. Each
satellite gets two states:

| State | |
|---|---|
| `satellites.<id>.availableWakeWords` | read-only JSON: every model the firmware ships (plus uploaded ones, `custom: true`), with the spoken phrase, the languages it was trained on, and how many may listen at once |
| `satellites.<id>.wakeWords` | writable, comma-separated ids, e.g. `okay_nabu,hey_jarvis` |

Write the ids you want and the device switches over; the value is read back from the device, so what you
see is what it actually does. Unknown ids are dropped with a warning and a list longer than the device
allows is trimmed, rather than the whole write being silently ignored. The device stores the choice
itself, so it survives a restart of the adapter.

From a script:

```js
sendTo('assistant.0', 'getWakeWords', {}, r => log(JSON.stringify(r)));
sendTo('assistant.0', 'setWakeWords', { device: '3RSPK-…', wakeWords: ['okay_nabu'] });
```

A ThirdReality speaker ships nine models with `okay_nabu` active and two slots. Worth knowing before you
switch: **`okay_nabu` is the only one trained on anything but English** (en, nl, fr, de, it, es, sv), so
on a German setup the factory default is also the best choice.

#### Shipped wake words (one click)

The adapter comes with a few microWakeWord models (currently "ioBroker", "Hey Bro" and "Alisa", ru). In the
device settings they are listed below the wake-word chips under **Shipped with the adapter** (dashed, with an
upload icon). One click stores the model like an upload, offers it to every ESPHome satellite and **switches it
on at this device** — the device downloads it then. If an **older version of the same word** is active there
(e.g. "20261028 Iobroker" or "ioBroker"), the new one takes its place (same slot, same sensitivity). If every
slot holds another word, it is only added to the list and the dialog says to switch another one off first.

Models from a training run are named `YYYYMMDD-HHMMSS-<hash>-microwakeword-<word>.tflite`; in the device's list
they show up short as `YYMMDD_<word>`, e.g. `261103_iobroker` — you can see which version runs, and a new
version (new date) becomes a new entry. A model a device already downloaded keeps its old name there.

From a script: `listWakeWords` also returns `bundled: [{id, phrase, languages, size, installed}]`, and

```js
sendTo('assistant.0', 'installWakeWord', { id: '261103_iobroker_2ae6f3f7', satellite: 'Salon' }, r =>
    log(JSON.stringify(r)), // { ok, id, phrase, activated, replaced: [phrases], full } or { error }
);
```

`satellite` is the state id under `satellites.`; without it the word is only offered.

#### Uploading your own wake word

Besides the built-in models you can put your own **microWakeWord models** on the ESPHome satellites, e.g.
a "Hey Hannah" you trained yourself. In the device settings (gear button in the **Satellites** tab), click
**Upload own wake word** below the wake-word chips, pick the `.tflite` file (ideally together with its
`.json`), check the phrase and upload. The word then shows up on every ESPHome satellite as a chip with a
person icon. Only when you **activate** it there does the device download the model from the media server
(`esphomeMediaPort`) — and from then on it keeps the model.

- **microWakeWord only** (`.tflite`, type `micro`) — that is all the firmware accepts from outside.
  openWakeWord or Porcupine models cannot be installed this way. Ready-made models are in
  [esphome/micro-wake-word-models](https://github.com/esphome/micro-wake-word-models); to train your own,
  use [microWakeWord](https://github.com/kahrendt/microWakeWord). Both kinds are called `.tflite`, so the
  adapter checks the model itself on upload (input `[1, n, 40]`, quantized) and rejects anything else with
  the reason. Note: a wake word you trained for the ioBroker satellite (see
  [Custom wake word](#custom-wake-word-eg-iobroker)) is an **openWakeWord** model — for ESPHome, train the
  same phrase again with microWakeWord.
- Without a `.json` the adapter takes the phrase from the file name, the language from `voiceLanguage` and
  the usual 0.97 cutoff. When the file name carries a training date (`20261117-…-iobroker.tflite`), the dialog
  suggests the short name `261117_iobroker` — even if the `.json` only says "ioBroker". Fine-tune the sensitivity on the device afterwards with
  `wake_word_1_sensitivity`/`wake_word_2_sensitivity`.
- The files are stored in the instance's file storage under `assistant.0/wakewords/`. The id contains part
  of the model's checksum, so a retrained model is a **new** wake word — a device that already has the old
  one would never fetch a changed model under the same id.
- **Deleting** (✕ on the chip) stops offering the word. A device that already downloaded it keeps its
  copy: the ESPHome API cannot remove models from a device.
- If the device cannot load the model (media server unreachable, not a microWakeWord model), the previous
  selection stays active and a warning is logged.

From a script (`model` = the `.tflite` as base64, `config` = the text of the `.json`; everything but `model`
is optional):

```js
sendTo('assistant.0', 'uploadWakeWord', { model, fileName: 'hey_hannah.tflite', config, phrase: 'Hey Hannah' }, r =>
    log(JSON.stringify(r)), // { ok, id, phrase, languages, size, devices } or { error }
);
sendTo('assistant.0', 'listWakeWords', {}, r => log(JSON.stringify(r)));
sendTo('assistant.0', 'deleteWakeWord', { id: 'hey_hannah_1a2b3c4d' });
```

#### A language per wake word

Speech recognition that detects the language itself often guesses wrong on a short command: in a household that
speaks German and Russian, "Wie ist das Wetter morgen?" came back as "Листа светерморган." from Parakeet. Give each
language its own wake word instead and fill the table **Language and purpose per wake word** (tab Satellites, below the ESPHome
satellites), e.g. `Alisa` → Русский, `Hey Bro` → Deutsch:

- what is said after the wake word is recognised in its language, and the reply is spoken in it;
- the follow-ups of that conversation (a question of the assistant, pi-agent's yes/no, dialog mode) keep it, as their
  microphone opens without a wake word;
- pi-agent asks its yes/no questions in it, so "Да" or "Ja" is understood;
- another wake word in the middle of the conversation switches to its language;
- a wake word without a row uses the voice language, as before, and so do a microphone without a wake word after the
  conversation and questions from ioBroker (`askUser`, triggers, dialog mode via its state) — they are asked in the
  voice language.

An ESPHome satellite listens for **two** wake words at once: select both in its settings. ESPHome reports one as
its limit, but it switches on every wake word it is sent and runs them side by side.

The wake word is its name as the device shows it ("Hey Bro") or its id (`hey_bro`); case and spaces do not matter.
For a trained model the word is enough: `ioBroker` covers `261103_iobroker` and every newer version. Only speech recognition that is told the language follows it: OpenAI and compatible servers (Whisper, e.g.
speaches or faster-whisper behind **Speech recognition server (optional)**), Azure, AWS, OpenRouter and Vosk. With ioBroker.voice choose the model **Canary 1B v2**: it is told the
language and keeps accented speech in it, at about twice the time of Parakeet (still well below a second). Parakeet
detects the language itself and ignores it.

#### A wake word for free questions

The same table gives a wake word a **purpose**. With **Free questions only** it becomes a conversation partner for
any topic, and the house stays with the other wake word: "Alisa, switch on the light" runs the house, "Hey Bro, how old
can cats get?" is answered from what the model knows.

- No routines, no rules, no smart-text2command, no device list and no tools: "cats" is not taken for a device and
  nothing in the house is switched. Asked to switch something, it points to the other wake word.
- The answer comes from the cloud tier (or the local model, as usual): the cloud model gets no tools, pi-agent a
  conversation of its own that is told to leave the house alone — pi-agent cannot switch its tools off per request.
- A conversation of its own: "and dogs?" after the cats belongs to it, not to the conversation of the house.
- Follow-up questions and dialog mode keep the purpose of their wake word, like the language. A microphone without a
  wake word after the conversation and questions from ioBroker are the house again.
- **Instructions for free questions** (below the table) replace the built-in ones: any topic from the model's own
  knowledge, short and spoken, no smart home.

The language column may stay at **Voice language** for such a row.

#### Device settings

The **Satellites** tab in the instance settings has a gear button on each row that opens the device's
settings — wake words as clickable chips (hover one to see the languages it was trained on) and a
control for every knob the device offers. The button is disabled while a satellite is offline, because
the settings live on the device.

The same values are also plain states under `satellites.<id>.controls.*`, built from what the device
announces — so a Home Assistant Voice PE gets its own set without any change here. Whatever the box
**measures** about its room (a temperature, a presence detection, a status text) appears there too, as
read-only states with the right unit and role. A ThirdReality
speaker offers twelve:

| Control | |
|---|---|
| `mic_gain`, `mic_volume` | microphone gain (0–31) and volume (1–4000) |
| `mic_noise` | noise suppression: Off / Low / Medium / High / Max |
| `wake_word_1_sensitivity`, `wake_word_2_sensitivity` | one per wake-word slot, 0–1 |
| `stop_word_sensitivity` | how readily the stop word interrupts a reply, 0–1 |
| `continue_conversation_delay` | how long the mic stays open for a follow-up, 0–10 s |
| `mute`, `thinking_sound` | microphone mute and the "thinking" sound |
| `<media player>.{state,volume,command,muted}` | `command` takes play, pause, stop, mute, unmute, toggle, volume_up, volume_down, turn_on, turn_off |
| `<media player>.{url,transcode}` | `url` plays music from a URL, see below |
| `<firmware>.{currentVersion,latestVersion,inProgress,progress,install,check}` | `install` and `check` are buttons: `check` makes the device look for a new version now — an `http_request` update looks only at boot and every 6 hours, and until then `latestVersion` shows the old one |

Other devices bring other kinds. A **light** (the LED ring of an Echo Dot or the screen of an Echo Show with
TECHO5, the LED ring of a Voice PE) becomes a folder `<light>.{on,brightness,color,effect}`:

| State | |
|---|---|
| `on` | switches the light |
| `brightness` | 0–100 %, only for a light that dims; 0 turns it off and keeps the last brightness for the next time |
| `color` | `#rrggbb`, only for an RGB light |
| `effect` | one of the light's effects, or `None` |

A brightness, a colour or an effect also turns the light on, as in Home Assistant. A **button** (such as "Dim
screen") is a state with role `button`: write `true` and the device does it once. The settings dialog shows a slider,
a colour picker and a button for them.

```js
setState('assistant.0.satellites.Kueche.controls.screen.brightness', 30);
setState('assistant.0.satellites.Kueche.controls.led_ring.color', '#ff8000');
sendTo('assistant.0', 'setControl', { device: 'echo-dot', control: 'led_ring', value: { color: '#00ff00', effect: 'Pulse' } });
```

Writes are not acknowledged optimistically: the device reports back what it actually took, and that is
what the state shows; if it reports nothing within 3 s (ESPHome reports nothing for a switch set to the value it
already has), its last reported value is written back acknowledged. A media player's `command`, `install` and `check`
of a firmware update and a button report nothing: they are acknowledged with the value as written once the device
was told. A write that does not reach the device (satellite offline) stays unacknowledged. A number outside the device's range is clamped to it rather than rejected, and a
value a `select` does not offer is refused with a warning naming the valid options. A `text` entity
becomes a writable string; a value longer than the device allows (it counts bytes of UTF-8, so "ü" counts
twice) or not matching its pattern is refused the same way. A text in password mode is not mirrored at
all — a state can be read by every script and every admin user.

```js
sendTo('assistant.0', 'getControls', {}, r => log(JSON.stringify(r)));
sendTo('assistant.0', 'setControl', { device: '3RSPK-…', control: 'mic_volume', value: 2400 });
```

If the assistant hears you too quietly — the log line after each utterance prints the peak level and the
noise floor — `mic_volume` and `mic_gain` are the two to raise.

#### Music from a URL (internet radio)

Write a URL into `satellites.<id>.controls.<media player>.url` and the satellite plays it as **music**, not as an
announcement: replies and announcements only duck it, and `command` (pause, play, stop), `volume` and the device's
own buttons act on it. An empty string or `stop` stops it. The state is acknowledged with the URL once the device
was told; whether it plays shows in `.state`.

```js
setState('assistant.0.satellites.Gast.controls.media_player.url', 'https://stream.example.com/radio.mp3');
setState('assistant.0.satellites.Gast.controls.media_player.url', ''); // stop
```

Before the URL goes to the device the assistant looks at it once:

- A **playlist** (`.pls`, `.m3u`, as radio directories hand them out) is replaced by its first stream.
- A codec the device decodes is played **directly** — the device fetches the stream itself. Which ones that is,
  the device says in its media player's formats: since ESPHome 2026.10 a firmware decodes only the formats its
  pipelines announce, all of MP3, FLAC and WAV with format `NONE` or on older firmware that announces none.
- Anything else — AAC, HLS (`.m3u8`), Ogg Vorbis, a format the device does not list — runs **through ffmpeg**:
  the media server of the ESPHome satellites (the port on the Satellites tab) serves it to the device as FLAC (or the
  codec the device lists), at the rate and channels it asks for, 48 kHz mono otherwise. One ffmpeg per playing
  satellite; it ends when the device stops listening or another URL is written.
- `transcode` = true sends every URL through ffmpeg, also one the device could decode itself (for a station whose
  server the device does not get along with). Without ffmpeg everything goes to the device as it is.

What is playing on a screen is up to the firmware: a `text` entity like "Media title" is a writable state under
`controls.*` like any other, so a script or pi-agent can write the station name there.

#### Satellites with a screen

A firmware for a satellite with a display can offer these entities; the assistant uses them when they
are there and ignores their absence:

| Entity | Kind | What the assistant does |
|---|---|---|
| `confirm_answer` | event, types `yes` / `no` | While a reply waits for an answer (pi-agent's "Set the lamp to on? Say yes or no."), a press is that answer: the open microphone closes, "yes"/"no" in the voice language goes on as the reply, and the reply to it is announced on that satellite with its text. The question stays open until the satellite's next request is answered, at most 30 s after the reply; the follow-up microphone counts as answering it even though the firmware sends the last wake word with it. A stop the firmware sends right after the press (before or after the event) does not drop the answer. A press without an open question is ignored. |
| `display_language` | select | Set to the voice language once per connect. Options may be names ("Deutsch", "English", "Русский"), English names ("German") or codes ("de", "de-DE"). |
| any `text` | text | Plain writable states — e.g. labels and units of the screen's pages, set from ioBroker instead of in the firmware build. |

#### Timers on the device

Satellites that report the ESPHome *timers* feature get the assistant's countdown timers pushed to them,
so they can show one on their own LED ring and ring it themselves. A timer set by voice is mirrored to
the satellite it was set from; one set from chat, Telegram or a script is broadcast to all of them.

### What runs where

- **On the satellite:** microphone capture, **wake-word detection** (OpenWakeWord), recording, playback.
- **In the assistant:** STT → answer (the tiered pipeline) → TTS. So keys and configuration stay in **one
  place**.

---

## 7. Setting up a satellite

On each room device (e.g. a Raspberry Pi):

1. Install the **ioBroker.assistant-satellite** adapter and create an instance (Node.js ≥ 22, **ffmpeg**
   installed).
2. In its settings:
   - **Assistant instance** — pick your `assistant.0`.
   - **Transport** — leave on **ioBroker** (recommended; no port). Use **UDP** only for ESP compatibility.
   - **Audio backend** — *Auto* (ALSA on Linux, ffmpeg elsewhere).
   - **Microphone / Speaker device** — pick from the dropdown. On a Pi use an ALSA hardware device such as
     **`plughw:2,0`** (run `arecord -l` / `aplay -l` to find the card number). Avoid `default` — it often
     has no capture slave.
   - **Room** — the room name.
   - **Wake word** — see §8.
   - **Follow-up conversation** *(optional)* — keeps the mic open briefly after a reply so you can
     continue (*"…and the kitchen too"*) without repeating the wake word; returns to wake-word mode after
     silence. Uses the conversation context (§2), so follow-ups resolve naturally.
3. Save. The satellite loads the wake-word model on first run and then listens.

> **Standalone (without ioBroker):** the core library `@iobroker/assistant-satellite` also runs on its own
> (e.g. on an ESP-adjacent box) via UDP — no js-controller required. That path uses the UDP transport.

---

## 8. Wake word

- **Built-in words:** `hey_jarvis`, `alexa`, `hey_mycroft`, `hey_rhasspy` — just pick one.
- **Multiple words:** you can configure up to **three** wake words; the satellite triggers on any of them.
- **Threshold:** lower = more sensitive (more false triggers). Tune per device.
- **Test button:** the settings show a live **Test wake word** panel — click it, say the word, and watch
  the **microphone level** and the **wake-word score** rise in real time; a banner lights up on detection.
  Great for finding the right device and threshold. (Needs the instance running; it briefly pauses the
  satellite during the test.)

### Custom wake word (e.g. "ioBroker")

The `wakewordModel` field also accepts a **URL** or a **local `.onnx` path**. To use a custom phrase you
train an OpenWakeWord model for it (it synthesises speech samples and trains a small classifier) and point
the field at the resulting `.onnx`. A reproducible AWS/Terraform training setup is documented separately
(the `wakeword-training` project). Custom words are a bit less robust than the built-in ones — tune the
threshold.

### Second check of the wake word (ESPHome satellite apps)

A wake word model small enough to run on a speaker or a tablet wakes up on the TV now and then — and then the TV
sentence becomes a question that gets answered. A satellite can ask the assistant to check its wake word once more
before anything is heard. This is for developers of satellite apps (ESPHome API); the assistant does it whenever a
satellite asks, there is nothing to switch on.

1. The satellite detects the wake word itself, but plays no sound and shows nothing yet.
2. It starts the pipeline with the flag `USE_WAKE_WORD` (`VoiceAssistantRequest.flags = 2`) and the phrase in
   `wake_word_phrase`, and streams the audio from about **1.5 s before** its detection (a ring buffer) first, then
   the live microphone.
3. The assistant sends `RUN_START` and `WAKE_WORD_START` and lets the speech recognition hear the first 2 s. Then:
    - the phrase is in the text: `WAKE_WORD_END`, `STT_START`, `STT_VAD_START` — **now** the satellite plays its
      sound and shows that it listens; everything goes on as usual. A request said in one breath ("Alisa, turn on
      the light") is already in the recording, the wake word is cut from the text.
    - it is not: `ERROR` with code `wake-word-timeout` (ESPHome stays silent on it) and `RUN_END`. Nobody is asked,
      nothing is heard. With "Keep dropped recordings for diagnosis" on, the recording is kept as `…_wake-rejected.wav` with what
      the recognition heard.

The check uses the speech recognition of the satellites, so it knows every wake word without training; the sound
comes about a second later than without it. Whisper is asked without hints here — it would write the phrase into
noise.

---

## 9. Announcements (text-to-speech to satellites)

Make a satellite speak without a question:

- **All satellites:** write text (or an mp3/wav path/URL) to **`assistant.0.tts.text`**.
- **One satellite:** write to **`assistant.0.satellites.<id>.tts`**.

Text is synthesised with the configured TTS engine; an audio file is decoded and played as-is.

### Speech engines: cost, latency and what happens when the cloud is down

Four settings that mostly pay for themselves:

- **Speech-to-text / text-to-speech fallback** (Voice tab) — a second engine, used when the first one
  fails: an outage, an expired key, an empty quota. With `ai-parakeet` or `Vosk (local)` and `Piper (local)` behind a cloud
  provider, the house keeps listening and answering without the internet. The speech-to-text fallback also
  steps in when the first engine returns no text for something the satellite took for speech — models
  differ a lot on quiet or short answers. The hand-over is in the log.
- **The spoken text is cached on disk.** The assistant says the same short things over and over ("Okay.",
  "Timer finished"), and synthesising them again costs a cloud round-trip and half a second of latency for
  audio that is identical. Short texts (up to 200 characters) are therefore kept under the instance's data
  directory, keyed by text, language, provider and voice — change the voice and nothing stale is served.
  Long one-off answers are not cached, and the cache prunes itself back to 64 MB.
- **Confirm switch commands with a beep** (Commands tab) — a successful switch command answers with a
  short tone instead of a sentence. Instant, where speaking costs a text-to-speech call. This also works
  when the AI (or pi-agent) carried out the command: it is told to answer such a command with the marker
  `[[DONE]]` alone, which becomes the tone; in the chat and in Telegram it becomes "Done.". Questions
  and errors are unaffected, as are timers and alarms.
- **Verify device feedback** (Devices tab) — after a switch command, wait up to 2 seconds for the device
  to acknowledge the value (`ack:true`) and say "did not respond" if it never does. Leave this **off** for
  devices that never acknowledge (MQTT, scripts, `0_userdata`): every command would look failed.

Two more things: an answer longer than **Longest spoken answer** (Voice tab, default 400 characters ≈
25–30 seconds) is **cut at the last sentence that fits** (a spoken paragraph is a minute nobody can
interrupt; 0 = no limit, the log warns when it cuts). For a spoken request the AI model is told the limit
(in sentences, as models cannot count characters) and asked not to read out state ids or long numbers, so
it answers within it instead of being cut. And an announcement written as
**SSML** (`<speak>…</speak>`) is spoken as SSML by Azure and Polly — pauses and emphasis included — while
the other engines get the text without the markup instead of reading the tags out loud.

### Groups and people as targets

Give a set of satellites a name in the **Announcement targets** table on the Satellites tab, and anything that
announces can address it: a group of rooms, or the speakers that belong to one person.

| Column | Example |
|---|---|
| **Name** | `Upstairs`, `Denis` |
| **Satellites, rooms or devices** | `bathroom_upstairs, bedroom` — comma separated |
| **Kind** | empty or `group`, or `person` |

Then it works everywhere a target is accepted — the per-satellite `tts` state, `notify`, a trigger's
**Room** column, and `askUser` (a question goes to every member and the first answer counts):

```js
sendTo('assistant.0', 'notify', { text: 'Dinner is ready', target: 'Denis' });
sendTo('assistant.0', 'askUser', { question: 'Shall I close the blinds?', room: 'Upstairs' }, cb);
```

And by voice, because the assistant has an **`announce`** tool: *"Tell Denis that dinner is ready"* reaches
his speakers, *"let everyone upstairs know the washing machine is done"* reaches that group. The configured
names are part of the tool description, so the model knows them.

A real satellite or room of the same name always wins over a group, so naming a group after a room can
never make that room's speaker unreachable. `all` (or no target at all) means every satellite. The text is
synthesised **once** for a whole group, not per speaker.

### Volume, mute, Do-Not-Disturb

Do-Not-Disturb is enforced by the assistant itself, so it works for **every** kind of satellite:

- **`assistant.0.dnd`** — suppress announcements on all satellites.
- **`assistant.0.satellites.<id>.dnd`** — suppress them on one satellite.

Replies to your own questions always play, and so do timers and alarms you set yourself: DND stops
announcements nobody asked for, not things you requested.

An ioBroker-native satellite additionally has its own set of writable states, which drive the speaker's
ALSA mixer and therefore apply to answers, announcements and the beep alike:

- **`assistant-satellite.<n>.volume`** — 0–100 %.
- **`assistant-satellite.<n>.mute`** — silence the speaker.
- **`assistant-satellite.<n>.dnd`** — the satellite's own Do-Not-Disturb.

**By voice:** "louder", "quieter", "volume 5" or "volume 40 percent" change the speaker that heard it; with
a room name ("volume in the bedroom to 3") the one in that room. This works on all three kinds of satellite:
an ESPHome device through its media player, an ioBroker-native one through the states above, and a UDP
satellite through the protocol — it then also gets **`assistant.0.satellites.<id>.volume`** (0–100 %,
writable). A UDP satellite without a mixer the satellite library can drive makes its playback quieter in
software.

**Priority announcements:** if the announcement text starts with **`!`**, the `!` is stripped and the
announcement plays **even when Do-Not-Disturb is on** — e.g. `!Water leak in the basement`.

### Spoken system notifications

ioBroker's notifications are written for a log viewer: `system.host.pi: admin.0: …`, version numbers,
`M/D/YYYY` timestamps. Read out verbatim they are unlistenable, so the assistant strips the origin
prefixes and has the LLM turn the text into **one spoken sentence** whose tone follows the severity
(**Reword system notifications** on the Services tab, on by default; one small LLM call per notification,
and the original text is spoken if it fails).

| Severity | Tone | Do-Not-Disturb |
|---|---|---|
| `alert` | clear and urgent | **ignored** — an alert is always heard |
| `notify` (default) | casual and direct | respected |
| `info` | mentioned in passing | respected |
| `direct` | not reworded at all, spoken as given | respected |

From a state:

- **`assistant.0.notify.text`** — write a notification (severity `notify`).
- **`assistant.0.notify.alert`** — write an urgent one (ignores Do-Not-Disturb).
- **`assistant.0.notify.last`** — read what was last spoken.

From a script, with the severity and an optional room:

```js
sendTo('assistant.0', 'notify', { text: 'Backup finished', severity: 'info' });
sendTo('assistant.0', 'notify', { text: 'Water leak in the basement', severity: 'alert', room: 'Kitchen' }, res =>
    log(`spoken on ${res.spoken} channel(s)`),
);
```

**ioBroker notification manager:** the assistant registers as a notification handler
(`supportedMessages.notifications`), so you can pick it in the *notification-manager* adapter as the
output for any notification category — host problems, failed updates, disk space. Those then arrive here
with their own severity and are spoken the same way.

### Asking back: let the assistant ask *you* something

The other direction of a conversation: a script asks a question through a satellite, the satellite speaks
it and **re-opens its microphone without a wake word**, and the answer comes back to the script.

```js
sendTo('assistant.0', 'askUser', { question: 'The fryer is still on. Shall I switch it off?', room: 'Kitchen' }, res => {
    if (res.timeout) { log('nobody answered'); return; }
    log(`answer: ${res.answer}`);            // the spoken reply, verbatim
});
```

| Field       | Meaning                                                                                        |
|-------------|------------------------------------------------------------------------------------------------|
| `question`  | What to ask (required).                                                                        |
| `room`      | Ask on the satellite in that room.                                                             |
| `target`    | Ask on one satellite, by state id (`satellites.kitchen`, `kitchen`) or device name.            |
| *(neither)* | Ask on **all** satellites — the first answer wins.                                             |
| `source`    | Arm a text channel instead (`chat`, `telegram:Max`): nothing is spoken, the next message there counts as the answer. |
| `timeoutMs` | How long to wait, default `60000`.                                                             |

The reply is `{ answer: '…' }`, or `{ timeout: true }` if nobody said anything in time, or
`{ error: '…' }` when the question could not be asked (unknown room, no satellite reachable).

While a question is open, the next thing said on that satellite is **not** interpreted as a command — a
bare "yes" goes to your script instead of to the rule engine. The assistant itself stays silent about it,
so your script decides what to say next (write to `satellites.<id>.tts`). A newer question replaces an
older one for the same satellite, and the timeout always releases it.

**Microphone support:** ESPHome satellites open the mic by themselves (the question is sent with
`start_conversation`). ioBroker-native and UDP satellites are told to listen; whether they can depends on
their firmware — if not, the answer still works, it just needs the wake word first. `@iobroker/assistant-satellite`
from version 0.2.0 does it for UDP too.

The same goes for the assistant's own questions: when an answer asks back ("Do you mean the office or the
living room?" — or the cloud model marks it as a question), the satellite keeps its mic open after playing
it, so you can answer without the wake word. A few turns in a row at most, then the wake word is needed
again.

---

## 10. Proactive triggers

A trigger lets the assistant speak **first**. It watches states or the clock and then says something,
writes a state, or - the interesting one - **asks you a question and acts on your answer**. Configure them
on the **Triggers** tab, one row per trigger.

### The fields

| Column | Meaning |
|---|---|
| **Id** | Short unique id; also the name of its `triggers.items.<id>` states. |
| **Name** | Free label for the log and the states. |
| **When (JSON)** | The condition - see below. |
| **Room** | Where to speak / whom to ask. Empty = all satellites. |
| **Say** | What to announce. |
| **Ask** | Ask this instead, and decide by the answer (needs response rules). |
| **Response rules (JSON)** | What to do with the answer - see below. |
| **Extra actions (JSON)** | More than one thing to do, e.g. say *and* switch. |
| **Delay** | Wait before acting: `90s`, `30m`, `5h`, `2d`. |
| **Cooldown (s)** | Minimum gap between two firings. Default 3600, `0` = none. |

### Conditions

```json
{ "state": "javascript.0.window.living", "value": true }
{ "state": "hm-rpc.0.ABC.1.TEMPERATURE", "below": 12 }
{ "time": "23:00", "days": [1, 2, 3, 4, 5] }
```

A state condition fires on the **transition into** the condition - a device repeating the same value
changes nothing. Without `value`/`above`/`below` every change counts. A time condition fires at that
wall-clock time, on the given weekdays (0 = Sunday ... 6 = Saturday; omit for daily).

Use a **list** for alternatives (any one is enough), and refine a condition with `also` (must hold too)
and `unless` (blocks while it holds):

```json
[
  {
    "state": "javascript.0.window.living",
    "value": true,
    "also": { "state": "hm-rpc.0.ABC.1.TEMPERATURE", "below": 12 },
    "unless": { "state": "0_userdata.0.away", "value": true }
  },
  { "time": "22:30" }
]
```

`also` accepts a list (all must hold) or `{"op":"or","conditions":[...]}`. A state that cannot be read
makes `also` fail (we will not claim a condition holds when we cannot check it) but does **not** make
`unless` block (a lock that fires by accident is worse than one that waits).

### Asking instead of announcing

```text
Ask:            The fryer has been on for 5 hours. Shall I switch it off?
When (JSON):    {"state":"shelly.0.fryer.Relay0.Switch","value":true}
Delay:          5h
Response rules: [{"match":"agreement","say":"Okay, I will switch it off.",
                  "setState":{"id":"shelly.0.fryer.Relay0.Switch","value":false}},
                 {"match":"refusal","say":"Fine, I will leave it on."},
                 {"say":"Sorry, I did not get that."}]
```

The question is spoken on the satellite and its microphone re-opens without a wake word (see section 9).
The answer is classified by the LLM against each rule's `match` - any wording in any language, so "yes, go
ahead" matches `agreement`. The **first** matching rule runs; a rule **without** `match` is the fallback
for an answer that fits none. If nobody answers within a minute, nothing happens.

Add `"cancelWhen"` to abort a pending delay - for the example above
`{"state":"shelly.0.fryer.Relay0.Switch","value":false}`, so switching the fryer off yourself cancels the
question.

### Control at runtime

- **`triggers.enabled`** - master switch; while it is off, no trigger speaks or writes.
- **`triggers.items.<id>.enabled`** - switch one trigger off (survives a restart).
- **`triggers.items.<id>.fire`** - run it now, ignoring cooldown and delay. The way to test one.
- **`triggers.items.<id>.{lastFired,nextFireAt,pendingUntil}`** - when it last ran, when it next runs, and
  when a pending delay is due.
- From a script: `sendTo('assistant.0', 'listTriggers', {}, cb)`, `fireTrigger` / `setTriggerEnabled` with
  `{ id, enabled }`.

**Writing states** follows the assistant's own permission: a trigger only writes if **device control** is
allowed on the Devices tab. Announcements are unaffected.

With **Let the LLM reword trigger texts** the model rephrases a trigger's text before it is spoken, so a
daily announcement does not sound like a recording. It costs one small LLM call; if it fails the original
text is used.

---

## 11. Timers, alarms, sounds and what it remembers

### Timers and alarms

Both are set in plain language, in German, English or Russian, and both are created by the offline engine
without a cloud call:

- **Timer** (countdown) — "set a timer for 10 minutes", "timer 1 hour 30 minutes for the laundry", "how
  long is left?", "cancel the timer".
- **Alarm** (a fixed time, optionally recurring) — "wake me at 7", "alarm at 6:30 on weekdays", "which
  alarms do I have?", "delete the alarm".

The engine tells the two apart by what you said, not by the word you used: "wake me in 5 minutes" is a
timer, "timer at 5 o'clock" is not an alarm.

Nothing is polled: each timer and alarm fires from its own timeout, and the states carry only the
absolute timestamp (`fireAt` / `nextFireAt`) — a vis widget or a script computes the remaining time
itself. They survive a restart (persisted in `timers.list` / `alarms.list`); a one-shot alarm whose time
passed while the adapter was down is dropped rather than fired late.

| State | |
|---|---|
| `timers.{count,list,nextExpiry,nextLabel,lastFired}` | how many, all of them as JSON, when the next one fires and its label |
| `timers.items.<id>.{label,room,duration,fireAt,cancel}` | one channel per timer; `cancel` is a button |
| `timers.cancelAll` | button: drop them all |
| `alarms.{count,list,nextAlarm,nextLabel,lastFired}` | the same for alarms |
| `alarms.items.<id>.{label,room,time,weekdays,nextFireAt,enabled,delete}` | `enabled` switches one off without deleting it |
| `alarms.cancelAll` | button |

From a script:

```js
sendTo('assistant.0', 'setTimer', { duration: '10 min', label: 'pasta', room: 'Kitchen' }, r => log(r.id));
sendTo('assistant.0', 'setAlarm', { time: '06:30', weekdays: [1, 2, 3, 4, 5], label: 'work' });
sendTo('assistant.0', 'listTimers', {}, r => log(JSON.stringify(r)));
// a reminder on one satellite: shown and rung there, then the text is said there
sendTo('assistant.0', 'setTimer', {
    satellite: 'Gast',
    seconds: 3600,
    name: 'Switch the light',
    announce: 'Reminder: switch the light today',
}, r => log(r.id || r.error));
sendTo('assistant.0', 'listTimers', { satellite: 'Gast' }, r => log(JSON.stringify(r.timers)));
sendTo('assistant.0', 'cancelTimer', { satellite: 'Gast', id: 'tm…' });
```

`satellite` is the id under `assistant.0.satellites.*` (or the satellite's device name); the timer then belongs
to that satellite like one set there by voice. `announce` is said word for word when it fires — also when timer
announcements are switched off; without it the usual "Timer finished: <name>." `seconds` count in seconds, a
`duration` can also be a phrase like `'10 min'`. `listTimers`/`cancelTimer` with `satellite` only see that
satellite's timers (`cancelTimer` without `id` = all of them).

A timer set by voice announces on the satellite it was set from; one from the chat, Telegram or a script
announces everywhere. On a satellite that reports the ESPHome *timers* feature, running timers also appear
on the device's own LED ring.

### Sounds and ringing

A timer or alarm can play a sound before it speaks. Two are preinstalled (`timer.wav`, `alarm.wav`); your
own mp3/wav files are uploaded on the Services tab and land in `assistant.0/sounds/`. Pick one per purpose
under **Timer sound** / **Alarm sound**, or leave it empty to only speak.

**Ring duration (seconds)** decides how long it keeps going: with a value above 0 the sound repeats until
somebody stops it, and the announcement is spoken once in between. Stopping works by **voice** — "stop",
"halt", "aufhören" — while something is ringing, that word always wins over everything else; by writing
`stopRinging`; or from a script. `ringing` tells you whether something is ringing right now.

```js
sendTo('assistant.0', 'playSound', { sound: 'doorbell.mp3', room: 'Kitchen' });
sendTo('assistant.0', 'stopRinging', {});
```

Playing a sound needs **ffmpeg** on the ioBroker host (it decodes mp3/wav to raw audio); without it the
announcement is still spoken.

### Long-term memory

With **Long-term memory** on (the default), the assistant can keep facts across sessions — names,
preferences, where things are — and gets them back into its context in later conversations. It decides
this itself: "remember that the cat's food is in the pantry" is stored, "what did I say about the cat?"
reads it back. There are tools for it (`remember`, `list_memories`, `forget`), so no state writing is
needed.

Everything is visible and editable, because memory that you cannot inspect is unsettling:

| State | |
|---|---|
| `memory.count` / `memory.list` | how many facts, and all of them as JSON |
| `memory.items.<id>.text` | the fact itself — **editable**, write to correct it |
| `memory.items.<id>.{key,source,createdAt,delete}` | where it came from, when, and a delete button |
| `memory.add` / `memory.forget` / `memory.clearAll` | write a fact / forget by id or text / wipe everything |

```js
sendTo('assistant.0', 'saveMemory', { text: 'The guest room key is in the hallway drawer' });
sendTo('assistant.0', 'listMemories', {}, r => log(JSON.stringify(r)));
sendTo('assistant.0', 'forgetMemory', { text: 'guest room key' });
```

Facts are deduplicated and capped, and the whole list is put in front of the system prompt — so keep it to
things that matter, not a diary.

---

## 12. Troubleshooting

- **No microphone audio / `arecord: capture slave is not defined` / `Device or resource busy`** — the mic
  device is wrong. Set it to a real capture device like `plughw:2,0` (from `arecord -l`), not `default`.
  Verify on the device: `arecord -D plughw:2,0 -f S16_LE -c1 -r16000 -d3 /tmp/t.wav && aplay /tmp/t.wav`.
- **Wake word not detected** — say it clearly, move closer, lower the threshold; watch the Test panel's
  score. Custom models may need retraining with more samples.
- **"No API key configured"** — enter the LLM key (or select the credential) on the AI tab.
- **Satellite can't reach the assistant** — make sure the assistant instance is **running**; for
  ioBroker-native transport nothing else is needed, for UDP check the port/host.
- **Options on the Voice and Satellites tabs hidden** — enable **Enable voice (STT/TTS)** on the Voice tab first.
- **"ffmpeg failed: … ENOENT"** (sounds, Telegram voice messages, MP3/Opus replies) — ffmpeg is missing or not
  in the search path of the ioBroker process. Install it (`sudo apt install ffmpeg`), click **Download ffmpeg** on
  the Voice tab (section **ffmpeg**) or enter the full path under **Path to ffmpeg**; **Check ffmpeg** shows whether it is right.
  **Download ffmpeg** fetches a static build of [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static)
  (20–30 MB, GPL, checked against a fixed SHA-256) into the data directory of the instance — for Linux
  (x64, arm64, arm, ia32), Windows x64 and macOS. It is used while **Path to ffmpeg** is empty, also instead of an
  installed ffmpeg; delete `iobroker-data/assistant.0/ffmpeg/` to go back to the one from the search path.
- **An old satellite is still listed** — on the Satellites tab a satellite that is offline shows a trash can
  instead of the gear; it deletes its objects. A satellite that is online cannot be deleted (it would be
  re-created at once).
- **ESPHome satellite stays offline** — the adapter dials the device, so the *device* must be reachable
  on TCP 6053 (`nc -vz <ip> 6053`). Check the address, and that no other controller (a Home Assistant
  instance, for example) already holds the device's voice-assistant subscription.
- **ESPHome satellite hears you but stays silent** — it fetches the reply over HTTP, so the **media
  server** has to be reachable *from the device*. Check the firewall on the ioBroker machine for the
  media server port (default `8099`), and set **Media server address for the devices** by hand if the
  device reaches this machine under a different address.

---

## 13. States overview

| State                                              | Meaning                                                        |
|----------------------------------------------------|----------------------------------------------------------------|
| `info.connection`                                  | assistant ready                                                |
| `text.request` / `text.response`                   | ask a question / read the answer                               |
| `text.querySource`                                 | origin of the last request (`''`, `chat`, or a satellite name) |
| `tts.text`                                         | announce to **all** satellites (text or audio path)            |
| `satellites.<id>.{status,room,alive,lastSeen,tts}` | per-satellite state + announce                                 |
| `satellites.<id>.unreach`                          | `true` while the satellite is offline (inverse of `alive`, role `indicator.maintenance.unreach` for vis and iot) |
| `satellites.<id>.dialog`                           | dialog mode of an ESPHome satellite (listens on without wake word, §6) |
| `triggers.enabled` / `triggers.count` / `triggers.list` | proactive triggers: master switch, number loaded, live status (JSON) |
| `triggers.items.<id>.{enabled,fire,lastFired,nextFireAt}` | per-trigger switch, test button and timing |
| `notify.text` / `notify.alert` / `notify.last` | speak a system notification / an urgent one / what was spoken |
| `dnd` / `satellites.<id>.dnd` | Do-Not-Disturb, globally or per satellite (alerts still play) |
| `presence.anyoneHome` / `presence.count` / `presence.list` | who is at home, from the configured presence states |
| `presence.lastArrival` / `presence.lastDeparture` | who came home / left last |
| `timers.*` / `timers.items.<id>.*` | countdown timers, one channel each (§11) |
| `alarms.*` / `alarms.items.<id>.*` | alarms at a fixed time, one channel each (§11) |
| `memory.*` / `memory.items.<id>.*` | the facts it remembers — editable (§11) |
| `ringing` / `stopRinging` | whether something is ringing, and the button that stops it |

---

### Script interface (sendTo)

Everything the assistant can do is reachable from a script. The reply always arrives in the callback.

| Command | Message | Answer |
|---|---|---|
| `ask` | `{ text, source? }` or `{ audio, format, source? }`, optionally `images` / `video`, `purpose: 'chat'` (a free question), `once: true` (a question on its own) | `{ answer }` / `{ error }` — the full pipeline, like asking by voice; with `audio` also `heard` (the recognized text) |
| `askUser` | `{ question, room?/target?/source?, timeoutMs? }` | `{ answer }` / `{ timeout: true }` — ask and wait (§9) |
| `notify` | `{ text, severity?, target?/room?, onlyWhenHome? }` | `{ spoken }` — speak a system notification (§9) |
| `tts` / `ttsAvailable` | `{ text, language? }` / `{}` | a WAV as base64 / whether an engine is configured |
| `playSound` | `{ sound, room?/target? }` | play a file from `sounds/` |
| `stopRinging` | `{}` | silence a ringing timer or alarm |
| `setTimer` / `cancelTimer` / `listTimers` | `{ duration or seconds, label?/name?, room?, satellite?, announce? }` / `{ id?, satellite? }` / `{ satellite? }` | §11 |
| `setAlarm` / `cancelAlarm` / `listAlarms` | `{ time or hour+minute, weekdays?, label?, room? }` / `{ id? }` / `{}` | §11 |
| `saveMemory` / `forgetMemory` / `listMemories` | `{ text, key? }` / `{ id? or text? }` / `{}` | §11 |
| `listTriggers` / `fireTrigger` / `setTriggerEnabled` | `{}` / `{ id }` / `{ id, enabled }` | §10 |
| `getWeather` | `{ when? }` | the weather from your weather adapter (§4) |
| `playYouTube` | `{ query, kind?: 'channel'/'video'/'playlist', player? }` | `{ ok, text, title?, id? }` — search, switch the TV on, play (§4) |
| `getWakeWords` / `setWakeWords` | `{}` / `{ device, wakeWords }` | §6 |
| `uploadWakeWord` / `listWakeWords` / `deleteWakeWord` | `{ model, fileName?, config?, phrase?, languages? }` / `{}` / `{ id }` | §6, own wake word |
| `installWakeWord` | `{ id, satellite? }` | §6, shipped wake words |
| `getControls` / `setControl` | `{}` / `{ device, control, value }` | §6 |
| `getDevices` / `setDeviceName` / `translateName` | `{ language? }` / `{ stateId, name, language }` / … | the device list the assistant sees, and its names (§5) |
| `clearCache` | `{}` | re-read devices, rooms and functions now |
| `sendNotification` | the notification-manager payload | `{ sent }` — not meant to be called by hand |
| `voice` / `registerSatellite` | audio / registration | the satellite protocol, see §7 |

`getModels`, `getVoices`, `getSttModels`, `getWeatherInstances`, `installLocalLlm`,
`testApiConnection` and the commands of the "Local models" tab (`listLocalModels`, `getLocalModels`,
`addLocalModel`, `cancelLocalModelDownload`, `deleteLocalModel`, `resetLocalModelStats`,
`benchmarkLocalModel`) exist for the settings dialog and are of little use elsewhere.
