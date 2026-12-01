# music-controls

A [Sunbird](https://github.com/sunbird-tools/sunbird) plugin that puts media controls and synced lyrics above your account at the bottom of the channel list, for whatever is playing on your Linux desktop: Spotify, a YouTube tab in Firefox or Chromium, mpv, VLC, Rhythmbox, and anything else that speaks [MPRIS](https://specifications.freedesktop.org/mpris-spec/latest/). Ported from Equicord's MusicControls.

- the song, artists, album and which app is playing, with a seek bar and the elapsed and total time
- shuffle, previous, play/pause, next and repeat, for the players that support each (shuffle and repeat light up when they're on)
- synced lyrics from [LRCLIB](https://lrclib.net), the current line over the next one, above or below the player
- hides itself after you've been paused for a while (you pick how long)
- follows your Discord theme

When several players are open it shows the one that's playing, and sticks with it until another starts while it's stopped.

## How it works

Plugins can't reach D-Bus, where MPRIS lives, only HTTP. So a small helper, [`bridge/mpris-bridge.py`](bridge/mpris-bridge.py), reads the active player over D-Bus and serves it on `http://127.0.0.1:7843`, and the plugin asks it every couple of seconds. The helper only listens on your own machine and only answers requests carrying the plugin's header, so web pages open in your browser can't drive it.

## Not possible yet

These need things Sunbird doesn't give plugins yet, so they may come once it does:

- album art (plugins can't draw images in panels yet)
- seeking by clicking the bar, and a volume slider (no clickable bars or sliders yet)
- controls that only show on hover (plugins can't tell when you're hovering)
- Windows and macOS (MPRIS is Linux's; they'd need their own bridge)
- phones (the panel only exists on desktop)

## Install

Needs Linux, Sunbird `2026.11.29.2238` or newer, Python 3 and PyGObject (`python3-gobject` on Fedora, `python3-gi` on Debian and Ubuntu, `python-gobject` on Arch; most desktops already have it).

1. Install the bridge as a user service that starts with your session:

   ```sh
   git clone https://github.com/verstummter/music-controls.git
   music-controls/bridge/install.sh
   ```

   Run `install.sh` again to update it, or `install.sh --uninstall` to remove it.

2. In Discord go to Settings → Sunbird, choose to install a plugin from a URL and paste:

   ```
   https://raw.githubusercontent.com/verstummter/music-controls/main/music-controls.js
   ```

   or install `music-controls.js` from the cloned folder as a file.

### Bridge options

Add these to the `ExecStart` line of `~/.config/systemd/user/mpris-bridge.service`, then run `systemctl --user daemon-reload && systemctl --user restart mpris-bridge`:

- `--ignore firefox,chromium`: skip players whose bus name contains one of these words
- `--prefer spotify,mpv`: when several play at once, pick these first, best first
- `--port 7843`: the port to listen on; set the plugin's "Bridge port" to match

`systemctl --user status mpris-bridge` and `journalctl --user -u mpris-bridge` show whether it runs and why not.

## Settings

Bridge port, show media controls, show lyrics, lyrics position, music note when a song has no lyrics, lyric delay, previous restarts the song, hide when idle, and purge the lyrics cache.

## Permissions

- `http`: the bridge on `127.0.0.1`, and LRCLIB for lyrics. LRCLIB only gets the song's title, artist, album and length.

## Building

```
npm install
npm run types   # fetches Sunbird's phoenix.d.ts
npm run check
npm run build   # writes music-controls.js
```

## License

GPL-3.0-or-later, like Equicord's original.
