# music-controls

A [Sunbird](https://github.com/sunbird-tools/sunbird) plugin that puts Spotify controls and synced lyrics above your account at the bottom of the channel list. Ported from Equicord's MusicControls.

- the song, artists and album, with a seek bar and the elapsed and total time
- shuffle, previous, play/pause, next and repeat (shuffle and repeat light up when they're on)
- synced lyrics from [LRCLIB](https://lrclib.net), the current line over the next one, above or below the player
- hides itself after you've been paused for a while (you pick how long)
- follows your Discord theme

## Not possible yet

These need things Sunbird doesn't give plugins yet, so they may come once it does:

- album art (plugins can't draw images in panels yet)
- seeking by clicking the bar, and a volume slider (no clickable bars or sliders yet)
- controls that only show on hover (plugins can't tell when you're hovering)
- opening the song in the Spotify app (only web and Discord links can be opened)
- Tidal support (needs a connection type plugins don't have yet)
- phones (the panel only exists on desktop)

## Install

Needs Sunbird `2026.11.29.2238` or newer, on desktop (Windows, Linux or macOS). Older builds refuse to load it.

In Discord go to Settings → Sunbird, choose to install a plugin from a URL and paste:

```
https://raw.githubusercontent.com/verstummter/music-controls/main/music-controls.js
```

Connect Spotify under User Settings → Connections first. Spotify only lets Premium accounts use the playback controls.

## Settings

Show Spotify controls, show lyrics, lyrics position, music note when a song has no lyrics, lyric delay, previous restarts the song, hide when idle, and purge the lyrics cache.

## Permissions

- `discord`: two read-only requests, your connections (to find the Spotify account) and its access token, the same ones Discord's own Spotify integration makes
- `http`: Spotify's player API, and LRCLIB for lyrics. LRCLIB only gets the song's title, artist, album and length.

## Building

```
npm install
npm run types   # fetches Sunbird's phoenix.d.ts
npm run check
npm run build   # writes music-controls.js
```

## License

GPL-3.0-or-later, like Equicord's original.
