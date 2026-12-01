// Any media player on Linux, through MPRIS. Plugins can't reach D-Bus, so mpris-bridge.py
// serves the active player on loopback and this asks it over HTTP.

const LYRICS = "https://lrclib.net/api";
const DEFAULT_PORT = 7843;
const POLL_MS = 2_000;
const TICK_MS = 1_000;
// How long to wait before asking again when the bridge isn't running or refuses.
const BACKOFF_MS = 15_000;
const LYRICS_KEPT = 20;
// How long to wait before asking LRCLIB again for a song it failed to answer for.
const LYRICS_RETRY_MS = 60_000;
// How long every request to LRCLIB waits after it answers 429. Phoenix's fetch doesn't
// expose Retry-After, so this is a conservative guess.
const LRCLIB_PAUSE_MS = 60_000;
// MPRIS is Linux's; elsewhere nothing is polled or looked up.
const DRAWS = phoenix.platform === "linux";

// MPRIS's LoopStatus, in the order the repeat button steps through them.
type Loop = "None" | "Playlist" | "Track";
const LOOPS: readonly Loop[] = ["None", "Playlist", "Track"];
const STATUSES: readonly unknown[] = ["Playing", "Paused", "Stopped"];

interface Track {
  name: string;
  // Null when the player doesn't say, like a live stream or many browser tabs.
  duration_ms: number | null;
  artists: string[];
  album: string | null;
}

interface Player {
  // The MPRIS bus name after `org.mpris.MediaPlayer2.`, and the app's own name for itself.
  player: string;
  identity: string;
  is_playing: boolean;
  rate: number;
  progress_ms: number;
  // Null when the player doesn't support it, which hides its button.
  shuffle: boolean | null;
  loop: Loop | null;
  can_go_next: boolean;
  can_go_previous: boolean;
  can_seek: boolean;
  item: Track | null;
}

interface Line {
  time: number;
  text: string;
}

// Guards for what the bridge and LRCLIB send, read as unknown.

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";

// `value` when it passes, null when absent, and a throw for anything else.
function optional<T>(value: unknown, check: (value: unknown) => value is T, what: string): T | null {
  if (value === null || value === undefined) return null;
  if (!check(value)) throw new Error(`The bridge sent a ${what} this plugin can't read`);
  return value;
}

function readPlayer(value: unknown): Player {
  if (!isObject(value)) throw new Error("The bridge sent a player state that isn't an object");
  const { player, identity, status, rate, position_ms, title, artists } = value;
  if (
    !isString(player) ||
    !isString(identity) ||
    !STATUSES.includes(status) ||
    typeof position_ms !== "number" ||
    !isString(title) ||
    !Array.isArray(artists) ||
    !artists.every(isString)
  ) {
    throw new Error("The bridge sent a player state this plugin can't read");
  }
  const duration_ms = optional(value.length_ms, (v): v is number => typeof v === "number", "length");
  const album = optional(value.album, isString, "album");
  // Nothing loaded shows as nothing playing.
  const item = title || artists.length ? { name: title || identity, duration_ms, artists, album } : null;
  return {
    player,
    identity,
    is_playing: status === "Playing",
    rate: typeof rate === "number" && rate > 0 ? rate : 1,
    progress_ms: position_ms,
    shuffle: optional(value.shuffle, (v): v is boolean => typeof v === "boolean", "shuffle state"),
    loop: optional(value.loop, (v): v is Loop => LOOPS.includes(v as Loop), "loop state"),
    can_go_next: value.can_go_next !== false,
    can_go_previous: value.can_go_previous !== false,
    can_seek: value.can_seek === true,
    item,
  };
}

