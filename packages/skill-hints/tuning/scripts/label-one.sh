#!/bin/bash
# usage: label-one.sh <model> <thinking> <batchfile> <outfile>
cd "$(dirname "$0")/../data/label"
omp -p --model "$1" --thinking "$2" --no-tools --no-session --no-extensions --no-skills --no-rules --no-context-files --system-prompt "$(cat instructions.txt)" "@$3" "Label every case in the attached file, following your instructions exactly." < /dev/null > "$4" 2> "$4.err"
