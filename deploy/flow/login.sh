#!/bin/bash
# Run once from an interactive root terminal over an SSH localhost tunnel.
set -euo pipefail
umask 077
cd /opt/hakimi-flow
if [[ $EUID -ne 0 || ! -t 1 ]]; then echo "Needs an interactive root terminal" >&2; exit 1; fi
for unit in hakimi-login hakimi-web hakimi-vnc hakimi-flow.socket hakimi-flow.service; do
  if systemctl is-active --quiet "$unit"; then echo "Stop $unit first" >&2; exit 1; fi
done
systemctl start hakimi-screen
runtime=/run/hakimi-screen
cleanup() {
  systemctl stop hakimi-web hakimi-vnc hakimi-login >/dev/null 2>&1 || true
  [[ ! -S $runtime/vnc ]] || unlink "$runtime/vnc"
  [[ ! -f $runtime/login-pass ]] || unlink "$runtime/login-pass"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
if [[ -S $runtime/vnc ]]; then unlink "$runtime/vnc"; fi
if [[ -f $runtime/login-pass ]]; then unlink "$runtime/login-pass"; fi
# Serve a single bundle over high-latency SSH. The noVNC client needs no video decoding.
web=/usr/share/novnc
page='vnc.html?autoconnect=1&resize=scale'
if command -v webpack >/dev/null && [[ -f /usr/share/novnc/core/rfb.js ]]; then
  web=$(sudo -Hu hakimiflow mktemp -d "$runtime/web.XXXXXXXX")
  sudo -Hu hakimiflow webpack --entry ./desktop-entry.js --output-path "$web" --output-filename desktop.js --mode production >/dev/null
  sudo -Hu hakimiflow python3 - "$web" <<'PY'
from pathlib import Path
import sys
web = Path(sys.argv[1])
html = Path('desktop.html').read_text()
bundle = (web/'desktop.js').read_text().replace('</script>',r'<\/script>')
(web/'connect.html').write_text(html.replace('<script src="/desktop.js"></script>', '<script>'+bundle+'</script>'))
PY
  page=connect.html
fi
sudo -Hu hakimiflow bash -c 'umask 077; python3 -c "import secrets;print(secrets.token_urlsafe(6))" > /run/hakimi-screen/login-pass'
run=(systemd-run --quiet --collect -p User=hakimiflow -p RuntimeMaxSec=3600 -p UMask=0077)
"${run[@]}" --unit=hakimi-vnc -p RestrictAddressFamilies=AF_UNIX -p PrivateNetwork=yes \
  /usr/bin/x11vnc -display :87 -auth "$runtime/xauth" -unixsock "$runtime/vnc" \
  -rfbport 0 -no6 -forever -noxdamage -noclipboard -passwdfile "$runtime/login-pass"
"${run[@]}" --unit=hakimi-web /usr/bin/websockify --web="$web" \
  --unix-target="$runtime/vnc" 127.0.0.1:16087
sleep 2
systemctl is-active --quiet hakimi-web && systemctl is-active --quiet hakimi-vnc || exit 1
echo "http://127.0.0.1:16087/$page"
printf 'Temporary desktop password: '
sudo -Hu hakimiflow cat "$runtime/login-pass"
"${run[@]}" --wait --unit=hakimi-login --setenv=DISPLAY=:87 \
  --setenv=XAUTHORITY="$runtime/xauth" --setenv=XDG_RUNTIME_DIR="$runtime" \
  --working-directory=/var/lib/hakimi-flow /opt/hakimi-flow/flow-mcp login \
  --timeout 3500 --no-frontend-pin --no-compat-update --chrome /usr/bin/google-chrome --json
cleanup
trap - EXIT
sudo -Hu hakimiflow env DISPLAY=:87 XAUTHORITY="$runtime/xauth" XDG_RUNTIME_DIR="$runtime" \
  /usr/bin/node /opt/hakimi-flow/init.mjs --create
systemctl enable --now hakimi-flow.socket
