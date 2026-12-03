#!/bin/zsh
# Reopen Dia with the Apply Engine's launch settings. Double-click in Finder.
#  --remote-debugging-port=9223   lets Claude Code watch and drive extension runs from the terminal
#  --disable-background-timer-throttling / --disable-backgrounding-occluded-windows /
#  --disable-renderer-backgrounding   keep an application window working at full speed while it
#                                     sits behind other windows (belt-and-braces: the extension's
#                                     own waits already survive throttling)
# Dia reads launch flags only when it starts, so a running Dia is asked to quit first; your tabs
# and spaces come back on relaunch.
FLAGS=(--remote-debugging-port=9223 --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding)
if pgrep -xq Dia; then
  answer=$(osascript -e 'button returned of (display dialog "Quit and reopen Dia with Apply Engine settings? Your tabs come back." buttons {"Cancel", "Reopen Dia"} default button "Reopen Dia")' 2>/dev/null)
  [[ "$answer" == "Reopen Dia" ]] || exit 0
  osascript -e 'tell application "Dia" to quit'
  for i in {1..40}; do pgrep -xq Dia || break; sleep 0.5; done
fi
open -a Dia --args "${FLAGS[@]}"
