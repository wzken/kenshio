#!/usr/bin/env python3
"""Kenshio sandbox sidecar（零外部框架依赖的极简执行器）。

安全边界：
- 只挂 sandbox_net（internal），无公网、无宿主机、无业务源码；
- HTTP 协调器仅持身份切换、ACL 清理与进程终止能力，工作区通过每会话 ACL 隔离；
- 子进程只获得当前 scope 的 ACL 与独立 TMPDIR，并安装禁网 seccomp；
- SANDBOX_TOKEN 只保留在服务进程内存，并从环境与子进程环境中移除；
- 服务进程设置 PR_SET_DUMPABLE=0，子进程无法读取其 /proc 内存/环境；
- 脚本完成后撤销 runner ACL，拒绝符号链接和特殊文件回流；
- 脚本无法离开独立进程组，请求结束时协调器终止并检查该组的进程。
"""

import ctypes
import hmac
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Iterator

TOKEN = os.environ.pop("SANDBOX_TOKEN", "")
WORKSPACES_ROOT = Path(os.environ.get("WORKSPACES_ROOT", "/workspaces")).resolve()
BIND_HOST = os.environ.get("SANDBOX_BIND", "0.0.0.0")
BIND_PORT = int(os.environ.get("SANDBOX_PORT", "8080"))
# Reserve a range that also fits Docker's common 0–65535 user namespace.
RUNNER_UID_BASE = 20_000
RUNNER_UID_LIMIT = 60_000
UID_STATE_ROOT = WORKSPACES_ROOT / ".sandbox-state"
UID_STATE_FILE = UID_STATE_ROOT / "next-uid"
BOT_UID = 1000

SCOPE_RE = re.compile(r"^[a-f0-9]{16,64}$")
MAX_BODY_BYTES = 256 * 1024
MAX_CODE_CHARS = 128 * 1024
MAX_TIMEOUT = 60
MAX_OUTPUT = 64 * 1024
MAX_CHANGED_FILES = 200
MAX_SCAN_FILES = 5000
MAX_WORKSPACE_BYTES = 256 * 1024 * 1024
PR_SET_DUMPABLE = 4
CAP_SETGID = 6
CAP_SETUID = 7
CAP_DAC_OVERRIDE = 1
CAP_FOWNER = 3
CAP_KILL = 5


class ScopeLock:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.users = 0


# 活跃 scope 才有条目；最后一个使用者释放时立刻删除，锁表不会无界增长。
_SCOPE_LOCKS: dict[str, ScopeLock] = {}
_SCOPE_LOCKS_GUARD = threading.Lock()
_UID_ALLOC_GUARD = threading.Lock()


@contextmanager
def scope_guard(scope_hash: str) -> Iterator[None]:
    with _SCOPE_LOCKS_GUARD:
        entry = _SCOPE_LOCKS.get(scope_hash)
        if entry is None:
            entry = ScopeLock()
            _SCOPE_LOCKS[scope_hash] = entry
        entry.users += 1
    acquired = False
    try:
        entry.lock.acquire()
        acquired = True
        yield
    finally:
        if acquired:
            entry.lock.release()
        with _SCOPE_LOCKS_GUARD:
            entry.users -= 1
            if entry.users == 0 and _SCOPE_LOCKS.get(scope_hash) is entry:
                del _SCOPE_LOCKS[scope_hash]


