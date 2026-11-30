// Spotify's player API, reached with the access token of the Spotify account connected to
// Discord, the way Discord's own Spotify integration reaches it. Controls need Premium.

const API = "https://api.spotify.com/v1/me/player";
const LYRICS = "https://lrclib.net/api";
const POLL_MS = 5_000;
const TICK_MS = 1_000;
// How long to wait before asking again when Spotify isn't connected or refuses.
const BACKOFF_MS = 5 * 60_000;
const LYRICS_KEPT = 20;
// How long to wait before asking LRCLIB again for a song it failed to answer for.
const LYRICS_RETRY_MS = 60_000;
// How long every request to a service waits after it answers 429. Phoenix's fetch doesn't
// expose Retry-After, so these are conservative guesses.
const SPOTIFY_PAUSE_MS = 30_000;
const LRCLIB_PAUSE_MS = 60_000;
// The panels draw on desktop only; on phones nothing is polled or looked up.
const DRAWS = phoenix.platform === "windows" || phoenix.platform === "linux" || phoenix.platform === "macos";

type Repeat = "off" | "context" | "track";

interface Track {
  id: string | null;
  name: string;
  duration_ms: number;
  artists: { name: string }[];
  album?: { name: string };
}

interface Player {
  is_playing: boolean;
  progress_ms: number | null;
  shuffle_state: boolean;
  repeat_state: Repeat;
  item: Track | null;
}

interface Line {
  time: number;
  text: string;
}

// Guards for what Spotify, Discord and LRCLIB send, read as unknown.

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isName = (value: unknown): value is { name: string } => isObject(value) && typeof value.name === "string";
const REPEATS: readonly unknown[] = ["off", "context", "track"] satisfies Repeat[];

// Null for no item or one that isn't a track (an episode); a track that doesn't read throws.
function readTrack(value: unknown): Track | null {
  if (value === null || value === undefined) return null;
  if (!isObject(value)) throw new Error("Spotify sent an item that isn't an object");
  if (value.type !== "track") return null;
  const { id, name, duration_ms, artists, album } = value;
  if (
    (id !== null && typeof id !== "string") ||
    typeof name !== "string" ||
    typeof duration_ms !== "number" ||
    !Array.isArray(artists) ||
    !artists.every(isName) ||
    (album !== undefined && !isName(album))
  ) {
    throw new Error("Spotify sent a track this plugin can't read");
  }
  return { id, name, duration_ms, artists, album: album === undefined ? undefined : { name: album.name } };
}

function readPlayer(value: unknown): Player {
  if (!isObject(value)) throw new Error("Spotify sent a player state that isn't an object");
  const { is_playing, progress_ms, shuffle_state, repeat_state, item } = value;
  if (
    typeof is_playing !== "boolean" ||
    (progress_ms !== null && typeof progress_ms !== "number") ||
    typeof shuffle_state !== "boolean" ||
    !REPEATS.includes(repeat_state)
  ) {
    throw new Error("Spotify sent a player state this plugin can't read");
  }
  // Episodes and ads come without a track, and show as nothing playing.
  return {
    is_playing,
    progress_ms,
    shuffle_state,
    repeat_state: repeat_state as Repeat,
    item: readTrack(item),
  };
}

