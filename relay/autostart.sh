#!/bin/sh
# Installs or removes a LaunchAgent that starts the HeadsUp relay at login.
#   ./autostart.sh install    — install and start
#   ./autostart.sh restart    — restart after granting Full Disk Access
#   ./autostart.sh uninstall  — stop and remove
#   ./autostart.sh status     — show state and the last log lines
set -eu

LABEL="app.headsup.relay"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/headsup-relay.log"
DIR="$(cd "$(dirname "$0")" && pwd)"
PY="$(/usr/bin/python3 -c 'import sys; print(sys.executable)')"

# say "English text" "Русский текст"
say() {
  case "${LANG:-}" in ru*) echo "$2" ;; *) echo "$1" ;; esac
}

case "${1:-}" in
  install)
    mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
    cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PY</string>
    <string>$DIR/relay.py</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PYTHONUNBUFFERED</key><string>1</string>
    <key>LANG</key><string>${LANG:-en_US.UTF-8}</string>
  </dict>
</dict>
</plist>
PLIST
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    say "Installed: the relay now starts when you log in." "Установлено: relay будет запускаться при входе в систему."
    say "Log: $LOG" "Лог: $LOG"
    echo
    say "IMPORTANT: the background relay needs its own Full Disk Access (the terminal's access is not inherited)." \
        "ВАЖНО: фоновому relay нужен свой Full Disk Access (доступ терминала не наследуется)."
    say "System Settings → Privacy & Security → Full Disk Access → “+”, press Cmd+Shift+G and paste:" \
        "Системные настройки → Конфиденциальность и безопасность → Полный доступ к диску → «+», нажмите Cmd+Shift+G и вставьте путь:"
    echo "  $PY"
    say "Then run: ./autostart.sh restart" "Затем: ./autostart.sh restart"
    ;;
  restart)
    launchctl kickstart -k "gui/$(id -u)/$LABEL"
    say "Restarted." "Перезапущено."
    ;;
  uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    say "Autostart removed." "Автозапуск удалён."
    ;;
  status)
    launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -E "state|pid" || say "Not running." "Не запущен."
    [ -f "$LOG" ] && tail -n 8 "$LOG"
    ;;
  *)
    say "Usage: $0 install|restart|uninstall|status" "Использование: $0 install|restart|uninstall|status"
    exit 1
    ;;
esac