def write_uid_state(next_uid: int) -> None:
    fd, temp_path = tempfile.mkstemp(prefix=".next-uid-", dir=UID_STATE_ROOT)
    try:
        with os.fdopen(fd, "w", encoding="ascii") as handle:
            handle.write(f"{next_uid}\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp_path, 0o600)
        os.replace(temp_path, UID_STATE_FILE)
    except OSError:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        raise


def read_uid_state() -> int | None:
    try:
        value = int(UID_STATE_FILE.read_text(encoding="ascii").strip())
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        raise RuntimeError("invalid sandbox UID state") from exc
    if value < RUNNER_UID_BASE or value > RUNNER_UID_LIMIT:
        raise RuntimeError("sandbox UID state out of range")
    return value


def discover_next_uid() -> int:
    next_uid = RUNNER_UID_BASE
    scanned = 0
    for entry in UID_STATE_ROOT.iterdir():
        if not SCOPE_RE.fullmatch(entry.name):
            continue
        if entry.is_symlink() or not entry.is_file():
            raise RuntimeError("invalid sandbox identity file")
        scanned += 1
        if scanned > MAX_SCAN_FILES:
            raise RuntimeError("too many workspaces to initialize UID state")
        value = parse_runner_uid(entry.read_bytes())
        next_uid = max(next_uid, value + 1)
    return next_uid


def parse_runner_uid(raw_uid: bytes) -> int:
    try:
        uid = int(raw_uid.decode("ascii"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise RuntimeError("invalid workspace runner UID") from exc
    if uid < RUNNER_UID_BASE or uid >= RUNNER_UID_LIMIT:
        raise RuntimeError("workspace runner UID out of range")
    return uid


def runner_identity(workdir: Path) -> tuple[int, int]:
    identity_file = UID_STATE_ROOT / workdir.name
    with _UID_ALLOC_GUARD:
        if identity_file.is_symlink():
            raise RuntimeError("invalid sandbox identity file")
        try:
            uid = parse_runner_uid(identity_file.read_bytes())
            return uid, uid
        except FileNotFoundError:
            pass
        next_uid = read_uid_state() or discover_next_uid()
        if next_uid >= RUNNER_UID_LIMIT:
            raise RuntimeError("sandbox UID space exhausted")
        write_uid_state(next_uid + 1)
        with identity_file.open("x", encoding="ascii") as handle:
            handle.write(f"{next_uid}\n")
            handle.flush()
            os.fsync(handle.fileno())
        return next_uid, next_uid


def setfacl(paths: list[str], entries: str, recursive: bool = False) -> bool:
    if not paths:
        return True
    command = ["setfacl"]
    if recursive:
        command.extend(["-P", "-R"])
    command.extend(["-m", entries, *paths])
    try:
        result = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0


def grant_workspace(path: Path, runner_uid: int) -> bool:
    access = f"u:{BOT_UID}:rwX,u:{runner_uid}:rwX,o::---"
    default = f"d:u:{BOT_UID}:rwx,d:u:{runner_uid}:rwx,d:m::rwx,d:o::---"
    return setfacl([str(path)], access, recursive=True) and setfacl([str(path)], default)


def revoke_workspace(path: Path, runner_uid: int) -> bool:
    # The root is owned by the bot or coordinator. Closing it also protects
    # runner-owned descendants, for which a named ACL cannot override ownership.
    return setfacl([str(path)], f"u:{runner_uid}:---,d:u:{runner_uid}:---,o::---")


def inspect_tree(root: Path) -> tuple[int, int, bool, bool]:
    """返回 (总字节, 条目数, 是否含链接/特殊文件, 是否完整扫描)。"""
    total = 0
    files = 0
    unsafe = False
    complete = True
    def mark_incomplete(_error: OSError) -> None:
        nonlocal complete
        complete = False

    for dirpath, dirnames, filenames in os.walk(root, followlinks=False, onerror=mark_incomplete):
        files += len(dirnames) + len(filenames)
        if files > MAX_SCAN_FILES:
            return total, files, unsafe, False
        for name in dirnames:
            if os.path.islink(os.path.join(dirpath, name)):
                unsafe = True
        for name in filenames:
            abs_path = os.path.join(dirpath, name)
            try:
                entry_stat = os.lstat(abs_path)
            except OSError:
                complete = False
                continue
            if _is_unsafe_stat(entry_stat):
                unsafe = True
                continue
            total += entry_stat.st_size
            if total > MAX_WORKSPACE_BYTES:
                complete = False
                break
        if not complete:
            break
    return total, files, unsafe, complete


def _is_unsafe_stat(entry_stat: os.stat_result) -> bool:
    return not stat.S_ISREG(entry_stat.st_mode) or entry_stat.st_nlink != 1


def snapshot_files(root: Path) -> dict[str, tuple[int, int]]:
    out: dict[str, tuple[int, int]] = {}
    if not root.exists() or root.is_symlink() or not root.is_dir():
        return out
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        if len(out) >= MAX_SCAN_FILES:
            break
        dirnames[:] = [
            name for name in dirnames if not os.path.islink(os.path.join(dirpath, name))
        ]
        for name in filenames:
            if len(out) >= MAX_SCAN_FILES:
                break
            abs_path = os.path.join(dirpath, name)
            try:
                entry_stat = os.lstat(abs_path)
            except OSError:
                continue
            if not stat.S_ISREG(entry_stat.st_mode):
                continue
            rel = os.path.relpath(abs_path, root).replace(os.sep, "/")
            out[rel] = (entry_stat.st_size, entry_stat.st_mtime_ns)
    return out


def unsafe_paths(root: Path) -> list[Path]:
    found: list[Path] = []
    scanned = 0
    pending = [root]
    while pending and scanned <= MAX_SCAN_FILES:
        dir_path = pending.pop()
        try:
            entries = list(os.scandir(dir_path))
        except OSError:
            continue
        for entry in entries:
            scanned += 1
            if scanned > MAX_SCAN_FILES:
                break
            try:
                entry_stat = os.lstat(entry.path)
            except OSError:
                continue
            path = Path(entry.path)
            if stat.S_ISLNK(entry_stat.st_mode):
                found.append(path)
            elif stat.S_ISDIR(entry_stat.st_mode):
                pending.append(path)
            elif _is_unsafe_stat(entry_stat):
                found.append(path)
    return found


def cleanup_unsafe_paths(root: Path, paths: list[Path]) -> bool:
    root_path = os.path.abspath(root)
    for path in sorted(paths, key=lambda item: len(item.parts), reverse=True):
        absolute = os.path.abspath(path)
        try:
            inside = os.path.commonpath([root_path, absolute]) == root_path
        except ValueError:
            inside = False
        if not inside or absolute == root_path:
            return False
        try:
            os.unlink(absolute)
        except FileNotFoundError:
            continue
        except OSError:
            return False
    return True


def prepare_workspace(scope_hash: str) -> Path:
    if not SCOPE_RE.fullmatch(scope_hash):
        raise ValueError("invalid scopeHash")
    raw_path = WORKSPACES_ROOT / scope_hash
    try:
        raw_stat = raw_path.lstat()
    except FileNotFoundError:
        raw_path.mkdir(mode=0o700, exist_ok=True)
        raw_stat = raw_path.lstat()
    if not stat.S_ISDIR(raw_stat.st_mode) or raw_stat.st_uid not in (0, BOT_UID):
        raise ValueError("invalid workspace")
    resolved = raw_path.resolve(strict=True)
    if resolved != raw_path or resolved.parent != WORKSPACES_ROOT:
        raise ValueError("path escape blocked")
    if WORKSPACES_ROOT not in resolved.parents:
        raise ValueError("path escape blocked")
    return resolved


def read_bounded(handle, limit: int = MAX_OUTPUT) -> str:
    try:
        handle.seek(0)
        data = handle.read(limit)
    except OSError:
        return ""
    return data.decode("utf-8", errors="replace")


def json_bytes(payload: dict) -> bytes:
    return json.dumps(payload, ensure_ascii=False).encode("utf-8")


def harden_server_process() -> None:
    os.umask(0o077)
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, "PR_SET_DUMPABLE failed")


def require_runner_caps() -> None:
    if os.geteuid() != 0:
        raise RuntimeError("sandbox coordinator requires UID 0 with scoped capabilities")
    try:
        status_text = Path("/proc/self/status").read_text(encoding="utf-8")
        effective_line = next(
            line for line in status_text.splitlines() if line.startswith("CapEff:")
        )
        effective = int(effective_line.split(":", 1)[1].strip(), 16)
    except (OSError, StopIteration, ValueError) as exc:
        raise RuntimeError("cannot inspect process capabilities") from exc
    missing = [
        name
        for bit, name in (
            (CAP_SETGID, "CAP_SETGID"), (CAP_SETUID, "CAP_SETUID"),
            (CAP_DAC_OVERRIDE, "CAP_DAC_OVERRIDE"), (CAP_FOWNER, "CAP_FOWNER"),
            (CAP_KILL, "CAP_KILL"),
        )
        if effective & (1 << bit) == 0
    ]
    if missing:
        raise RuntimeError(f"missing required capabilities: {', '.join(missing)}")


def runner_helper(uid: int, gid: int, command: list[str]) -> list[str]:
    return [
        "setpriv",
        f"--reuid={uid}",
        f"--regid={gid}",
        "--clear-groups",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        "--no-new-privs",
        "--",
        *command,
    ]


def probe_runner(uid: int) -> None:
    command = runner_helper(uid, uid, [
        "python3", "/opt/sandbox/runner.py", "bash", "/dev/null", "2",
    ])
    try:
        result = subprocess.run(
            command,
            env={"PATH": "/usr/local/bin:/usr/bin:/bin"},
            cwd="/",
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise RuntimeError("cannot run sandbox startup probe") from exc
    if result.returncode != 0:
        raise RuntimeError(f"cannot start isolated runner with UID/GID {uid}; check the container ID map and seccomp")


def probe_tmp_acl(uid: int) -> None:
    try:
        with tempfile.TemporaryDirectory(prefix="tmp-acl-probe-", dir="/tmp") as probe:
            if not grant_workspace(Path(probe), uid):
                raise RuntimeError("tmpfs must support POSIX ACLs and mapped runner IDs")
    except OSError as exc:
        raise RuntimeError("tmpfs must support POSIX ACLs and mapped runner IDs") from exc


def wait_for_runner(pid: int, timeout: int) -> bool:
    deadline = time.monotonic() + timeout
    while True:
        # Keep the leader waitable until cleanup so its process-group ID
        # cannot be reused for a different execution.
        if os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None:
            return True
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        time.sleep(min(0.02, remaining))


def runner_processes_alive(uid: int, timeout: float = 2.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        alive = False
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit():
                continue
            try:
                status_text = (entry / "status").read_text(encoding="utf-8")
                uid_line = next(
                    line for line in status_text.splitlines() if line.startswith("Uid:")
                )
            except (FileNotFoundError, ProcessLookupError):
                continue
            values = uid_line.split(":", 1)[1].split()
            if str(uid) in values:
                alive = True
                break
        if not alive:
            return False
        time.sleep(0.05)
    return True


def finish_runner(proc: subprocess.Popen, runner_uid: int) -> int:
    try:
        # The seccomp filter prevents the runner and its children from leaving
        # the group, so cleanup does not require allocating a process slot.
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        exit_code = proc.wait(timeout=5)
        if not runner_processes_alive(runner_uid):
            return exit_code
    except (OSError, subprocess.SubprocessError, StopIteration):
        pass
    # Exiting the container's main process lets Docker tear down its entire
    # PID namespace. Never return this UID to service after uncertain cleanup.
    print("sandbox runner cleanup failed, terminating sidecar", file=sys.stderr, flush=True)
    os._exit(1)


def execute_request(scope_hash: str, language: str, code: str, timeout: int) -> tuple[int, dict]:
    with scope_guard(scope_hash):
        return execute_in_workspace(scope_hash, language, code, timeout)


def execute_in_workspace(scope_hash: str, language: str, code: str, timeout: int) -> tuple[int, dict]:
    try:
        workdir = prepare_workspace(scope_hash)
    except ValueError as exc:
        return 400, {"error": str(exc)}
    except OSError:
        return 500, {"error": "cannot prepare workspace"}

    try:
        runner_uid, runner_gid = runner_identity(workdir)
    except (OSError, RuntimeError):
        return 500, {"error": "cannot allocate isolated runner identity"}
    total_before, _files_before, unsafe_before, complete_before = inspect_tree(workdir)
    if total_before > MAX_WORKSPACE_BYTES:
        return 413, {"error": "workspace quota exceeded"}
    if unsafe_before:
        return 400, {"error": "workspace contains a link or special file"}
    if not complete_before:
        return 413, {"error": "workspace scan limit exceeded"}
    if not grant_workspace(workdir, runner_uid):
        revoke_workspace(workdir, runner_uid)
        return 500, {"error": "cannot apply workspace ACL"}

    timed_out = False
    exit_code = -1
    stdout_text = ""
    stderr_text = ""
    cleanup_failed = False
    run_dir: Path | None = None
    try:
        before = snapshot_files(workdir)
        run_dir = Path(tempfile.mkdtemp(prefix="kenshio-sandbox-", dir="/tmp"))
        os.chmod(run_dir, 0o700)
        tmp_dir = run_dir / "tmp"
        mpl_dir = run_dir / "matplotlib"
        tmp_dir.mkdir(mode=0o700)
        mpl_dir.mkdir(mode=0o700)
        suffix = ".py" if language == "python" else ".sh"
        script_path = run_dir / f"main{suffix}"
        script_path.write_text(code, encoding="utf-8")
        os.chmod(script_path, 0o600)
        if not setfacl([str(tmp_dir), str(mpl_dir)], f"u:{runner_uid}:rwx,o::---"):
            return 500, {"error": "cannot apply runtime ACL"}
        if not setfacl([str(run_dir), str(script_path)], f"u:{runner_uid}:rX"):
            return 500, {"error": "cannot grant runner read-only access to its script"}

        interpreter = "python3" if language == "python" else "bash"
        command = runner_helper(runner_uid, runner_gid, [
            "python3", "/opt/sandbox/runner.py", interpreter, str(script_path), str(timeout),
        ])
        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": str(tmp_dir),
            "TMPDIR": str(tmp_dir),
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
            "PYTHONIOENCODING": "utf-8",
            "PYTHONDONTWRITEBYTECODE": "1",
            "MPLCONFIGDIR": str(mpl_dir),
            "MPLBACKEND": "Agg",
            "MATPLOTLIBRC": "/opt/sandbox/matplotlibrc",
        }
        with tempfile.TemporaryFile(dir=run_dir) as out_file, tempfile.TemporaryFile(
            dir=run_dir
        ) as err_file:
            proc = subprocess.Popen(
                command,
                cwd=str(workdir),
                env=env,
                stdout=out_file,
                stderr=err_file,
                stdin=subprocess.DEVNULL,
                start_new_session=True,
            )
            try:
                timed_out = not wait_for_runner(proc.pid, timeout)
            finally:
                exit_code = finish_runner(proc, runner_uid)
            stdout_text = read_bounded(out_file)
            stderr_text = read_bounded(err_file)
    except OSError as exc:
        print(f"sandbox execution setup failed: {exc}", file=sys.stderr, flush=True)
        return 500, {"error": "cannot start isolated sandbox runner"}
    finally:
        if run_dir is not None:
            try:
                shutil.rmtree(run_dir)
            except OSError:
                cleanup_failed = True
        if not revoke_workspace(workdir, runner_uid):
            cleanup_failed = True

    if cleanup_failed:
        return 500, {"error": "sandbox cleanup failed"}
    total_after, _files_after, unsafe_after, complete_after = inspect_tree(workdir)
    if total_after > MAX_WORKSPACE_BYTES:
        return 413, {"error": "workspace quota exceeded"}
    if not complete_after:
        return 413, {"error": "workspace scan limit exceeded"}
    if unsafe_after:
        if not cleanup_unsafe_paths(workdir, unsafe_paths(workdir)):
            return 500, {"error": "cannot clean unsafe workspace output"}
        return 400, {"error": "workspace produced a link or special file"}
    if not setfacl([str(workdir)], f"u:{BOT_UID}:rwX,o::---", recursive=True):
        return 500, {"error": "cannot restore bot workspace access"}
    after = snapshot_files(workdir)

    changed_files = [
        {"path": rel, "size": size}
        for rel, (size, mtime) in sorted(after.items())
        if rel not in before or before[rel] != (size, mtime)
    ][:MAX_CHANGED_FILES]

    return 200, {
        "ok": not timed_out and exit_code == 0,
        "exitCode": exit_code,
        "timedOut": timed_out,
        "stdout": stdout_text,
        "stderr": stderr_text,
        "changedFiles": changed_files,
    }


class SandboxHandler(BaseHTTPRequestHandler):
    server_version = "KenshioSandbox/1.1"

    def _send(self, status: int, payload: dict) -> None:
        body = json_bytes(payload)
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
        if self.path == "/health":
            return self._send(200, {"ok": True})
        return self._send(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802 - BaseHTTPRequestHandler API
        if self.path != "/exec":
            return self._send(404, {"error": "not found"})

        auth = self.headers.get("Authorization", "")
        expected = f"Bearer {TOKEN}"
        if not TOKEN or not auth.isascii() or not hmac.compare_digest(auth, expected):
            return self._send(401, {"error": "unauthorized"})

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self._send(400, {"error": "invalid body size"})
        if length <= 0 or length > MAX_BODY_BYTES:
            return self._send(400, {"error": "invalid body size"})

        try:
            req = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return self._send(400, {"error": "invalid json"})
        if not isinstance(req, dict):
            return self._send(400, {"error": "invalid payload"})

        scope_hash = str(req.get("scopeHash", ""))
        language = str(req.get("language", "python"))
        code = str(req.get("code", ""))
        if not SCOPE_RE.fullmatch(scope_hash):
            return self._send(400, {"error": "invalid scopeHash"})
        if language not in ("python", "bash"):
            return self._send(400, {"error": "invalid language"})
        if not code.strip():
            return self._send(400, {"error": "empty code"})
        if len(code) > MAX_CODE_CHARS:
            return self._send(400, {"error": "code too large"})
        try:
            timeout = int(req.get("timeoutSec", 30))
        except (TypeError, ValueError):
            timeout = 30
        timeout = max(1, min(MAX_TIMEOUT, timeout))

        status, payload = execute_request(scope_hash, language, code, timeout)
        return self._send(status, payload)

    def log_message(self, fmt, *args):
        return


class SandboxServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main() -> None:
    if not re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", TOKEN):
        raise SystemExit("SANDBOX_TOKEN must be a non-empty ASCII bearer token without whitespace")
    harden_server_process()
    require_runner_caps()
    WORKSPACES_ROOT.mkdir(parents=True, exist_ok=True)
    os.chmod(WORKSPACES_ROOT, 0o711)
    if not setfacl([str(WORKSPACES_ROOT)], f"u:{BOT_UID}:rwx,m::rwx,o::--x"):
        raise SystemExit("cannot grant bot workspace access")
    if UID_STATE_ROOT.is_symlink():
        raise SystemExit("invalid sandbox identity directory")
    UID_STATE_ROOT.mkdir(mode=0o700, exist_ok=True)
    state_stat = UID_STATE_ROOT.lstat()
    if not stat.S_ISDIR(state_stat.st_mode) or state_stat.st_uid != 0:
        raise SystemExit("sandbox identity directory must be owned by the coordinator")
    os.chmod(UID_STATE_ROOT, 0o700)
    next_uid = read_uid_state() or discover_next_uid()
    probe_uid = next_uid if next_uid < RUNNER_UID_LIMIT else RUNNER_UID_BASE
    with tempfile.TemporaryDirectory(prefix="acl-probe-", dir=UID_STATE_ROOT) as probe:
        if not grant_workspace(Path(probe), probe_uid):
            raise SystemExit("workspace volume must support POSIX ACLs and mapped runner IDs")
    probe_tmp_acl(probe_uid)
    probe_runner(probe_uid)
    server = SandboxServer((BIND_HOST, BIND_PORT), SandboxHandler)
    server.serve_forever()


if __name__ == "__main__":
    main()
