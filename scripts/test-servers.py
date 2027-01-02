#!/usr/bin/env python3
"""Run CacheG's real-server tests against installed, loopback-only fixtures."""

import ctypes
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "src-tauri"
PASSWORD = "cacheg-fixture-7YQwG-default"
ACL_PASSWORD = "cacheg-fixture-8CwpZ-operator"


def free_ports(count):
    reservations = []
    try:
        for _ in range(count):
            listener = socket.socket()
            reservations.append(listener)
            listener.bind(("127.0.0.1", 0))
        return [listener.getsockname()[1] for listener in reservations]
    finally:
        for listener in reservations:
            listener.close()


def stop(process, grace=5):
    if process.poll() is None:
        try:
            os.killpg(process.pid, signal.SIGTERM)
            process.wait(grace)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
        except ProcessLookupError:
            process.wait()


def listeners(process, lsof):
    result = subprocess.run(
        [lsof, "-nP", "-a", "-p", str(process.pid), "-i", "-sTCP:LISTEN", "-Fn"],
        capture_output=True, text=True, check=False,
    )
    addresses = [line[1:] for line in result.stdout.splitlines() if line.startswith("n")]
    if result.stderr or result.returncode not in (0, 1):
        raise RuntimeError(f"lsof failed for PID {process.pid}: {result.stderr.strip()}")
    for address in addresses:
        if address.rpartition(":")[0] != "127.0.0.1":
            raise RuntimeError(f"unsafe listener on PID {process.pid}: {address}")
    return set(addresses)


class Server:
    def __init__(self, label, command, ports, work, lsof, env=None, ready=None):
        self.label = label
        self.command = command
        self.ports = {f"127.0.0.1:{port}" for port in ports}
        self.output = work / f"{label}.log"
        self.lsof = lsof
        self.work = work
        self.env = env
        self.ready = ready
        self.process = None
        self.commands = None

    def start(self):
        # Block delivery until the child is registered for cleanup.
        old = signal.pthread_sigmask(signal.SIG_BLOCK, INTERRUPTS)
        try:
            with self.output.open("ab") as log:
                self.process = subprocess.Popen(
                    self.command, cwd=self.work, env=self.env,
                    stdin=subprocess.PIPE if self.ready else subprocess.DEVNULL,
                    stdout=log, stderr=subprocess.STDOUT, start_new_session=True,
                    preexec_fn=lambda: signal.pthread_sigmask(signal.SIG_SETMASK, old),
                )
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, old)
        self.wait_ready()

    def wait_ready(self):
        deadline = time.monotonic() + (100 if self.ready else 10)
        while time.monotonic() < deadline and self.process.poll() is None:
            if self.ready and self.ready not in self.output.read_text(errors="replace"):
                time.sleep(0.1)
                continue
            actual = listeners(self.process, self.lsof)
            if actual == self.ports:
                return
            time.sleep(0.1)
        raise RuntimeError(f"{self.output.stem} failed to start on its expected loopback ports")

    def close(self):
        try:
            if self.commands is not None:
                self.commands.close()
            if self.process is not None and self.process.stdin:
                self.process.stdin.close()
                try:
                    self.process.wait(8)
                except subprocess.TimeoutExpired:
                    pass
        finally:
            if self.process is not None:
                stop(self.process)


def make_ca(work):
    openssl = shutil.which("openssl")
    if not openssl:
        raise RuntimeError("openssl is required for Redis and Valkey TLS fixtures")
    def run(*args):
        subprocess.run([openssl, *args], cwd=work, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

    run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=CacheG test CA",
        "-keyout", "ca.key", "-out", "ca.pem")
    run("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", "server.key", "-out", "server.csr")
    (work / "server.ext").write_text("subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n")
    run("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
        "-days", "2", "-extfile", "server.ext", "-out", "server.pem")


