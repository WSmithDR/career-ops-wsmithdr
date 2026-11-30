#!/usr/bin/env bash
# enable-auto-run.sh — deja career-ops corriendo en automático (sin sesión OpenCode).
# Uso:
#   bash scripts/enable-auto-run.sh                        # instala/actualiza systemd timer (pide sudo)
#   bash scripts/enable-auto-run.sh --run-now              # además dispara una corrida inmediata
#   bash scripts/enable-auto-run.sh --remove-cron-duplicate # quita la línea auto-run de crontab
#   bash scripts/enable-auto-run.sh --verify-only          # solo verifica estado actual
#   bash scripts/enable-auto-run.sh --dry-run              # muestra lo que haría
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DRY_RUN=0
RUN_NOW=0
REMOVE_CRON_DUP=0
VERIFY_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --run-now) RUN_NOW=1 ;;
    --remove-cron-duplicate) REMOVE_CRON_DUP=1 ;;
    --verify-only) VERIFY_ONLY=1 ;;
    -h|--help)
      sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Unknown arg: $arg" >&2; exit 1 ;;
  esac
done

run() { if [ "$DRY_RUN" -eq 1 ]; then echo "[dry-run] $*"; else "$@"; fi; }

# ── Resolver node ─────────────────────────────────────────────────────
NODE_PATH=""
for cand in \
  "$(command -v node 2>/dev/null || true)" \
  /usr/bin/node /usr/local/bin/node /opt/node/bin/node; do
  if [ -n "$cand" ] && [ -x "$cand" ]; then NODE_PATH="$cand"; break; fi
done
if [ -z "$NODE_PATH" ]; then
  NODE_PATH="$(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1 || true)"
fi
if [ -z "$NODE_PATH" ] || [ ! -x "$NODE_PATH" ]; then
  echo "ERROR: no encontré node. Ejecuta: which node" >&2; exit 1
fi
echo "==> Node: $NODE_PATH"

SVC_SRC="$REPO_DIR/config/career-ops-scan.service"
TIMER_SRC="$REPO_DIR/config/career-ops-scan.timer"
LOCK_FILE="$REPO_DIR/data/.auto-run.flock"
mkdir -p "$REPO_DIR/data"

verify() {
  echo
  echo "==> Verificación"
  local ok=1

  if command -v systemctl >/dev/null 2>&1; then
    echo "-- systemd timer:"
    systemctl is-enabled career-ops-scan.timer --no-pager 2>&1 || ok=0
    systemctl is-active career-ops-scan.timer --no-pager 2>&1 || ok=0
    systemctl list-timers career-ops-scan.timer --no-pager 2>&1 || ok=0
    echo "-- systemd service (última corrida):"
    systemctl show career-ops-scan.service -p ActiveState -p SubState -p ExecMainStatus -p ExecMainExitTimestamp --no-pager 2>&1 || ok=0
  else
    echo "-- systemd: no disponible"
  fi

  echo "-- crontab auto-run duplicado:"
  if crontab -l 2>/dev/null | grep -n 'scripts/auto-run.mjs'; then
    echo "WARN: hay entrada auto-run en crontab; puede solaparse con systemd."
    ok=0
  else
    echo "ok: no hay auto-run en crontab de usuario"
  fi

  echo "-- lock files:"
  ls -l "$REPO_DIR/data/.auto-run.lock" "$REPO_DIR/data/.auto-run.flock" 2>/dev/null || echo "sin locks (normal si no hay corrida activa)"

  echo "-- últimos logs auto-run:"
  tail -n 20 "$REPO_DIR/data/auto-run.log" 2>/dev/null || echo "sin data/auto-run.log"
  echo "-- últimos errores auto-run:"
  tail -n 20 "$REPO_DIR/data/auto-run-error.log" 2>/dev/null || echo "sin data/auto-run-error.log"

  echo "-- queue/state:"
  if [ -f "$REPO_DIR/data/auto-run-state.json" ]; then
    "$NODE_PATH" -e "const fs=require('fs');const s=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));console.log(JSON.stringify({lastRun:s.lastRun,queue:s.queue,cost:s.cost,stoppedByQuota:s.stoppedByQuota||false},null,2))" "$REPO_DIR/data/auto-run-state.json" || ok=0
  else
    echo "sin data/auto-run-state.json"
  fi

  if [ "$ok" -eq 1 ]; then
    echo "==> Verificación: OK"
    return 0
  fi
  echo "==> Verificación: con advertencias/fallos (revisa arriba)"
  return 1
}

if [ "$VERIFY_ONLY" -eq 1 ]; then
  verify
  exit $?
fi

