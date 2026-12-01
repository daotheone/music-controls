#!/usr/bin/env python3
"""Serves the active MPRIS media player on 127.0.0.1 for the music-controls plugin.

Sunbird plugins can't reach D-Bus, only HTTP, so this answers:

  GET  /player                       the chosen player's state as JSON, 204 when none runs
  POST /play-pause | /next | /previous
  POST /seek?position_ms=N
  POST /shuffle?state=true|false
  POST /loop?state=None|Track|Playlist

Every request must carry an `X-Music-Controls` header and a loopback Host, so web
pages open in a browser can't drive it.

Needs PyGObject (`python3-gobject` on Fedora, `python3-gi` on Debian/Ubuntu).
"""

import argparse
import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, unquote, urlsplit

import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

PREFIX = "org.mpris.MediaPlayer2."
PATH = "/org/mpris/MediaPlayer2"
ROOT = "org.mpris.MediaPlayer2"
PLAYER = "org.mpris.MediaPlayer2.Player"
PROPS = "org.freedesktop.DBus.Properties"
TIMEOUT_MS = 1500
LOOPS = ("None", "Track", "Playlist")


class BridgeError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class Mpris:
    def __init__(self, ignore, prefer):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.ignore = [word.lower() for word in ignore]
        self.prefer = [word.lower() for word in prefer]
        self.current = None

    def call(self, name, iface, method, args=None, reply=None):
        try:
            result = self.bus.call_sync(
                name, PATH, iface, method, args,
                GLib.VariantType(reply) if reply else None,
                Gio.DBusCallFlags.NONE, TIMEOUT_MS, None,
            )
        except GLib.Error as err:
            raise BridgeError(502, f"The player refused: {err.message}") from err
        return result.unpack() if result is not None else None

    def get(self, name, iface, prop):
        return self.call(name, PROPS, "Get", GLib.Variant("(ss)", (iface, prop)), "(v)")[0]

    def get_all(self, name, iface):
        return self.call(name, PROPS, "GetAll", GLib.Variant("(s)", (iface,)), "(a{sv})")[0]

    def set(self, name, prop, variant):
        self.call(name, PROPS, "Set", GLib.Variant("(ssv)", (PLAYER, prop, variant)))

    def names(self):
        listed = self.bus.call_sync(
            "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
            "ListNames", None, GLib.VariantType("(as)"), Gio.DBusCallFlags.NONE, TIMEOUT_MS, None,
        ).unpack()[0]
        found = sorted(n for n in listed if n.startswith(PREFIX))
        return [n for n in found if not any(word in n.lower() for word in self.ignore)]

    def status(self, name):
        try:
            return self.get(name, PLAYER, "PlaybackStatus")
        except BridgeError:
            return "Stopped"

    def rank(self, name):
        lowered = name.lower()
        return next((i for i, word in enumerate(self.prefer) if word in lowered), len(self.prefer))

    def choose(self):
        """The playing player, sticking with the last one while it still plays or nothing else
        does, so two paused players don't trade places."""
        names = self.names()
        if not names:
            self.current = None
            return None
        statuses = {name: self.status(name) for name in names}
        playing = sorted((n for n in names if statuses[n] == "Playing"), key=self.rank)
        if self.current in playing:
            return self.current
        if playing:
            self.current = playing[0]
        elif self.current not in names:
            paused = [n for n in names if statuses[n] == "Paused"]
            self.current = sorted(paused or names, key=self.rank)[0]
        return self.current

    def require(self):
        name = self.choose()
        if name is None:
            raise BridgeError(404, "No media player is running.")
        return name

    def position_us(self, name):
        # Players cache nothing for Position, so Get asks afresh.
        try:
            return int(self.get(name, PLAYER, "Position"))
        except (BridgeError, TypeError, ValueError):
            return 0

    def state(self):
        name = self.choose()
        if name is None:
            return None
        props = self.get_all(name, PLAYER)
        try:
            identity = self.get(name, ROOT, "Identity")
        except BridgeError:
            identity = name[len(PREFIX):].split(".")[0]
        meta = props.get("Metadata") or {}
        title = meta.get("xesam:title") or ""
        url = meta.get("xesam:url") or ""
        if not title and url:
            title = unquote(urlsplit(url).path.rsplit("/", 1)[-1])
        artists = meta.get("xesam:artist") or []
        if isinstance(artists, str):
            artists = [artists]
        length = meta.get("mpris:length")
        loop = props.get("LoopStatus")
        shuffle = props.get("Shuffle")
        return {
            "player": name[len(PREFIX):],
            "identity": identity,
            "status": props.get("PlaybackStatus", "Stopped"),
            "rate": float(props.get("Rate", 1.0) or 1.0),
            "position_ms": self.position_us(name) // 1000,
            "length_ms": int(length) // 1000 if isinstance(length, int) and length > 0 else None,
            "track_id": meta.get("mpris:trackid"),
            "title": title,
            "artists": [a for a in artists if isinstance(a, str) and a],
            "album": meta.get("xesam:album") or None,
            "shuffle": shuffle if isinstance(shuffle, bool) else None,
            "loop": loop if loop in LOOPS else None,
            "can_go_next": bool(props.get("CanGoNext", True)),
            "can_go_previous": bool(props.get("CanGoPrevious", True)),
            "can_seek": bool(props.get("CanSeek", False)),
        }

    def act(self, action, query):
        name = self.require()
        if action == "play-pause":
            self.call(name, PLAYER, "PlayPause")
        elif action == "next":
            self.call(name, PLAYER, "Next")
        elif action == "previous":
            self.call(name, PLAYER, "Previous")
        elif action == "seek":
            target_us = int(query.get("position_ms", ["0"])[0]) * 1000
            track = self.get_all(name, PLAYER).get("Metadata", {}).get("mpris:trackid")
            if track and track != "/org/mpris/MediaPlayer2/TrackList/NoTrack":
                self.call(name, PLAYER, "SetPosition", GLib.Variant("(ox)", (track, target_us)))
            else:
                offset = target_us - self.position_us(name)
                self.call(name, PLAYER, "Seek", GLib.Variant("(x)", (offset,)))
        elif action == "shuffle":
            self.set(name, "Shuffle", GLib.Variant("b", query.get("state", [""])[0] == "true"))
        elif action == "loop":
            loop = query.get("state", [""])[0]
            if loop not in LOOPS:
                raise BridgeError(400, f"Loop state must be one of {', '.join(LOOPS)}.")
            self.set(name, "LoopStatus", GLib.Variant("s", loop))
        else:
            raise BridgeError(404, f"No such action: {action}")


