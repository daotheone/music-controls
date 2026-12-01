// @description Media controls and lyrics above your account for any player, Linux only (MPRIS)
// @version 0.2.0
// @author verstummter
// @min-sunbird 2026.11.29.2238
// @permissions http
"use strict";
(() => {
  // src/index.ts
  var LYRICS = "https://lrclib.net/api";
  var DEFAULT_PORT = 7843;
  var POLL_MS = 2e3;
  var TICK_MS = 1e3;
  var BACKOFF_MS = 15e3;
  var LYRICS_KEPT = 20;
  var LYRICS_RETRY_MS = 6e4;
  var LRCLIB_PAUSE_MS = 6e4;
  var DRAWS = phoenix.platform === "linux";
  var LOOPS = ["None", "Playlist", "Track"];
  var STATUSES = ["Playing", "Paused", "Stopped"];
  var isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  var isString = (value) => typeof value === "string";
  function optional(value, check, what) {
    if (value === null || value === void 0) return null;
    if (!check(value)) throw new Error(`The bridge sent a ${what} this plugin can't read`);
    return value;
  }
  function readPlayer(value) {
    if (!isObject(value)) throw new Error("The bridge sent a player state that isn't an object");
    const { player: player2, identity, status, rate, position_ms, title, artists: artists2 } = value;
    if (!isString(player2) || !isString(identity) || !STATUSES.includes(status) || typeof position_ms !== "number" || !isString(title) || !Array.isArray(artists2) || !artists2.every(isString)) {
      throw new Error("The bridge sent a player state this plugin can't read");
    }
    const duration_ms = optional(value.length_ms, (v) => typeof v === "number", "length");
    const album = optional(value.album, isString, "album");
    const item = title || artists2.length ? { name: title || identity, duration_ms, artists: artists2, album } : null;
    return {
      player: player2,
      identity,
      is_playing: status === "Playing",
      rate: typeof rate === "number" && rate > 0 ? rate : 1,
      progress_ms: position_ms,
      shuffle: optional(value.shuffle, (v) => typeof v === "boolean", "shuffle state"),
      loop: optional(value.loop, (v) => LOOPS.includes(v), "loop state"),
      can_go_next: value.can_go_next !== false,
      can_go_previous: value.can_go_previous !== false,
      can_seek: value.can_seek === true,
      item
    };
  }
  var settings = phoenix.settings.define({
    bridgePort: {
      type: "number",
      title: "Bridge port",
      description: "The port mpris-bridge.py listens on (its --port)",
      default: DEFAULT_PORT,
      onChange: () => {
        reported = void 0;
        nextCheck = 0;
      }
    },
    showControls: {
      type: "switch",
      title: "Show media controls",
      description: "The player above your account",
      default: true,
      onChange: () => rebuild()
    },
    showLyrics: {
      type: "switch",
      title: "Show lyrics",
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
      description: "Hide the panels once playback has been paused or stopped this long",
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
  var BridgeError = class extends Error {
  };
  function bridgeUrl(route) {
    const port = Math.trunc(Number(settings.bridgePort)) || DEFAULT_PORT;
    return `http://127.0.0.1:${port}${route}`;
  }
  async function request(method, route) {
    try {
      return await phoenix.fetch(bridgeUrl(route), { method, headers: { "x-music-controls": "1" } });
    } catch (err) {
      phoenix.log.info("music-controls: bridge unreachable:", err);
      throw new BridgeError(`Can't reach mpris-bridge.py at ${bridgeUrl("")}. Is it running?`);
    }
  }
  function failure(res) {
    let detail = "";
    try {
      const body = res.json();
      if (isObject(body) && isString(body.error)) detail = body.error;
    } catch {
    }
    return new BridgeError(detail || `The bridge said ${res.status}.`);
  }
  async function control(route) {
    const res = await request("POST", route);
    if (!res.ok) throw failure(res);
  }
  async function fetchPlayer() {
    const res = await request("GET", "/player");
    if (res.status === 204) return null;
    if (!res.ok) throw failure(res);
    return readPlayer(res.json());
  }
  function message(err) {
    if (err instanceof BridgeError) return err.message;
    phoenix.log.error("music-controls:", err);
    return "Something went wrong talking to the media player, see the log.";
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
    const elapsed = state.is_playing ? Math.max(0, Date.now() - fetchedAt) * state.rate : 0;
    const at = state.progress_ms + elapsed;
    return state.item.duration_ms ? Math.min(state.item.duration_ms, at) : at;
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
    toggle: () => control("/play-pause"),
    next: () => control("/next"),
    previous: () => settings.previousButtonRestartsTrack && state?.can_seek && position() > 3e3 ? control("/seek?position_ms=0") : control("/previous"),
    shuffle: () => control(`/shuffle?state=${!state?.shuffle}`),
    repeat: () => {
      const now = LOOPS.indexOf(state?.loop ?? "None");
      return control(`/loop?state=${LOOPS[(now + 1) % LOOPS.length]}`);
    }
  };
  function clock(ms) {
    const total = Math.max(0, Math.floor(ms / 1e3));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total % 3600 / 60);
    const seconds = String(total % 60).padStart(2, "0");
    return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
  }
  function artists(track) {
    return track.artists.join(", ");
  }
  var lyricsCache = /* @__PURE__ */ new Map();
  var cacheGeneration = 0;
  var shown;
  var lyricsFor;
  var lrclibPausedUntil = 0;
  function trackKey(track) {
    return `${artists(track)} ${track.name} ${track.album ?? ""} ${track.duration_ms ?? ""}`;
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
    const artist = track.artists[0] ?? "";
    const seconds = track.duration_ms ? track.duration_ms / 1e3 : null;
    let record = null;
    if (artist && seconds !== null) {
      const exact = await lrclib(
        `/get?${query({
          artist_name: artist,
          track_name: track.name,
          album_name: track.album ?? "",
          duration: String(Math.round(seconds))
        })}`
      );
      if (exact.ok) record = readRecord(exact.json());
      else if (exact.status !== 404) throw new Error(`LRCLIB said ${exact.status}`);
    }
    if (!record) {
      const search = artist ? query({ artist_name: artist, track_name: track.name }) : query({ q: track.name });
      const found = await lrclib(`/search?${search}`);
      if (!found.ok) throw new Error(`LRCLIB said ${found.status}`);
      const hits = found.json();
      if (!Array.isArray(hits)) throw new Error("LRCLIB sent search results that aren't a list");
      const distance = (hit) => seconds === null ? 0 : Math.abs((hit.duration ?? 0) - seconds);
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
    if (!DRAWS || !track || !settings.showLyrics) return;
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
          await phoenix.sleep(250);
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
    const parts = [];
    if (track.artists.length) parts.push(`by ${artists(track)}`);
    if (track.album) parts.push(`on ${track.album}`);
    if (state) parts.push(`in ${state.identity}`);
    return { title: track.name, subtitle: parts.join(" \xB7 ") };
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
    const buttons = [];
    if (state.shuffle !== null) {
      buttons.push({ label: "Shuffle", icon: ICONS.shuffle, active: state.shuffle, onPress: press(actions.shuffle) });
    }
    if (state.can_go_previous || state.can_seek) {
      buttons.push({ label: "Previous", icon: ICONS.previous, onPress: press(actions.previous) });
    }
    buttons.push({
      label: state.is_playing ? "Pause" : "Play",
      icon: state.is_playing ? ICONS.pause : ICONS.play,
      onPress: press(actions.toggle)
    });
    if (state.can_go_next) buttons.push({ label: "Next", icon: ICONS.next, onPress: press(actions.next) });
    if (state.loop !== null) {
      buttons.push({
        label: "Repeat",
        icon: state.loop === "Track" ? ICONS.repeatOne : ICONS.repeat,
        active: state.loop !== "None",
        onPress: press(actions.repeat)
      });
    }
    const length = track.duration_ms;
    return {
      title: marquee(title),
      subtitle: subtitle ? marquee(subtitle) : void 0,
      // A stream or a player that doesn't say how long the track is gets no bar.
      progress: length ? { value: at / length, start: clock(at), end: clock(length) } : void 0,
      buttons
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
    player?.update(settings.showControls ? playerContent() : null);
    lyricsPanel?.update(settings.showLyrics ? lyricsContent() : null);
  }
  function rebuild() {
    player?.();
    lyricsPanel?.();
    const blank = { title: "" };
    const add = (on) => on && DRAWS ? phoenix.ui.addUserPanel(blank) : void 0;
    if (settings.lyricsPosition === "above") {
      lyricsPanel = add(settings.showLyrics);
      player = add(settings.showControls);
    } else {
      player = add(settings.showControls);
      lyricsPanel = add(settings.showLyrics);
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
  var nextCheck = 0;
  var reported;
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
            if (await refresh()) reported = void 0;
          } catch (err) {
            state = null;
            noteActivity();
            draw();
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
  async function scroll() {
    if (!DRAWS) return;
    let due = Date.now();
    while (running) {
      due += MARQUEE_MS;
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
})();
