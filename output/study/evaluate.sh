#!/bin/sh
set -eu
cd "$(dirname "$0")"
node --permission --allow-fs-read=../.. --allow-fs-write=. grade.mjs
node --permission --allow-fs-read=../.. --allow-fs-write=. external.mjs
python3 stats.py
python3 stress.py
node --permission --allow-fs-read=. stress.mjs
STUDY_DIR=clarified CLARIFY=1 node --permission --allow-fs-read=../.. --allow-fs-write=. grade.mjs
node verification.mjs
node --permission --allow-fs-read=. --allow-fs-write=. measure-orchestration.mjs
