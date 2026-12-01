#!/usr/bin/env bash
# Model-checks spec/CellsAsync.tla. Needs Java 11+; downloads TLC on first run.
# Usage: ./check.sh          quick checks (seconds)
#        ./check.sh --deep   also the larger bounds (a few minutes)
set -euo pipefail
cd "$(dirname "$0")"
JAR=tla2tools.jar

# Homebrew's openjdk is not on PATH by default; fall back to it.
JAVA=java
if ! java -version >/dev/null 2>&1; then
  for p in "$(brew --prefix openjdk 2>/dev/null)/bin/java" \
           /opt/homebrew/opt/openjdk/bin/java /usr/local/opt/openjdk/bin/java; do
    if [ -x "$p" ]; then JAVA="$p"; break; fi
  done
fi
if [ ! -f "$JAR" ]; then
  echo "Downloading TLC..."
  curl -sSL -o "$JAR" https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
fi

# config | module | expected result
CHECKS=(
  "MCSmall_bug_get    MCSmall   violates NoPrematureGet        (turbo as written)"
  "MCSmall_bug_depth  MCSmall   violates DepthRule             (turbo as written)"
  "MCSmall_fix1only   MCSmall   violates SettledValuesCorrect  (fix 1 alone; this bug is also on main)"
  "MCDiamond_fix2only MCDiamond violates DepthRule             (fix 2 alone)"
  "MCSmall_fix        MCSmall   passes                         (both fixes)"
  "MCDiamond_fix      MCDiamond passes                         (both fixes)"
)
if [ "${1:-}" = "--deep" ]; then
  CHECKS+=("MCSmall_fix_deep   MCSmall   passes (both fixes, larger bounds)"
           "MCDiamond_fix_deep MCDiamond passes (both fixes, larger bounds)")
fi

for line in "${CHECKS[@]}"; do
  read -r cfg module expected <<<"$line"
  out=$("$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -workers auto \
          -config "$cfg.cfg" "$module" 2>&1 | grep -v '^Picked up' || true)
  if grep -q "No error has been found" <<<"$out"; then
    result="passes"
  else
    result=$(grep -oE "Invariant [A-Za-z]+ is violated" <<<"$out" | head -1 |
             sed -E 's/Invariant ([A-Za-z]+) is violated/violates \1/')
    result=${result:-"ERROR (run TLC by hand to see the output)"}
  fi
  states=$(grep -oE "[0-9,]+ distinct states found" <<<"$out" | tail -1)
  printf '%-20s %-32s expected: %s  [%s]\n' "$cfg" "$result" "$expected" "$states"
done
rm -rf states *_TTrace_*.tla *_TTrace_*.bin 2>/dev/null || true