const settings = phoenix.settings.define({
  bridgePort: {
    type: "number",
    title: "Bridge port",
    description: "The port mpris-bridge.py listens on (its --port)",
    default: DEFAULT_PORT,
    onChange: () => {
      reported = undefined;
      nextCheck = 0;
    },
  },
  showControls: {
    type: "switch",
    title: "Show media controls",
    description: "The player above your account",
    default: true,
    onChange: () => rebuild(),
  },
  showLyrics: {
    type: "switch",
    title: "Show lyrics",
    description: "The current line of the song's lyrics, next to the player",
    default: false,
    onChange: () => rebuild(),
  },
  lyricsPosition: {
    type: "select",
    title: "Position of the lyrics",
    options: [
      { value: "below", label: "Below the player" },
      { value: "above", label: "Above the player" },
    ],
    default: "below",
    onChange: () => rebuild(),
  },
  showMusicNoteOnNoLyrics: {
    type: "switch",
    title: "Music note without lyrics",
    description: "Show a music note when no lyrics are found",
    default: true,
    onChange: () => draw(),
  },
  lyricDelay: {
    type: "number",
    title: "Lyric delay",
    description: "Milliseconds to delay the lyrics by (negative shows them earlier)",
    default: 0,
    onChange: () => draw(),
  },
  previousButtonRestartsTrack: {
    type: "switch",
    title: "Previous restarts the song",
    description: "Pressing previous after 3 seconds starts the song over",
    default: true,
  },
  idleTimeout: {
    type: "select",
    title: "Hide when idle",
    description: "Hide the panels once playback has been paused or stopped this long",
    options: [
      { value: "0", label: "Never" },
      { value: "1", label: "After 1 minute" },
      { value: "5", label: "After 5 minutes" },
      { value: "15", label: "After 15 minutes" },
      { value: "30", label: "After 30 minutes" },
    ],
    default: "5",
    onChange: () => draw(),
  },
  purgeLyricsCache: {
    type: "button",
    title: "Purge the lyrics cache",
    onPress() {
      lyricsCache.clear();
      cacheGeneration++;
      lyricsFor = undefined;
      failedFor = undefined;
      phoenix.ui.toast("Lyrics cache purged");
      void loadLyrics().then(draw);
    },
  },
});

class BridgeError extends Error { }

// The bridge.

function bridgeUrl(route: string): string {
  const port = Math.trunc(Number(settings.bridgePort)) || DEFAULT_PORT;
  return `http://127.0.0.1:${port}${route}`;
}

async function request(method: "GET" | "POST", route: string): Promise<Phoenix.FetchResponse> {
  try {
    // The bridge only answers requests carrying this header, so web pages can't drive it.
    return await phoenix.fetch(bridgeUrl(route), { method, headers: { "x-music-controls": "1" } });
  } catch (err) {
    phoenix.log.info("music-controls: bridge unreachable:", err);
    throw new BridgeError(`Can't reach mpris-bridge.py at ${bridgeUrl("")}. Is it running?`);
  }
}

function failure(res: Phoenix.FetchResponse): BridgeError {
  let detail = "";
  try {
    const body = res.json<unknown>();
    if (isObject(body) && isString(body.error)) detail = body.error;
  } catch {
    // Not JSON, the status says enough.
  }
  return new BridgeError(detail || `The bridge said ${res.status}.`);
}

async function control(route: string) {
  const res = await request("POST", route);
  if (!res.ok) throw failure(res);
}

async function fetchPlayer(): Promise<Player | null> {
  const res = await request("GET", "/player");
  // No player running.
  if (res.status === 204) return null;
  if (!res.ok) throw failure(res);
  return readPlayer(res.json<unknown>());
}

function message(err: unknown): string {
  if (err instanceof BridgeError) return err.message;
  phoenix.log.error("music-controls:", err);
  return "Something went wrong talking to the media player, see the log.";
}

// What the player last said, and when, so the position can run on between checks.

let state: Player | null = null;
let fetchedAt = 0;
// When playback last stopped, or null while something plays.
let idleSince: number | null = null;

function idle(): boolean {
  const minutes = Number(settings.idleTimeout) || 0;
  return minutes > 0 && idleSince !== null && Date.now() - idleSince >= minutes * 60_000;
}