def redis_fixtures(binary, label, work, env, add):
    plain, auth, tls = free_ports(3)
    if not (work / "ca.pem").exists():
        make_ca(work)
    acl = work / f"{label}.acl"
    acl.write_text(
        f"user default on >{PASSWORD} ~* +@all\n"
        f"user operator on >{ACL_PASSWORD} ~* +ping +hello +select -info\n"
        f"user browse-reader on >{ACL_PASSWORD} ~* +ping +hello +select +scan -info\n"
        f"user value-reader on >{ACL_PASSWORD} ~* +ping +hello +select +type +pttl +strlen -getrange\n"
        f"user write-reader on >{ACL_PASSWORD} ~* +ping +hello +select +type +pttl +strlen +getrange +watch +multi +exec +eval -set\n",
    )
    base = [binary, "--bind", "127.0.0.1", "--protected-mode", "yes", "--save", "", "--appendonly", "no",
            "--dir", str(work), "--daemonize", "no"]
    plain_server = add(label, base + ["--port", str(plain)], [plain])
    add(f"{label}-auth", base + ["--port", str(auth), "--aclfile", str(acl)], [auth])
    add(f"{label}-tls", base + ["--port", "0", "--tls-port", str(tls), "--tls-auth-clients", "no",
          "--tls-cert-file", str(work / "server.pem"), "--tls-key-file", str(work / "server.key"),
          "--tls-ca-cert-file", str(work / "ca.pem")], [tls])
    prefix = f"CACHEG_TEST_{label.upper()}"
    env.update({
        prefix: f"127.0.0.1:{plain}", f"{prefix}_AUTH": f"127.0.0.1:{auth}", f"{prefix}_TLS": f"127.0.0.1:{tls}",
        "CACHEG_TEST_PASSWORD": PASSWORD, "CACHEG_TEST_ACL_PASSWORD": ACL_PASSWORD, "CACHEG_TEST_CA": str(work / "ca.pem"),
    })
    return plain_server


def json_stand_in(binary, work, env, add):
    """Load a small test module that acts like the JSON module on this Valkey build."""
    compiler = shutil.which("cc")
    headers = Path(binary).resolve().parent
    if not compiler or not (headers / "valkeymodule.h").is_file():
        print("SKIP json stand-in: needs a C compiler and a Valkey source build", flush=True)
        return
    module = work / "json.so"
    linker = ["-undefined", "dynamic_lookup"] if sys.platform == "darwin" else []
    subprocess.run([compiler, "-shared", "-fPIC", "-fno-common", *linker, "-I", str(headers), "-o", str(module),
                    str(BACKEND / "tests/c/json_stand_in.c")], check=True)
    port, = free_ports(1)
    add("valkey-json", [binary, "--bind", "127.0.0.1", "--protected-mode", "yes", "--save", "", "--appendonly", "no",
                        "--dir", str(work), "--port", str(port), "--loadmodule", str(module)], [port])
    env["CACHEG_TEST_JSON"] = f"127.0.0.1:{port}"


def hazelcast_fixtures(jar, work, env, add):
    java = shutil.which("java")
    if not java:
        raise RuntimeError("Java 17 or later is required to run the local Hazelcast jar")
    one, two, three = free_ports(3)
    for label, ports, address_key in (
        ("single", [one], "HAZELCAST_TEST_ADDRESS"),
        ("cluster", [two, three], "HAZELCAST_TEST_CLUSTER_ADDRESS"),
    ):
        name = f"cacheg-java-{uuid4().hex}"
        fifo = work / f"{label}.in"
        os.mkfifo(fifo, 0o600)
        server = add(
            f"hazelcast-{label}",
            [java, "-Djava.net.preferIPv4Stack=true", "-cp", str(jar), str(BACKEND / "tests/java/Fixture.java"),
             *map(str, ports)],
            ports, env=dict(env, HAZELCAST_FIXTURE_MAP=name), ready=f"READY {name}",
        )
        env[address_key] = f"127.0.0.1:{ports[0]}"
        env.update({
            f"HAZELCAST_{label.upper()}_COMMANDS": str(fifo),
            f"HAZELCAST_{label.upper()}_OUTPUT": str(server.output),
            f"HAZELCAST_{label.upper()}_LARGE_MAP": f"{name}-large",
        })
        if label == "single":
            env.update(HAZELCAST_FIXTURE_MAP=name, HAZELCAST_FIXTURE_COMMANDS=str(fifo),
                       HAZELCAST_FIXTURE_OUTPUT=str(server.output))
        else:
            env["HAZELCAST_TEST_SURVIVOR"] = f"127.0.0.1:{three}"
        # Keep the FIFO open and relay short newline-terminated commands during Cargo.
        server.commands = os.fdopen(os.open(fifo, os.O_RDWR | os.O_NONBLOCK), "rb", buffering=0)


