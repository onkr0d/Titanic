#!/bin/sh
# start.sh [web|worker|all]
# Production runs web and worker separately, so a deploy can replace the web server
# right away while the worker finishes its encode.
role="${1:-all}"

cleanup() {
    kill -TERM $ffmpeg_pid $umbrel_pid $app_pid 2>/dev/null
    for pid in $ffmpeg_pid $umbrel_pid $app_pid; do wait "$pid"; done
    if [ -n "$redis_pid" ]; then
        kill -TERM "$redis_pid" 2>/dev/null
        wait "$redis_pid"
    fi
}

trap cleanup TERM INT

if [ "$role" != "web" ]; then
    # CLI arg, not redis.conf, so the image stays secret-free; the queue holds Firebase refresh tokens
    if [ -n "$REDIS_PASSWORD" ]; then
        redis-server redis.conf --requirepass "$REDIS_PASSWORD" &
    else
        echo "WARNING: REDIS_PASSWORD is not set — Redis is running without auth" >&2
        redis-server redis.conf &
    fi
    redis_pid=$!

    python worker.py ffmpeg &
    ffmpeg_pid=$!

    python worker.py umbrel &
    umbrel_pid=$!
fi

if [ "$role" != "worker" ]; then
    python app.py &
    app_pid=$!
fi

wait "${app_pid:-$redis_pid}"
