#!/bin/bash
set -eu
umask 077
export XAUTHORITY=/run/hakimi-screen/xauth
touch "$XAUTHORITY"
xauth add "$DISPLAY" . "$(mcookie)"
Xvfb "$DISPLAY" -screen 0 1320x880x24 -nolisten tcp -auth "$XAUTHORITY" &
xpid=$!
for i in {1..60}; do [ -S "/tmp/.X11-unix/X${DISPLAY#:}" ] && break; sleep 0.1; done
openbox --sm-disable &
wait "$xpid"