def relay_commands(servers):
    for server in servers:
        if server.commands is not None:
            commands = server.commands.read(4096)
            if commands:
                server.process.stdin.write(commands)
                server.process.stdin.flush()


def resident_kib(pid):
    if sys.platform == "darwin":
        # rusage_info_v0 from sys/resource.h. ri_resident_size is in bytes.
        class Rusage(ctypes.Structure):
            _fields_ = [("uuid", ctypes.c_uint8 * 16), ("before_resident", ctypes.c_uint64 * 6),
                        ("resident_size", ctypes.c_uint64), ("after_resident", ctypes.c_uint64 * 3)]

        usage = Rusage()
        libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
        if libproc.proc_pid_rusage(pid, 0, ctypes.byref(usage)) == 0:
            return usage.resident_size // 1024
    elif sys.platform.startswith("linux"):
        try:
            for line in Path(f"/proc/{pid}/status").read_text().splitlines():
                if line.startswith("VmRSS:"):
                    return int(line.split()[1])
        except FileNotFoundError:
            pass
    return 0


class BenchmarkMemory:
    def __init__(self, marker):
        self.marker = marker
        self.active = None
        self.client_peak = 0
        self.server_peak = 0

    def sample(self, servers):
        try:
            active = self.marker.read_text().strip().split(maxsplit=2)
        except FileNotFoundError:
            active = []
        if active != self.active:
            self.finish()
            self.active = active
        if active:
            label, pid, *_ = active
            server = next(server for server in servers if server.label == label)
            self.client_peak = max(self.client_peak, resident_kib(int(pid)))
            self.server_peak = max(self.server_peak, resident_kib(server.process.pid))

    def finish(self):
        if self.active:
            label, _, *scenario = self.active
            workload = scenario[0] if scenario else "million-key"
            if self.client_peak and self.server_peak:
                print(f"{label} {workload} sampled peak RSS: "
                      f"CacheG IPC test {self.client_peak:,} KiB, server {self.server_peak:,} KiB", flush=True)
            else:
                print(f"{label} {workload} peak RSS unavailable on this host", flush=True)
        self.active = None
        self.client_peak = 0
        self.server_peak = 0


