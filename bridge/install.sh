#!/bin/sh
# Installs mpris-bridge.py as a systemd user service that starts with your desktop session.
# Run it again to update; pass --uninstall to remove it.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
bin="$HOME/.local/bin/mpris-bridge.py"
unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/mpris-bridge.service"

if [ "${1:-}" = "--uninstall" ]; then
  systemctl --user disable --now mpris-bridge.service 2>/dev/null || true
  rm -f "$bin" "$unit"
  systemctl --user daemon-reload
  echo "mpris-bridge removed."
  exit 0
fi

if [ "$(uname -s)" != "Linux" ]; then
  echo "mpris-bridge needs Linux: MPRIS is a Linux desktop interface." >&2
  exit 1
fi

if ! python3 -c 'import gi; gi.require_version("Gio", "2.0")' 2>/dev/null; then
  echo "mpris-bridge needs PyGObject. Install it, then run this again:" >&2
  echo "  Fedora:        sudo dnf install python3-gobject" >&2
  echo "  Debian/Ubuntu: sudo apt install python3-gi" >&2
  echo "  Arch:          sudo pacman -S python-gobject" >&2
  exit 1
fi

install -Dm755 "$here/mpris-bridge.py" "$bin"
install -Dm644 "$here/mpris-bridge.service" "$unit"
systemctl --user daemon-reload
systemctl --user enable mpris-bridge.service
systemctl --user restart mpris-bridge.service

echo "mpris-bridge is running on http://127.0.0.1:7843 and starts with your session."
echo "Options like --ignore firefox or --port go on the ExecStart line of $unit"
