// @description Spotify controls and lyrics above your account, like MusicControls
// @version 0.1.0
// @author verstummter
// @min-sunbird 2026.11.29.2238
// @permissions discord http
"use strict";
(() => {
  // src/index.ts
  var API = "https://api.spotify.com/v1/me/player";
  var LYRICS = "https://lrclib.net/api";
  var POLL_MS = 5e3;
  var TICK_MS = 1e3;
  var BACKOFF_MS = 5 * 6e4;
  var LYRICS_KEPT = 20;
  var LYRICS_RETRY_MS = 6e4;
  var SPOTIFY_PAUSE_MS = 3e4;
  var LRCLIB_PAUSE_MS = 6e4;
  var DRAWS = phoenix.platform === "windows" || phoenix.platform === "linux" || phoenix.platform === "macos";
  var isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  var isName = (value) => isObject(value) && typeof value.name === "string";
  var REPEATS = ["off", "context", "track"];
  function readTrack(value) {
    if (value === null || value === void 0) return null;
    if (!isObject(value)) throw new Error("Spotify sent an item that isn't an object");
    if (value.type !== "track") return null;
    const { id, name, duration_ms, artists: artists2, album } = value;
    if (id !== null && typeof id !== "string" || typeof name !== "string" || typeof duration_ms !== "number" || !Array.isArray(artists2) || !artists2.every(isName) || album !== void 0 && !isName(album)) {
      throw new Error("Spotify sent a track this plugin can't read");
    }
    return { id, name, duration_ms, artists: artists2, album: album === void 0 ? void 0 : { name: album.name } };
  }
  function readPlayer(value) {
    if (!isObject(value)) throw new Error("Spotify sent a player state that isn't an object");
    const { is_playing, progress_ms, shuffle_state, repeat_state, item } = value;
    if (typeof is_playing !== "boolean" || progress_ms !== null && typeof progress_ms !== "number" || typeof shuffle_state !== "boolean" || !REPEATS.includes(repeat_state)) {
      throw new Error("Spotify sent a player state this plugin can't read");
    }
    return {
      is_playing,
      progress_ms,
      shuffle_state,
      repeat_state,
      item: readTrack(item)
    };
  }
  var settings = phoenix.settings.define({
    showSpotifyControls: {
      type: "switch",
      title: "Show Spotify controls",
      description: "The player above your account (desktop only)",
      default: true,
      onChange: () => rebuild()
    },
    showSpotifyLyrics: {
      type: "switch",
      title: "Show Spotify lyrics",
      description: "The current line of the song's lyrics, next to the player",
      default: false,
      onChange: () => rebuild()
    },
    lyricsPosition: {
      type: "select",
      title: "Position of the lyrics",
      options: [
        { value: "below", label: "Below the player" },
        { value: "above", label: "Above the player" }
      ],
      default: "below",
      onChange: () => rebuild()
    },
    showMusicNoteOnNoLyrics: {
      type: "switch",
      title: "Music note without lyrics",
      description: "Show a music note when no lyrics are found",
      default: true,
      onChange: () => draw()
    },
    lyricDelay: {
      type: "number",
      title: "Lyric delay",
      description: "Milliseconds to delay the lyrics by (negative shows them earlier)",
      default: 0,
      onChange: () => draw()
    },
    previousButtonRestartsTrack: {
      type: "switch",
      title: "Previous restarts the song",
      description: "Pressing previous after 3 seconds starts the song over",
      default: true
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
        { value: "30", label: "After 30 minutes" }
      ],
      default: "5",
      onChange: () => draw()
    },
    purgeLyricsCache: {
      type: "button",
      title: "Purge the lyrics cache",
      onPress() {
        lyricsCache.clear();
        cacheGeneration++;
        lyricsFor = void 0;
        failedFor = void 0;
        phoenix.ui.toast("Lyrics cache purged");
        void loadLyrics().then(draw);
      }
    }
  });
  var SpotifyError = class extends Error {
  };
  var RateLimited = class extends SpotifyError {
  };
  var token;
  var tokenFor;
  var spotifyPausedUntil = 0;
  async function freshToken(account) {
    const connections = await phoenix.discord.get("/users/@me/connections");
    if (!connections.ok) {
      throw new SpotifyError(`Discord didn't list your connections (HTTP ${connections.status}).`);
    }
    const listed = connections.json();
    const spotify = (Array.isArray(listed) ? listed : []).find(
      (c) => isObject(c) && c.type === "spotify" && typeof c.id === "string"
    );
    if (!spotify) throw new SpotifyError("Connect Spotify in User Settings > Connections first.");
    const path = `/users/@me/connections/spotify/${encodeURIComponent(spotify.id)}/access-token`;
    const res = await phoenix.discord.get(path);
    const body = res.ok ? res.json() : void 0;
    const fresh = isObject(body) && typeof body.access_token === "string" ? body.access_token : void 0;
    if (!fresh) throw new SpotifyError(`Discord didn't hand out a Spotify token (HTTP ${res.status}).`);
    token = fresh;
    tokenFor = account;
    return fresh;
  }
  async function request(method, route, retry = true) {
    if (Date.now() < spotifyPausedUntil) {
      throw new RateLimited("Spotify is rate limiting, try again in a moment.");
    }
    const account = (await phoenix.discord.me())?.id;
    if (tokenFor !== account) token = void 0;
    const bearer = token ?? await freshToken(account);
    const res = await phoenix.fetch(API + route, {
      method,
      headers: { authorization: `Bearer ${bearer}` },
      // Spotify answers 411 to a PUT or POST without a body.
      body: method === "GET" ? void 0 : {}
    });
    if (res.status === 429) spotifyPausedUntil = Date.now() + SPOTIFY_PAUSE_MS;
    if (res.status === 401 && retry) {
      token = void 0;
      return request(method, route, false);
    }
    return res;
  }
  function failure(res) {
    if (res.status === 403) return new SpotifyError("Spotify only allows this with Premium.");
    if (res.status === 404) return new SpotifyError("Nothing is playing. Start Spotify on a device first.");
    if (res.status === 429) return new RateLimited("Spotify is rate limiting, try again in a moment.");
    let detail = "";
    try {
      const body = res.json();
      const error = isObject(body) ? body.error : void 0;
      if (isObject(error) && typeof error.message === "string") detail = error.message;
    } catch {
    }
    return new SpotifyError(`Spotify said ${res.status}${detail ? `: ${detail}` : ""}.`);
  }
  async function control(method, route) {
    const res = await request(method, route);
    if (!res.ok) throw failure(res);
  }
  async function fetchPlayer() {
    const res = await request("GET", "");
    if (res.status === 204) return null;
    if (!res.ok) throw failure(res);
    return readPlayer(res.json());
  }
  function message(err) {
    if (err instanceof SpotifyError) return err.message;
    phoenix.log.error("music-controls:", err);
    return "Something went wrong talking to Spotify, see the log.";
  }
  var state = null;
  var fetchedAt = 0;
  var idleSince = null;
  function idle() {
    const minutes = Number(settings.idleTimeout) || 0;
    return minutes > 0 && idleSince !== null && Date.now() - idleSince >= minutes * 6e4;
  }
  function noteActivity() {
    if (state?.is_playing) idleSince = null;
    else idleSince ??= Date.now();
  }
  function position() {
    if (!state?.item) return 0;
    const elapsed = state.is_playing ? Math.max(0, Date.now() - fetchedAt) : 0;
    return Math.min(state.item.duration_ms, (state.progress_ms ?? 0) + elapsed);
  }
  var refreshes = 0;
  async function refresh() {
    const mine = ++refreshes;
    let next;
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
    void loadLyrics().then(draw);
    return true;
  }
  var actions = {
    toggle: () => control("PUT", state?.is_playing ? "/pause" : "/play"),
    next: () => control("POST", "/next"),
    previous: () => settings.previousButtonRestartsTrack && position() > 3e3 ? control("PUT", "/seek?position_ms=0") : control("POST", "/previous"),
    shuffle: () => control("PUT", `/shuffle?state=${!state?.shuffle_state}`),
    repeat: () => {
      const order = ["off", "context", "track"];
      const now = order.indexOf(state?.repeat_state ?? "off");
      return control("PUT", `/repeat?state=${order[(now + 1) % order.length]}`);
    }
  };
  function clock(ms) {
    const total = Math.max(0, Math.floor(ms / 1e3));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  }
  function artists(track) {
    return track.artists.map((artist) => artist.name).join(", ");
  }
  var lyricsCache = /* @__PURE__ */ new Map();
  var cacheGeneration = 0;
  var shown;
  var lyricsFor;
  var lrclibPausedUntil = 0;
  function trackKey(track) {
    return track.id ?? `${artists(track)} ${track.name}`;
  }
  function readRecord(value) {
    if (!isObject(value)) throw new Error("LRCLIB sent a record that isn't an object");
    const { syncedLyrics } = value;
    if (syncedLyrics === null || syncedLyrics === void 0 || syncedLyrics === "") return null;
    if (typeof syncedLyrics !== "string") throw new Error("LRCLIB sent synced lyrics that aren't text");
    return {
      duration: typeof value.duration === "number" ? value.duration : void 0,
      syncedLyrics
    };
  }
  function parseLrc(lrc) {
    const lines = [];
    for (const raw of lrc.split("\n")) {
      const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
      if (!stamps.length) continue;
      const text = raw.replace(/\[[^\]]*\]/g, "").trim();
      for (const stamp of stamps) {
        lines.push({ time: Math.round((Number(stamp[1]) * 60 + Number(stamp[2])) * 1e3), text });
      }
    }
    return lines.sort((a, b) => a.time - b.time);
  }
  function query(fields) {
    return Object.entries(fields).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&");
  }
  async function lrclib(route) {
    if (Date.now() < lrclibPausedUntil) throw new Error("LRCLIB is rate limiting");
    const res = await phoenix.fetch(`${LYRICS}${route}`, {
      // LRCLIB asks clients to name themselves.
      headers: { "user-agent": "Sunbird music-controls (https://github.com/sunbird-tools/sunbird)" }
    });
    if (res.status === 429) lrclibPausedUntil = Date.now() + LRCLIB_PAUSE_MS;
    return res;
  }
  async function fetchLyrics(track) {
    const key = trackKey(track);
    if (lyricsCache.has(key)) return lyricsCache.get(key) ?? null;
    const generation = cacheGeneration;
    const artist = track.artists[0]?.name ?? "";
    const seconds = track.duration_ms / 1e3;
    let record = null;
    const exact = await lrclib(
      `/get?${query({
        artist_name: artist,
        track_name: track.name,
        album_name: track.album?.name ?? "",
        duration: String(Math.round(seconds))
      })}`
    );
    if (exact.ok) record = readRecord(exact.json());
    else if (exact.status !== 404) throw new Error(`LRCLIB said ${exact.status}`);
    if (!record) {
      const found = await lrclib(`/search?${query({ artist_name: artist, track_name: track.name })}`);
      if (!found.ok) throw new Error(`LRCLIB said ${found.status}`);
      const hits = found.json();
      if (!Array.isArray(hits)) throw new Error("LRCLIB sent search results that aren't a list");
      const distance = (hit) => Math.abs((hit.duration ?? 0) - seconds);
      record = hits.map(readRecord).filter((hit) => hit !== null).sort((a, b) => distance(a) - distance(b))[0] ?? null;
    }
    const parsed = record ? parseLrc(record.syncedLyrics) : [];
    const lines = parsed.length ? parsed : null;
    if (generation !== cacheGeneration) return lines;
    lyricsCache.set(key, lines);
    if (lyricsCache.size > LYRICS_KEPT) {
      const oldest = lyricsCache.keys().next().value;
      if (oldest !== void 0) lyricsCache.delete(oldest);
    }
    return lines;
  }
  var failedFor;
  var retryAt = 0;
  var loads = 0;
  async function loadLyrics() {
    const track = state?.item;
    if (!DRAWS || !track || !settings.showSpotifyLyrics) return;
    const key = trackKey(track);
    if (key === lyricsFor || key === failedFor && Date.now() < retryAt) return;
    const mine = ++loads;
    lyricsFor = key;
    try {
      const found = await fetchLyrics(track);
      if (mine === loads) shown = { key, lines: found };
    } catch (err) {
      phoenix.log.warn("music-controls: lyrics:", err);
      if (mine === loads) {
        lyricsFor = void 0;
        failedFor = key;
        retryAt = Math.max(Date.now() + LYRICS_RETRY_MS, lrclibPausedUntil);
      }
    }
  }
  function currentLine() {
    const note = settings.showMusicNoteOnNoLyrics ? "\u266A" : "";
    const track = state?.item;
    const lyrics = track && shown?.key === trackKey(track) ? shown.lines : null;
    if (!lyrics) return { now: note, next: "" };
    const at = position() - (Number(settings.lyricDelay) || 0);
    let index = -1;
    lyrics.forEach((line, i) => {
      if (line.time <= at) index = i;
    });
    const text = (i) => {
      const line = lyrics[i]?.text;
      return line === void 0 ? "" : line === "" || line === "\u266A" ? "\u266A" : line;
    };
    return { now: index < 0 ? note : text(index), next: text(index + 1) };
  }
  var svg = (path) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${path}"/></svg>`;
  var ICONS = {
    shuffle: svg(
      "M10.59 9.17 5.41 4 4 5.41l5.17 5.17zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4zm.33 9.41-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04z"
    ),
    previous: svg("M6 6h2v12H6zm3.5 6 8.5 6V6z"),
    play: svg("M8 5v14l11-7z"),
    pause: svg("M6 19h4V5H6zm8-14v14h4V5z"),
    next: svg("M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"),
    repeat: svg("M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z"),
    repeatOne: svg("M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2zm-4-2V9h-1l-2 1v1h1.5v4z")
  };
  var player;
  var lyricsPanel;
  function press(run) {
    return () => {
      void (async () => {
        try {
          await run();
          await phoenix.sleep(400);
          await refresh();
        } catch (err) {
          phoenix.ui.toast(message(err));
        }
      })();
    };
  }
  var MARQUEE_MS = 150;
  var MARQUEE_HOLD = Math.round(2e3 / MARQUEE_MS);
  var MARQUEE_GAP = "     ";
  var marqueeStep = 0;
  var marqueeFor;
  function overflows(text) {
    return [...text].length > WRAP_CHARS;
  }
  function marquee(text) {
    if (!overflows(text)) return text;
    const loop = [...text, ...MARQUEE_GAP];
    const offset = Math.max(0, marqueeStep % (loop.length + MARQUEE_HOLD) - MARQUEE_HOLD);
    return [...loop, ...loop].slice(offset, offset + WRAP_CHARS).join("");
  }
  function playerText(track) {
    const album = track.album?.name;
    return { title: track.name, subtitle: `by ${artists(track)}${album ? ` \xB7 on ${album}` : ""}` };
  }
  function playerContent() {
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
        end: clock(track.duration_ms)
      },
      buttons: [
        { label: "Shuffle", icon: ICONS.shuffle, active: state.shuffle_state, onPress: press(actions.shuffle) },
        { label: "Previous", icon: ICONS.previous, onPress: press(actions.previous) },
        {
          label: state.is_playing ? "Pause" : "Play",
          icon: state.is_playing ? ICONS.pause : ICONS.play,
          onPress: press(actions.toggle)
        },
        { label: "Next", icon: ICONS.next, onPress: press(actions.next) },
        {
          label: "Repeat",
          icon: state.repeat_state === "track" ? ICONS.repeatOne : ICONS.repeat,
          active: state.repeat_state !== "off",
          onPress: press(actions.repeat)
        }
      ]
    };
  }
  var WRAP_CHARS = 30;
  function wrap(text) {
    const lines = [];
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
  function lyricsContent() {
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
    const blank = { title: "" };
    const add = (on) => on ? phoenix.ui.addUserPanel(blank) : void 0;
    if (settings.lyricsPosition === "above") {
      lyricsPanel = add(settings.showSpotifyLyrics);
      player = add(settings.showSpotifyControls);
    } else {
      player = add(settings.showSpotifyControls);
      lyricsPanel = add(settings.showSpotifyLyrics);
    }
    player?.update(null);
    lyricsPanel?.update(null);
    lyricsFor = void 0;
    void loadLyrics().then(draw);
  }
  var running = true;
  phoenix.onUnload(() => {
    running = false;
  });
  async function watch() {
    if (!DRAWS) {
      phoenix.log.info("music-controls: the player only draws on desktop");
      return;
    }
    let nextCheck = 0;
    let reported;
    while (running) {
      if (settings.showSpotifyControls || settings.showSpotifyLyrics) {
        if (Date.now() >= nextCheck) {
          nextCheck = Date.now() + POLL_MS;
          try {
            if (await refresh()) reported = void 0;
          } catch (err) {
            state = null;
            noteActivity();
            draw();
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
  async function scroll() {
    if (!DRAWS) return;
    let due = Date.now();
    while (running) {
      due += MARQUEE_MS;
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
})();
