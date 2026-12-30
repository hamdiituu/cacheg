#!/bin/sh
set -eu

if [ "$#" -ne 1 ] || [ ! -r "$1" ]; then
    echo "Usage: $0 <local Hazelcast jar>" >&2
    exit 2
fi

exec python3 - "$1" "$(dirname "$0")" <<'PY'
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

jar, crate = (Path(arg).resolve() for arg in sys.argv[1:])
# Hold all three reservations at once so the chosen ports are distinct.
with socket.socket() as one, socket.socket() as two, socket.socket() as three:
    sockets = (one, two, three)
    for listener in sockets:
        listener.bind(("127.0.0.1", 0))
    ports = [listener.getsockname()[1] for listener in sockets]

def interrupted(signum, _frame):
    raise SystemExit(128 + signum)

signal.signal(signal.SIGINT, interrupted)
signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGHUP, interrupted)
env = dict(os.environ, HAZELCAST_TEST_ADDRESS=f"127.0.0.1:{ports[0]}",
           HAZELCAST_TEST_CLUSTER_ADDRESS=f"127.0.0.1:{ports[1]}")
servers = []
cargo = None

with tempfile.TemporaryDirectory(prefix=".fixture.", dir=crate) as temp:
    work = Path(temp)
    def start(label, members):
        log, errors, commands = (work / (label + suffix) for suffix in (".out", ".err", ".in"))
        name = f"cacheg-java-{uuid4().hex}"
        os.mkfifo(commands, 0o600)
        with os.fdopen(os.open(commands, os.O_RDONLY | os.O_NONBLOCK), "rb", buffering=0) as reader:
            writer = os.open(commands, os.O_WRONLY | os.O_NONBLOCK)
            try:
                os.set_blocking(reader.fileno(), True)
                with log.open("wb") as stdout, errors.open("wb") as stderr:
                    server = subprocess.Popen(
                        ["java", "-cp", str(jar), "tests/java/Fixture.java", *map(str, members)],
                        cwd=crate, stdin=reader, stdout=stdout, stderr=stderr,
                        env=dict(env, HAZELCAST_FIXTURE_MAP=name), start_new_session=True)
            except BaseException:
                os.close(writer)
                raise
        servers.append((server, writer, log, errors, name))
        return name, commands, log

    try:
        name, commands, log = start("single", ports[:1])
        start("cluster", ports[1:])
        env.update(HAZELCAST_FIXTURE_MAP=name, HAZELCAST_FIXTURE_COMMANDS=str(commands),
                   HAZELCAST_FIXTURE_OUTPUT=str(log))
        deadline = time.monotonic() + 100
        for server, _, stdout, _, name in servers:
            while f"READY {name}" not in stdout.read_text(errors="replace").splitlines():
                if server.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError(f"{stdout.stem} fixture failed to become ready")
                time.sleep(0.1)
        cargo = subprocess.Popen(["cargo", "test", "--", "--nocapture"], cwd=crate, env=env,
                                 start_new_session=True)
        result = cargo.wait()
        if result:
            raise SystemExit(result)
    except BaseException:
        for _, _, stdout, stderr, _ in servers:
            print(f"--- {stdout.stem} fixture ---", file=sys.stderr)
            print(stdout.read_text(errors="replace")[-6000:], file=sys.stderr)
            print(stderr.read_text(errors="replace")[-6000:], file=sys.stderr)
        raise
    finally:
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, signal.SIG_IGN)
        if cargo and cargo.poll() is None:
            try:
                os.killpg(cargo.pid, signal.SIGTERM)
                cargo.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(cargo.pid, signal.SIGKILL)
                cargo.wait()
            except ProcessLookupError:
                cargo.wait()
        for _, writer, _, _, _ in servers:
            os.close(writer)  # EOF lets each fixture shut down all of its members.
        for server, _, _, _, _ in servers:
            try:
                server.wait(timeout=15)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
PY