def serve(port, mpris):
    hosts = {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}

    class Handler(BaseHTTPRequestHandler):
        server_version = "mpris-bridge"

        def log_message(self, *args):
            pass

        def send(self, status, body=None):
            data = b"" if body is None else json.dumps(body).encode()
            self.send_response(status)
            if body is not None:
                self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def guarded(self, run):
            if self.headers.get("host", "").lower() not in hosts or "x-music-controls" not in self.headers:
                return self.send(403, {"error": "Not from the music-controls plugin."})
            try:
                run()
            except BridgeError as err:
                self.send(err.status, {"error": str(err)})
            except (GLib.Error, ValueError) as err:
                self.send(500, {"error": str(err)})

        def do_GET(self):
            def run():
                if urlsplit(self.path).path != "/player":
                    raise BridgeError(404, "Not found.")
                state = mpris.state()
                self.send(204) if state is None else self.send(200, state)
            self.guarded(run)

        def do_POST(self):
            def run():
                url = urlsplit(self.path)
                mpris.act(url.path.strip("/"), parse_qs(url.query))
                self.send(204)
            self.guarded(run)

    server = HTTPServer(("127.0.0.1", port), Handler)
    print(f"mpris-bridge listening on http://127.0.0.1:{port}", file=sys.stderr)
    server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--port", type=int, default=7843)
    parser.add_argument(
        "--ignore", default="",
        help="comma-separated words; players whose bus name contains one are skipped, like firefox,chromium",
    )
    parser.add_argument(
        "--prefer", default="",
        help="comma-separated words, best first; breaks ties when several players play, like spotify,mpv",
    )
    args = parser.parse_args()
    split = lambda text: [w.strip() for w in text.split(",") if w.strip()]
    try:
        serve(args.port, Mpris(split(args.ignore), split(args.prefer)))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