function noteActivity() {
  if (state?.is_playing) idleSince = null;
  else idleSince ??= Date.now();
}

function position(): number {
  if (!state?.item) return 0;
  // Clamped, so a clock set back doesn't run the position backwards.
  const elapsed = state.is_playing ? Math.max(0, Date.now() - fetchedAt) * state.rate : 0;
  const at = state.progress_ms + elapsed;
  return state.item.duration_ms ? Math.min(state.item.duration_ms, at) : at;
}

// Refreshes overlap (a poll and the one after a button press), so only the newest one started
// publishes its answer or its failure.
let refreshes = 0;

// Resolves to false when a newer refresh started meanwhile and this one's answer was dropped.
async function refresh(): Promise<boolean> {
  const mine = ++refreshes;
  let next: Player | null;
  try {
    next = await fetchPlayer();
  } catch (err) {
    if (mine !== refreshes) return false;
    throw err;
  }
  if (mine !== refreshes) return false;
  state = next;
  fetchedAt = Date.now();
  noteActivity();
  draw();
  // Lyrics draw when they arrive, so a slow LRCLIB never holds up the controls.
  void loadLyrics().then(draw);
  return true;
}

const actions = {
  toggle: () => control("/play-pause"),
  next: () => control("/next"),
  previous: () =>
    settings.previousButtonRestartsTrack && state?.can_seek && position() > 3000
      ? control("/seek?position_ms=0")
      : control("/previous"),
  shuffle: () => control(`/shuffle?state=${!state?.shuffle}`),
  repeat: () => {
    const now = LOOPS.indexOf(state?.loop ?? "None");
    return control(`/loop?state=${LOOPS[(now + 1) % LOOPS.length]}`);
  },
};

function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

function artists(track: Track): string {
  return track.artists.join(", ");
}

// Lyrics, kept for the last few songs.

const lyricsCache = new Map<string, Line[] | null>();
// Bumped by a purge, so a lookup started before it doesn't refill the cache.
let cacheGeneration = 0;
// The lyrics last loaded and the song they belong to, shown only while that song plays.
let shown: { key: string; lines: Line[] | null } | undefined;
let lyricsFor: string | undefined;
let lrclibPausedUntil = 0;

// MPRIS track ids aren't stable across players (and browsers often send none), so a song is
// known by what it is.
function trackKey(track: Track): string {
  return `${artists(track)} ${track.name} ${track.album ?? ""} ${track.duration_ms ?? ""}`;
}

interface LrcRecord {
  duration: number | undefined;
  syncedLyrics: string;
}

// A record with synced lyrics, or null for one without them (instrumentals, plain lyrics
// only); a body that isn't a record throws, so it is retried rather than kept as no lyrics.
function readRecord(value: unknown): LrcRecord | null {
  if (!isObject(value)) throw new Error("LRCLIB sent a record that isn't an object");
  const { syncedLyrics } = value;
  if (syncedLyrics === null || syncedLyrics === undefined || syncedLyrics === "") return null;
  if (typeof syncedLyrics !== "string") throw new Error("LRCLIB sent synced lyrics that aren't text");
  return {
    duration: typeof value.duration === "number" ? value.duration : undefined,
    syncedLyrics,
  };
}

