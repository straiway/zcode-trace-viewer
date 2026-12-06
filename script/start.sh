#!/bin/sh
# 一条命令启动轨迹查看器：./script/start.sh [传给 serve.py 的参数]
set -eu
cd "$(dirname "$0")/.."
exec python3 script/serve.py "$@"