const settings = phoenix.settings.define({
  showSpotifyControls: {
    type: "switch",
    title: "Show Spotify controls",
    description: "The player above your account (desktop only)",
    default: true,
    onChange: () => rebuild(),
  },
  showSpotifyLyrics: {
    type: "switch",
    title: "Show Spotify lyrics",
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
    description: "Hide the panels once Spotify has been paused or stopped this long",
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

class SpotifyError extends Error { }
// Spotify answered 429; every request waits out the pause.
class RateLimited extends SpotifyError { }

// Spotify access.

let token: string | undefined;
// The Discord account `token` came from, so a switch to another account fetches its own.
let tokenFor: string | undefined;
let spotifyPausedUntil = 0;

async function freshToken(account: string | undefined): Promise<string> {
  const connections = await phoenix.discord.get("/users/@me/connections");
  if (!connections.ok) {
    throw new SpotifyError(`Discord didn't list your connections (HTTP ${connections.status}).`);
  }
  const listed = connections.json<unknown>();
  const spotify = (Array.isArray(listed) ? listed : []).find(
    (c): c is { type: string; id: string } => isObject(c) && c.type === "spotify" && typeof c.id === "string",
  );
  if (!spotify) throw new SpotifyError("Connect Spotify in User Settings > Connections first.");
  const path = `/users/@me/connections/spotify/${encodeURIComponent(spotify.id)}/access-token`;
  const res = await phoenix.discord.get(path);
  const body = res.ok ? res.json<unknown>() : undefined;
  const fresh = isObject(body) && typeof body.access_token === "string" ? body.access_token : undefined;
  if (!fresh) throw new SpotifyError(`Discord didn't hand out a Spotify token (HTTP ${res.status}).`);
  token = fresh;
  tokenFor = account;
  return fresh;
}

async function request(method: string, route: string, retry = true): Promise<Phoenix.FetchResponse> {
  if (Date.now() < spotifyPausedUntil) {
    throw new RateLimited("Spotify is rate limiting, try again in a moment.");
  }
  const account = (await phoenix.discord.me())?.id;
  if (tokenFor !== account) token = undefined;
  const bearer = token ?? (await freshToken(account));
  const res = await phoenix.fetch(API + route, {
    method,
    headers: { authorization: `Bearer ${bearer}` },
    // Spotify answers 411 to a PUT or POST without a body.
    body: method === "GET" ? undefined : {},
  });
  if (res.status === 429) spotifyPausedUntil = Date.now() + SPOTIFY_PAUSE_MS;
  if (res.status === 401 && retry) {
    token = undefined;
    return request(method, route, false);
  }
  return res;
}

function failure(res: Phoenix.FetchResponse): SpotifyError {
  if (res.status === 403) return new SpotifyError("Spotify only allows this with Premium.");
  if (res.status === 404) return new SpotifyError("Nothing is playing. Start Spotify on a device first.");
  if (res.status === 429) return new RateLimited("Spotify is rate limiting, try again in a moment.");
  let detail = "";
  try {
    const body = res.json<unknown>();
    const error = isObject(body) ? body.error : undefined;
    if (isObject(error) && typeof error.message === "string") detail = error.message;
  } catch {
    // Not JSON, the status says enough.
  }
  return new SpotifyError(`Spotify said ${res.status}${detail ? `: ${detail}` : ""}.`);
}

async function control(method: "PUT" | "POST", route: string) {
  const res = await request(method, route);
  if (!res.ok) throw failure(res);
}

async function fetchPlayer(): Promise<Player | null> {
  const res = await request("GET", "");
  if (res.status === 204) return null;
  if (!res.ok) throw failure(res);
  return readPlayer(res.json<unknown>());
}

function message(err: unknown): string {
  if (err instanceof SpotifyError) return err.message;
  phoenix.log.error("music-controls:", err);
  return "Something went wrong talking to Spotify, see the log.";
}

// What Spotify last said, and when, so the position can run on between checks.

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
  const elapsed = state.is_playing ? Math.max(0, Date.now() - fetchedAt) : 0;
  return Math.min(state.item.duration_ms, (state.progress_ms ?? 0) + elapsed);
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
  toggle: () => control("PUT", state?.is_playing ? "/pause" : "/play"),
  next: () => control("POST", "/next"),
  previous: () =>
    settings.previousButtonRestartsTrack && position() > 3000
      ? control("PUT", "/seek?position_ms=0")
      : control("POST", "/previous"),
  shuffle: () => control("PUT", `/shuffle?state=${!state?.shuffle_state}`),
  repeat: () => {
    const order: Repeat[] = ["off", "context", "track"];
    const now = order.indexOf(state?.repeat_state ?? "off");
    return control("PUT", `/repeat?state=${order[(now + 1) % order.length]}`);
  },
};

function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function artists(track: Track): string {
  return track.artists.map((artist) => artist.name).join(", ");
}

// Lyrics, kept for the last few songs.

const lyricsCache = new Map<string, Line[] | null>();
// Bumped by a purge, so a lookup started before it doesn't refill the cache.
let cacheGeneration = 0;
// The lyrics last loaded and the song they belong to, shown only while that song plays.
let shown: { key: string; lines: Line[] | null } | undefined;
let lyricsFor: string | undefined;
let lrclibPausedUntil = 0;

function trackKey(track: Track): string {
  return track.id ?? `${artists(track)} ${track.name}`;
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
  const artist = track.artists[0]?.name ?? "";
  const seconds = track.duration_ms / 1000;
  let record: LrcRecord | null = null;
  // An exact match on title, artist, album and length first, then a search, which finds
  // songs whose album or length differ a little from Spotify's.
  const exact = await lrclib(
    `/get?${query({
      artist_name: artist,
      track_name: track.name,
      album_name: track.album?.name ?? "",
      duration: String(Math.round(seconds)),
    })}`,
  );
  // 404 is LRCLIB's answer for no such song; anything else failing is LRCLIB's trouble, which
  // is thrown rather than kept as the song having no lyrics.
  if (exact.ok) record = readRecord(exact.json<unknown>());
  else if (exact.status !== 404) throw new Error(`LRCLIB said ${exact.status}`);
  if (!record) {
    const found = await lrclib(`/search?${query({ artist_name: artist, track_name: track.name })}`);
    if (!found.ok) throw new Error(`LRCLIB said ${found.status}`);
    const hits = found.json<unknown>();
    if (!Array.isArray(hits)) throw new Error("LRCLIB sent search results that aren't a list");
    const distance = (hit: LrcRecord) => Math.abs((hit.duration ?? 0) - seconds);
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
  if (!DRAWS || !track || !settings.showSpotifyLyrics) return;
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
        // Spotify reports the new state a moment after it acts.
        await phoenix.sleep(400);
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
  const album = track.album?.name;
  return { title: track.name, subtitle: `by ${artists(track)}${album ? ` · on ${album}` : ""}` };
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
  return {
    title: marquee(title),
    subtitle: marquee(subtitle),
    progress: {
      value: track.duration_ms > 0 ? at / track.duration_ms : 0,
      start: clock(at),
      end: clock(track.duration_ms),
    },
    buttons: [
      { label: "Shuffle", icon: ICONS.shuffle, active: state.shuffle_state, onPress: press(actions.shuffle) },
      { label: "Previous", icon: ICONS.previous, onPress: press(actions.previous) },
      {
        label: state.is_playing ? "Pause" : "Play",
        icon: state.is_playing ? ICONS.pause : ICONS.play,
        onPress: press(actions.toggle),
      },
      { label: "Next", icon: ICONS.next, onPress: press(actions.next) },
      {
        label: "Repeat",
        icon: state.repeat_state === "track" ? ICONS.repeatOne : ICONS.repeat,
        active: state.repeat_state !== "off",
        onPress: press(actions.repeat),
      },
    ],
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
  player?.update(settings.showSpotifyControls ? playerContent() : null);
  lyricsPanel?.update(settings.showSpotifyLyrics ? lyricsContent() : null);
}

function rebuild() {
  player?.();
  lyricsPanel?.();
  const blank: Phoenix.UserPanel = { title: "" };
  const add = (on: boolean) => (on ? phoenix.ui.addUserPanel(blank) : undefined);
  if (settings.lyricsPosition === "above") {
    lyricsPanel = add(settings.showSpotifyLyrics);
    player = add(settings.showSpotifyControls);
  } else {
    player = add(settings.showSpotifyControls);
    lyricsPanel = add(settings.showSpotifyLyrics);
  }
  // Each stays hidden until there is something to show.
  player?.update(null);
  lyricsPanel?.update(null);
  lyricsFor = undefined;
  void loadLyrics().then(draw);
}

// One loop: asks Spotify every few seconds, and moves the progress and the lyric line on
// every second in between.

let running = true;
phoenix.onUnload(() => {
  running = false;
});

async function watch() {
  if (!DRAWS) {
    phoenix.log.info("music-controls: the player only draws on desktop");
    return;
  }
  let nextCheck = 0;
  // What the last backoff was for, so a lasting problem is reported once.
  let reported: string | undefined;
  while (running) {
    if (settings.showSpotifyControls || settings.showSpotifyLyrics) {
      if (Date.now() >= nextCheck) {
        nextCheck = Date.now() + POLL_MS;
        try {
          if (await refresh()) reported = undefined;
        } catch (err) {
          state = null;
          noteActivity();
          draw();
          // Rate limited: wait out the shared pause, quietly. Spotify not connected or
          // refusing: say why, and ask again much later. Anything else, like Discord not
          // having a session yet right after start, is retried soon.
          if (err instanceof RateLimited) {
            nextCheck = Math.max(nextCheck, spotifyPausedUntil);
          } else if (err instanceof SpotifyError) {
            nextCheck = Date.now() + BACKOFF_MS;
            if (err.message !== reported) {
              reported = err.message;
              phoenix.log.warn("music-controls:", err.message);
              phoenix.ui.toast(err.message);
            }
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
    if (!player || !settings.showSpotifyControls || !track || idle()) continue;
    const { title, subtitle } = playerText(track);
    if (!overflows(title) && !overflows(subtitle)) continue;
    marqueeStep++;
    player.update(playerContent());
  }
}

rebuild();
void watch();
void scroll();