// "[01:02.34] text" lines, with the time in milliseconds. A line can carry several stamps.
function parseLrc(lrc: string): Line[] {
  const lines: Line[] = [];
  for (const raw of lrc.split("\n")) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!stamps.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, "").trim();
    for (const stamp of stamps) {
      lines.push({ time: Math.round((Number(stamp[1]) * 60 + Number(stamp[2])) * 1000), text });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

function query(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join("&");
}

async function lrclib(route: string): Promise<Phoenix.FetchResponse> {
  if (Date.now() < lrclibPausedUntil) throw new Error("LRCLIB is rate limiting");
  const res = await phoenix.fetch(`${LYRICS}${route}`, {
    // LRCLIB asks clients to name themselves.
    headers: { "user-agent": "Sunbird music-controls (https://github.com/sunbird-tools/sunbird)" },
  });
  if (res.status === 429) lrclibPausedUntil = Date.now() + LRCLIB_PAUSE_MS;
  return res;
}

async function fetchLyrics(track: Track): Promise<Line[] | null> {
  const key = trackKey(track);
  if (lyricsCache.has(key)) return lyricsCache.get(key) ?? null;
  const generation = cacheGeneration;
  const artist = track.artists[0] ?? "";
  const seconds = track.duration_ms ? track.duration_ms / 1000 : null;
  let record: LrcRecord | null = null;
  // An exact match on title, artist, album and length first, then a search, which finds
  // songs whose album or length differ a little from the player's. The exact match needs a
  // length and an artist, which browsers often leave out.
  if (artist && seconds !== null) {
    const exact = await lrclib(
      `/get?${query({
        artist_name: artist,
        track_name: track.name,
        album_name: track.album ?? "",
        duration: String(Math.round(seconds)),
      })}`,
    );
    // 404 is LRCLIB's answer for no such song; anything else failing is LRCLIB's trouble,
    // which is thrown rather than kept as the song having no lyrics.
    if (exact.ok) record = readRecord(exact.json<unknown>());
    else if (exact.status !== 404) throw new Error(`LRCLIB said ${exact.status}`);
  }
  if (!record) {
    const search = artist ? query({ artist_name: artist, track_name: track.name }) : query({ q: track.name });
    const found = await lrclib(`/search?${search}`);
    if (!found.ok) throw new Error(`LRCLIB said ${found.status}`);
    const hits = found.json<unknown>();
    if (!Array.isArray(hits)) throw new Error("LRCLIB sent search results that aren't a list");
    const distance = (hit: LrcRecord) => (seconds === null ? 0 : Math.abs((hit.duration ?? 0) - seconds));
    record =
      hits
        .map(readRecord)
        .filter((hit): hit is LrcRecord => hit !== null)
        .sort((a, b) => distance(a) - distance(b))[0] ?? null;
  }
  const parsed = record ? parseLrc(record.syncedLyrics) : [];
  const lines = parsed.length ? parsed : null;
  if (generation !== cacheGeneration) return lines;
  lyricsCache.set(key, lines);
  if (lyricsCache.size > LYRICS_KEPT) {
    const oldest = lyricsCache.keys().next().value;
    if (oldest !== undefined) lyricsCache.delete(oldest);
  }
  return lines;
}

// The song whose lyrics last failed to load, and when to try it again.
let failedFor: string | undefined;
let retryAt = 0;
// Each load takes a number, and only the newest one may publish (a slower load for an earlier
// song, or one from before a purge, is dropped).
let loads = 0;

async function loadLyrics() {
  const track = state?.item;
  if (!DRAWS || !track || !settings.showLyrics) return;
  const key = trackKey(track);
  if (key === lyricsFor || (key === failedFor && Date.now() < retryAt)) return;
  const mine = ++loads;
  lyricsFor = key;
  try {
    const found = await fetchLyrics(track);
    if (mine === loads) shown = { key, lines: found };
  } catch (err) {
    phoenix.log.warn("music-controls: lyrics:", err);
    if (mine === loads) {
      lyricsFor = undefined;
      failedFor = key;
      retryAt = Math.max(Date.now() + LYRICS_RETRY_MS, lrclibPausedUntil);
    }
  }
}

function currentLine(): { now: string; next: string } {
  const note = settings.showMusicNoteOnNoLyrics ? "♪" : "";
  const track = state?.item;
  const lyrics = track && shown?.key === trackKey(track) ? shown.lines : null;
  if (!lyrics) return { now: note, next: "" };
  const at = position() - (Number(settings.lyricDelay) || 0);
  let index = -1;
  lyrics.forEach((line, i) => {
    if (line.time <= at) index = i;
  });
  const text = (i: number) => {
    const line = lyrics[i]?.text;
    return line === undefined ? "" : line === "" || line === "♪" ? "♪" : line;
  };
  return { now: index < 0 ? note : text(index), next: text(index + 1) };
}

// The panels above the account row. Panels draw in the order they were added, so the
// lyrics panel is added before or after the player to follow the position setting.

const svg = (path: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${path}"/></svg>`;
const ICONS = {
  shuffle: svg(
    "M10.59 9.17 5.41 4 4 5.41l5.17 5.17zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4zm.33 9.41-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04z",
  ),
  previous: svg("M6 6h2v12H6zm3.5 6 8.5 6V6z"),
  play: svg("M8 5v14l11-7z"),
  pause: svg("M6 19h4V5H6zm8-14v14h4V5z"),
  next: svg("M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"),
  repeat: svg("M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z"),
  repeatOne: svg("M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2zm-4-2V9h-1l-2 1v1h1.5v4z"),
};

let player: Phoenix.UserPanelHandle | undefined;
let lyricsPanel: Phoenix.UserPanelHandle | undefined;

function press(run: () => Promise<void>) {
  return () => {
    void (async () => {
      try {
        await run();
        // Players report the new state a moment after they act.
        await phoenix.sleep(250);
        await refresh();
      } catch (err) {
        phoenix.ui.toast(message(err));
      }
    })();
  };
}

// The player's title and artist line scroll sideways when they don't fit, a step every
// MARQUEE_MS, resting at the start for MARQUEE_HOLD steps each time round. The panel only
// takes text, so a step is a whole character; short, evenly spaced steps read smoothest.
const MARQUEE_MS = 150;
const MARQUEE_HOLD = Math.round(2_000 / MARQUEE_MS);
const MARQUEE_GAP = "     ";
let marqueeStep = 0;
// The song the scroll belongs to, so a new song starts from its beginning.
let marqueeFor: string | undefined;

function overflows(text: string): boolean {
  return [...text].length > WRAP_CHARS;
}

// A WRAP_CHARS window onto `text` looping round, or `text` itself when it fits.
function marquee(text: string): string {
  if (!overflows(text)) return text;
  const loop = [...text, ...MARQUEE_GAP];
  const offset = Math.max(0, (marqueeStep % (loop.length + MARQUEE_HOLD)) - MARQUEE_HOLD);
  return [...loop, ...loop].slice(offset, offset + WRAP_CHARS).join("");
}

function playerText(track: Track): { title: string; subtitle: string } {
  const parts: string[] = [];
  if (track.artists.length) parts.push(`by ${artists(track)}`);
  if (track.album) parts.push(`on ${track.album}`);
  // Which app plays, since it may be a browser tab rather than a music player.
  if (state) parts.push(`in ${state.identity}`);
  return { title: track.name, subtitle: parts.join(" · ") };
}

function playerContent(): Phoenix.UserPanel | null {
  const track = state?.item;
  if (!state || !track) return null;
  const at = position();
  const key = trackKey(track);
  if (key !== marqueeFor) {
    marqueeFor = key;
    marqueeStep = 0;
  }
  const { title, subtitle } = playerText(track);
  // Only the buttons the player supports.
  const buttons: Phoenix.UserPanelButton[] = [];
  if (state.shuffle !== null) {
    buttons.push({ label: "Shuffle", icon: ICONS.shuffle, active: state.shuffle, onPress: press(actions.shuffle) });
  }
  if (state.can_go_previous || state.can_seek) {
    buttons.push({ label: "Previous", icon: ICONS.previous, onPress: press(actions.previous) });
  }
  buttons.push({
    label: state.is_playing ? "Pause" : "Play",
    icon: state.is_playing ? ICONS.pause : ICONS.play,
    onPress: press(actions.toggle),
  });
  if (state.can_go_next) buttons.push({ label: "Next", icon: ICONS.next, onPress: press(actions.next) });
  if (state.loop !== null) {
    buttons.push({
      label: "Repeat",
      icon: state.loop === "Track" ? ICONS.repeatOne : ICONS.repeat,
      active: state.loop !== "None",
      onPress: press(actions.repeat),
    });
  }
  const length = track.duration_ms;
  return {
    title: marquee(title),
    subtitle: subtitle ? marquee(subtitle) : undefined,
    // A stream or a player that doesn't say how long the track is gets no bar.
    progress: length ? { value: at / length, start: clock(at), end: clock(length) } : undefined,
    buttons,
  };
}

// About what fits across the panel at the sidebar's usual width.
const WRAP_CHARS = 30;

// Breaks `text` between words into lines of at most WRAP_CHARS, and a longer word on its own.
function wrap(text: string): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > WRAP_CHARS) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
    while (line.length > WRAP_CHARS) {
      lines.push(line.slice(0, WRAP_CHARS));
      line = line.slice(WRAP_CHARS);
    }
  }
  if (line) lines.push(line);
  return lines.join("\n");
}