def main(work):
    lsof = shutil.which("lsof")
    if not lsof:
        raise RuntimeError("lsof is required to verify fixture listeners")
    env = os.environ.copy()
    # Explicitly discard inherited endpoints. Only this runner's fixtures may be used.
    for key in list(env):
        if key.startswith(("CACHEG_TEST_", "HAZELCAST_TEST_", "HAZELCAST_FIXTURE_", "HAZELCAST_CLUSTER_", "HAZELCAST_SINGLE_")):
            del env[key]
    servers, selected, skipped = [], [], []
    cargo = None
    restart = None
    control = work / "redis-control"
    marker = work / "benchmark"
    env["CACHEG_TEST_BENCHMARK"] = str(marker)
    memory = BenchmarkMemory(marker)

    def add(label, command, ports, **kwargs):
        server = Server(label, command, ports, work, lsof, **kwargs)
        servers.append(server)
        server.start()
        print(f"Verified {label} listeners: {', '.join(sorted(server.ports))}", flush=True)
        return server

    try:
        for label, variable in (("redis", "CACHEG_REDIS_SERVER"), ("valkey", "CACHEG_VALKEY_SERVER"),
                                ("memcached", "CACHEG_MEMCACHED")):
            binary = shutil.which(env.get(variable) or (label if label == "memcached" else f"{label}-server"))
            if not binary:
                print(f"SKIP {label}: executable not found ({variable} or PATH)", flush=True)
                skipped.append(label)
                continue
            # Keep symlinks: Debian links redis-server to a program that checks its own name.
            binary = os.path.abspath(binary)
            if label == "memcached":
                port, refused, ascii_port = free_ports(3)
                base = [binary, "-l", "127.0.0.1", "-U", "0", "-t", "2"]
                add(label, base + ["-m", "256", "-o", "hashpower=20,lru_crawler_sleep=1000",
                                  "-p", str(port)], [port])
                add("memcached-no-dump", base + ["-X", "-p", str(refused)], [refused])
                add("memcached-ascii", base + ["-B", "ascii", "-p", str(ascii_port)], [ascii_port])
                env.update(CACHEG_TEST_MEMCACHED_ASCII=f"127.0.0.1:{ascii_port}",
                           CACHEG_TEST_MEMCACHED=f"127.0.0.1:{port}",
                           CACHEG_TEST_MEMCACHED_REFUSED=f"127.0.0.1:{refused}")
            else:
                plain = redis_fixtures(binary, label, work, env, add)
                if label == "valkey":
                    json_stand_in(binary, work, env, add)
                if restart is None:
                    restart = plain
                    env.update(CACHEG_TEST_RESTART=work.joinpath("redis-control").as_posix(),
                               CACHEG_TEST_RESTART_KIND=label)
            selected.append(label)
        jar = Path(env.get("CACHEG_HAZELCAST_JAR") or BACKEND / ".server/hazelcast-5.7.0.jar")
        if not jar.is_file() and not env.get("CACHEG_HAZELCAST_JAR"):
            jar = ROOT / "hazelcast-trial/.server/hazelcast-5.7.0.jar"
        if jar.is_file():
            hazelcast_fixtures(jar.resolve(), work, env, add)
            selected.append("hazelcast")
        else:
            print("SKIP hazelcast: local jar not found (CACHEG_HAZELCAST_JAR or src-tauri/.server)", flush=True)
            skipped.append("hazelcast")
        old = signal.pthread_sigmask(signal.SIG_BLOCK, INTERRUPTS)
        try:
            cargo = subprocess.Popen(
                ["cargo", "test", "--test", "connections", "--test", "hazelcast", "--", "--nocapture", "--test-threads=1"],
                cwd=BACKEND, env=env, start_new_session=True,
                preexec_fn=lambda: signal.pthread_sigmask(signal.SIG_SETMASK, old),
            )
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, old)
        deadline = time.monotonic() + 900
        while cargo.poll() is None:
            if time.monotonic() >= deadline:
                raise TimeoutError("Real-server tests exceeded 15 minutes")
            relay_commands(servers)
            memory.sample(servers)
            for command in ("stop", "start"):
                request = control.with_suffix(f".{command}")
                if restart and request.exists():
                    if command == "stop":
                        stop(restart.process, grace=0)
                    else:
                        restart.start()
                    request.rename(control.with_suffix(f".{command}-done"))
            time.sleep(0.05)
        memory.finish()
        for server in servers:
            if any(secret in server.output.read_text(errors="replace") for secret in (PASSWORD, ACL_PASSWORD)):
                raise RuntimeError(f"fixture credentials appeared in {server.output.stem} logs")
        return cargo.returncode
    except BaseException:
        for server in servers:
            print(f"--- {server.output.stem} ---", file=sys.stderr)
            print(server.output.read_text(errors="replace")[-3000:].replace(PASSWORD, "[redacted]")
                  .replace(ACL_PASSWORD, "[redacted]"), file=sys.stderr)
        raise
    finally:
        for interrupt in INTERRUPTS:
            signal.signal(interrupt, signal.SIG_IGN)
        if cargo is not None:
            stop(cargo)
        cleanup_errors = []
        for server in reversed(servers):
            try:
                server.close()
            except OSError as error:
                cleanup_errors.append(f"{server.label}: {error}")
        print(f"Server summary: ran {', '.join(selected) or 'none'}; skipped {', '.join(skipped) or 'none'}", flush=True)
        if cleanup_errors:
            raise RuntimeError("Fixture cleanup failed: " + ", ".join(cleanup_errors))


def interrupted(number, _frame):
    raise SystemExit(128 + number)


INTERRUPTS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
if __name__ == "__main__":
    for signum in INTERRUPTS:
        signal.signal(signum, interrupted)
    with tempfile.TemporaryDirectory(prefix="cacheg-servers-") as directory:
        sys.exit(main(Path(directory)))
