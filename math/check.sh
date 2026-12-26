#!/usr/bin/env bash
set -euo pipefail
if (( $# )); then
  worlds=$(cd "$1/lean" && pwd)
fi
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
export LEAN_PATH="$out"
compiler="$(lean --print-prefix)/bin/lean"
for module in BoundaryExploration InformationPlanning ProbabilisticPlanning ProbabilityProbe Connections RetryPlanning Certainty Handoff Recovery Authority Plans; do
  "$compiler" -DwarningAsError=true -o "$out/$module.olean" "$module.lean"
done
if (( $# )); then
  mkdir "$out/Interfaces"
  for module in Signaling WorldComplexityBridge Foundations Interactive ProbabilisticWorlds; do
    (cd "$worlds" && "$compiler" -o "$out/Interfaces/$module.olean" "Interfaces/$module.lean")
  done
  "$compiler" -DwarningAsError=true WorldMath.lean
  "$compiler" -DwarningAsError=true -o "$out/WorldProbability.olean" WorldProbability.lean
fi
{
  if (( $# )); then echo "import WorldProbability"; fi
  cat Audit.lean
} | "$compiler" -DwarningAsError=true --stdin