function lyricsContent(): Phoenix.UserPanel | null {
  if (!state?.item) return null;
  const { now, next } = currentLine();
  return { title: wrap(now) || " ", subtitle: wrap(next) };
}

function draw() {
  if (idle()) {
    player?.update(null);
    lyricsPanel?.update(null);
    return;
  }
  player?.update(settings.showControls ? playerContent() : null);
  lyricsPanel?.update(settings.showLyrics ? lyricsContent() : null);
}

function rebuild() {
  player?.();
  lyricsPanel?.();
  const blank: Phoenix.UserPanel = { title: "" };
  const add = (on: boolean) => (on && DRAWS ? phoenix.ui.addUserPanel(blank) : undefined);
  if (settings.lyricsPosition === "above") {
    lyricsPanel = add(settings.showLyrics);
    player = add(settings.showControls);
  } else {
    player = add(settings.showControls);
    lyricsPanel = add(settings.showLyrics);
  }
  // Each stays hidden until there is something to show.
  player?.update(null);
  lyricsPanel?.update(null);
  lyricsFor = undefined;
  void loadLyrics().then(draw);
}

// One loop: asks the bridge every few seconds, and moves the progress and the lyric line on
// every second in between.

let running = true;
phoenix.onUnload(() => {
  running = false;
});

