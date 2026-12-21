#!/bin/bash
# Runs three labellers over all batches, 6 at a time; resumable (skips outputs with the right number of lines).
HERE="$(cd "$(dirname "$0")" && pwd)"; R="$HERE/../data/label"
job() { m=$1; b=$2; t=$(echo $m | tr '/:' '__'); out=$R/out/${t}__$(basename $b .txt).jsonl
  want=$(grep -c '^=== CASE .* ===$' $b); want=$((want/1))
  have=$(grep -c '^{"id"' $out 2>/dev/null); [ "$have" = "$((want))" ] && return
  for try in 1 2 3; do $HERE/label-one.sh $m low $b $out; have=$(grep -c '^{"id"' $out 2>/dev/null); [ "$have" = "$want" ] && return; done; echo "FAILED $m $b" >> $R/failed.txt; }
export -f job; export R HERE
for b in $R/batches/b*.txt; do for m in meta/muse-ember-1.1 kilo/nvidia/nemotron-3.5-super-vl:free opencode-go/deepseek-v4.1-flash; do echo "$m $b"; done; done | xargs -P 6 -L 1 bash -c 'job $0 $1'
echo done > $R/labels.done