# ── Generar service con rutas absolutas + env de eval desatendida ─────
cat > "$SVC_SRC" <<EOF
[Unit]
Description=career-ops automated job scanner
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
WorkingDirectory=$REPO_DIR
Environment=CAREER_OPS_ROOT=$REPO_DIR
Environment=CAREER_OPS_EVAL_LLM=1
Environment=CAREER_OPS_EVAL_PROVIDER=opencode
Environment=CAREER_OPS_EVAL_MAX_COST_USD=0
Environment=CAREER_OPS_TIMEOUT_MS=240000
ExecStart=/usr/bin/flock -n $LOCK_FILE $NODE_PATH $REPO_DIR/scripts/auto-run.mjs
StandardOutput=append:$REPO_DIR/data/auto-run.log
StandardError=append:$REPO_DIR/data/auto-run-error.log

[Install]
WantedBy=multi-user.target
EOF
echo "==> Service generado: $SVC_SRC"

# ── Instalar systemd (requiere sudo) ──────────────────────────────────
SYSTEMD_INSTALLED=0
if command -v systemctl >/dev/null 2>&1; then
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "==> Instalando units en /etc/systemd/system (sudo)..."
    run sudo cp "$SVC_SRC" /etc/systemd/system/career-ops-scan.service
    run sudo cp "$TIMER_SRC" /etc/systemd/system/career-ops-scan.timer
    run sudo systemctl daemon-reload
    run sudo systemctl enable --now career-ops-scan.timer
    SYSTEMD_INSTALLED=1
  elif sudo -n true 2>/dev/null; then
    echo "==> Instalando units en /etc/systemd/system (sudo)..."
    sudo cp "$SVC_SRC" /etc/systemd/system/career-ops-scan.service
    sudo cp "$TIMER_SRC" /etc/systemd/system/career-ops-scan.timer
    sudo systemctl daemon-reload
    sudo systemctl enable --now career-ops-scan.timer
    SYSTEMD_INSTALLED=1
    echo "==> Timer habilitado."
  else
    echo "WARN: sudo requiere contraseña/TTY; no se instaló systemd en esta ejecución."
    echo "      Ejecuta este script en una terminal interactiva para instalar el timer."
    echo "      El service generado quedó en: $SVC_SRC"
  fi
  systemctl status career-ops-scan.timer --no-pager 2>&1 || true
  systemctl list-timers career-ops-scan.timer --no-pager 2>&1 || true
else
  echo "WARN: systemctl no disponible; instala el timer manualmente o usa cron."
fi

# ── Quitar duplicado de crontab (opcional) ────────────────────────────
if [ "$REMOVE_CRON_DUP" -eq 1 ]; then
  if crontab -l >/tmp/career-ops-cron.$$ 2>/dev/null; then
    if grep -q 'scripts/auto-run.mjs' /tmp/career-ops-cron.$$; then
      grep -v 'scripts/auto-run.mjs' /tmp/career-ops-cron.$$ | grep -v '# career-ops auto-run — every 6 hours' > /tmp/career-ops-cron.next.$$ || true
      run crontab /tmp/career-ops-cron.next.$$
      echo "==> Eliminada línea auto-run duplicada del crontab."
    else
      echo "==> No se encontró auto-run en crontab."
    fi
    rm -f /tmp/career-ops-cron.$$ /tmp/career-ops-cron.next.$$
  else
    echo "==> No hay crontab de usuario."
  fi
fi

# ── Corrida inmediata opcional ────────────────────────────────────────
if [ "$RUN_NOW" -eq 1 ]; then
  echo "==> Disparando corrida inmediata..."
  if [ "$DRY_RUN" -eq 1 ]; then
    run env CAREER_OPS_ROOT="$REPO_DIR" CAREER_OPS_EVAL_LLM=1 CAREER_OPS_EVAL_PROVIDER=opencode CAREER_OPS_EVAL_MAX_COST_USD=0 CAREER_OPS_TIMEOUT_MS=240000 "$NODE_PATH" "$REPO_DIR/scripts/auto-run.mjs"
  elif command -v systemctl >/dev/null 2>&1 && sudo -n true 2>/dev/null && [ "$SYSTEMD_INSTALLED" -eq 1 ]; then
    sudo systemctl start career-ops-scan.service
    echo "==> Logs recientes:"
    sleep 2
    sudo journalctl -u career-ops-scan.service --no-pager -n 30 || true
  else
    echo "==> Ejecutando auto-run directamente (sin sudo/systemd)..."
    env CAREER_OPS_ROOT="$REPO_DIR" CAREER_OPS_EVAL_LLM=1 CAREER_OPS_EVAL_PROVIDER=opencode CAREER_OPS_EVAL_MAX_COST_USD=0 CAREER_OPS_TIMEOUT_MS=240000 "$NODE_PATH" "$REPO_DIR/scripts/auto-run.mjs"
  fi
fi

verify || true

echo
echo "==> Comandos útiles:"
echo "    bash scripts/enable-auto-run.sh --verify-only"
echo "    systemctl list-timers career-ops-scan.timer --no-pager"
echo "    journalctl -u career-ops-scan.service -n 80 --no-pager"
echo "    tail -n 60 $REPO_DIR/data/auto-run.log"
echo "==> Para quitar duplicado cron: bash scripts/enable-auto-run.sh --remove-cron-duplicate"