let nextCheck = 0;
// What the last backoff was for, so a lasting problem is reported once.
let reported: string | undefined;

async function watch() {
  if (!DRAWS) {
    phoenix.log.info("music-controls: MPRIS is Linux only, so the player draws only on Linux");
    return;
  }
  while (running) {
    if (settings.showControls || settings.showLyrics) {
      if (Date.now() >= nextCheck) {
        nextCheck = Date.now() + POLL_MS;
        try {
          if (await refresh()) reported = undefined;
        } catch (err) {
          state = null;
          noteActivity();
          draw();
          // The bridge not running or refusing: say why once, and ask again a little later.
          nextCheck = Date.now() + BACKOFF_MS;
          const text = message(err);
          if (text !== reported) {
            reported = text;
            phoenix.log.warn("music-controls:", text);
            phoenix.ui.toast(text);
          }
        }
      } else if (state?.is_playing || idleSince !== null) {
        draw();
      }
    }
    await phoenix.sleep(TICK_MS);
  }
}

// Moves the player's marquee on between the loop's ticks, redrawing only the player and only
// while its text overflows.
async function scroll() {
  if (!DRAWS) return;
  // Steps keep to a fixed beat, so a late wake-up or a slow update doesn't push the rest back.
  let due = Date.now();
  while (running) {
    due += MARQUEE_MS;
    // After a long stall (a suspended machine), start the beat over rather than catch up.
    if (due < Date.now()) due = Date.now() + MARQUEE_MS;
    await phoenix.sleep(due - Date.now());
    const track = state?.item;
    if (!player || !settings.showControls || !track || idle()) continue;
    const { title, subtitle } = playerText(track);
    if (!overflows(title) && !overflows(subtitle)) continue;
    marqueeStep++;
    player.update(playerContent());
  }
}

rebuild();
void watch();
void scroll();
