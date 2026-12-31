#!/usr/bin/env python3
"""Apply limits and install the inherited sandbox filter before executing a script."""

import ctypes
import errno
import os
import sys

BLOCKED_SYSCALLS = (b"socket", b"socketpair", b"io_uring_setup", b"setsid", b"setpgid")


class SeccompArgument(ctypes.Structure):
    _fields_ = [("index", ctypes.c_uint), ("op", ctypes.c_uint),
                ("value", ctypes.c_uint64), ("other", ctypes.c_uint64)]


# Native Linux syscalls needed by Python, Bash, and ordinary child commands.
# Networking, signaling, process inspection, IPC, mounts, device operations and
# link creation are absent. Argument-sensitive operations are added separately.
LOCAL_SYSCALLS = b"""
    access faccessat faccessat2 stat lstat fstat statx newfstatat statfs fstatfs
    readlink readlinkat
    open openat close close_range read write readv writev pread64 pwrite64
    preadv preadv2 pwritev pwritev2 lseek getdents getdents64 getcwd chdir fchdir
    dup dup2 dup3 pipe pipe2 poll ppoll select pselect6 epoll_create1
    epoll_ctl epoll_wait epoll_pwait eventfd2 flock
    mkdir mkdirat rmdir unlink unlinkat rename renameat renameat2 utimensat
    truncate ftruncate fsync fdatasync umask sendfile copy_file_range fadvise64
    brk mmap mprotect munmap madvise mremap msync mincore
    futex getrandom getpid getppid gettid getpgrp getuid geteuid
    getgid getegid getgroups getresuid getresgid getcpu uname times sysinfo
    sched_getaffinity
    rt_sigaction rt_sigprocmask rt_sigpending rt_sigtimedwait rt_sigsuspend
    rt_sigreturn sigaltstack
    arch_prctl set_tid_address set_robust_list rseq membarrier
    clock_gettime clock_getres clock_nanosleep gettimeofday nanosleep
    getitimer setitimer alarm getrusage getrlimit restart_syscall
    sched_yield execve fork vfork wait4 waitid exit exit_group
""".split()


def install_filter(local: bool = False) -> None:
    library = ctypes.CDLL("libseccomp.so.2", use_errno=True)
    library.seccomp_init.argtypes = [ctypes.c_uint32]
    library.seccomp_init.restype = ctypes.c_void_p
    library.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    library.seccomp_syscall_resolve_name.restype = ctypes.c_int
    library.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    library.seccomp_rule_add.restype = ctypes.c_int
    library.seccomp_rule_add_array.argtypes = [
        ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint, ctypes.POINTER(SeccompArgument),
    ]
    library.seccomp_rule_add_array.restype = ctypes.c_int
    library.seccomp_load.argtypes = [ctypes.c_void_p]
    library.seccomp_load.restype = ctypes.c_int
    library.seccomp_release.argtypes = [ctypes.c_void_p]
    allow, deny = 0x7FFF0000, 0x00050000 | errno.EPERM
    context = library.seccomp_init(deny if local else allow)
    if not context:
        raise RuntimeError("cannot initialize runner seccomp filter")
    try:
        if local:
            for name in LOCAL_SYSCALLS:
                syscall = library.seccomp_syscall_resolve_name(name)
                # The allowlist spans architectures and libseccomp versions.
                if syscall >= 0 and library.seccomp_rule_add(context, allow, syscall, 0) != 0:
                    raise RuntimeError(f"cannot allow sandbox syscall {name!r}")

            def allow_argument(name, index, op, value, other=0):
                syscall = library.seccomp_syscall_resolve_name(name)
                argument = SeccompArgument(index, op, value, other)
                if syscall < 0 or library.seccomp_rule_add_array(
                    context, allow, syscall, 1, ctypes.byref(argument),
                ) != 0:
                    raise RuntimeError(f"cannot restrict sandbox syscall {name!r}")

            # Permit fork, vfork and pthread flags. Exclude namespace, parent,
            # and tracing flags so every child stays supervised in its group.
            clone_flags = (
                0x000000FF  # Child exit signal.
                | 0x00014F00  # VM, FS, FILES, SIGHAND, VFORK, THREAD.
                | 0x013C0000  # SYSVSEM, SETTLS, PARENT_SETTID, CHILD_CLEARTID, CHILD_SETTID.
            )
            allow_argument(b"clone", 0, 7, 0xFFFFFFFFFFFFFFFF ^ clone_flags)
            for name in (b"prlimit64", b"getpgid", b"getsid"):
                allow_argument(name, 0, 4, 0)  # Only this process, including for hard resource limits.
            # fcntl commands for dup, descriptor flags, and file status flags.
            for command in (0, 1, 2, 3, 4, 1030):
                allow_argument(b"fcntl", 1, 4, command)
            # CPython's _Py_set_inheritable() calls ioctl(fd, FIOCLEX) and isatty() calls
            # ioctl(fd, TCGETS). Returning ENOTTY blocks all device ioctls while allowing
            # CPython to fall back cleanly to fcntl(F_SETFD, FD_CLOEXEC) instead of failing
            # _Py_fopen_obj() with EPERM ("Operation not permitted").
            ioctl_nr = library.seccomp_syscall_resolve_name(b"ioctl")
            if ioctl_nr >= 0 and library.seccomp_rule_add(context, 0x00050000 | errno.ENOTTY, ioctl_nr, 0) != 0:
                raise RuntimeError("cannot configure sandbox ioctl response")
            # glibc retries thread creation with clone on ENOSYS from clone3;
            # similarly libraries fall back from openat2 on ENOSYS.
            for fallback_name in (b"clone3", b"openat2"):
                fallback_nr = library.seccomp_syscall_resolve_name(fallback_name)
                if fallback_nr >= 0 and library.seccomp_rule_add(context, 0x00050000 | errno.ENOSYS, fallback_nr, 0) != 0:
                    raise RuntimeError(f"cannot configure sandbox {fallback_name!r} response")
            # Read-only xattr probes (cp / shutil.copy2) expect EOPNOTSUPP instead of EPERM.
            for xattr_name in (b"getxattr", b"lgetxattr", b"fgetxattr", b"listxattr", b"llistxattr", b"flistxattr"):
                xattr_nr = library.seccomp_syscall_resolve_name(xattr_name)
                if xattr_nr >= 0 and library.seccomp_rule_add(context, 0x00050000 | errno.EOPNOTSUPP, xattr_nr, 0) != 0:
                    raise RuntimeError(f"cannot configure sandbox {xattr_name!r} response")
        else:
            for name in BLOCKED_SYSCALLS:
                syscall = library.seccomp_syscall_resolve_name(name)
                if syscall < 0 or library.seccomp_rule_add(context, deny, syscall, 0) != 0:
                    raise RuntimeError("cannot configure runner seccomp filter")
        if library.seccomp_load(context) != 0:
            raise RuntimeError("cannot activate runner seccomp filter")
    finally:
        library.seccomp_release(context)


def apply_limits(timeout: int, resource_module, local: bool = False) -> None:
    limits = [
        (resource_module.RLIMIT_CORE, 0),
        (resource_module.RLIMIT_FSIZE, 64 * 1024 * 1024),
        (resource_module.RLIMIT_CPU, timeout + 1),
        (resource_module.RLIMIT_NPROC, 64),
        (resource_module.RLIMIT_NOFILE, 256),
    ]
    if local:
        # Virtual address space cap (2 GiB) stops unbounded mmap bombs while allowing
        # NumPy/OpenBLAS/pandas/matplotlib shared libraries to load; real group RSS
        # is still enforced at MAX_GROUP_RSS_BYTES (384 MiB) by enforce_group_memory().
        limits.append((resource_module.RLIMIT_AS, 2048 * 1024 * 1024))
    for limit, requested in limits:
        _soft, hard = resource_module.getrlimit(limit)
        value = requested if hard == resource_module.RLIM_INFINITY else min(requested, hard)
        resource_module.setrlimit(limit, (value, value))


def prctl(option, value):
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(option, value, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "sandbox prctl failed")


def install_landlock(workspace_fd, scratch, script):
    # Linux x86-64 and arm64 share these syscall numbers and UAPI layouts.
    if sys.platform != "linux" or os.uname().machine not in ("x86_64", "aarch64"):
        raise RuntimeError("unsupported sandbox architecture")
    libc = ctypes.CDLL(None, use_errno=True)
    create_ruleset, add_rule, restrict_self = 444, 445, 446
    abi = libc.syscall(create_ruleset, None, 0, 1)
    if abi < 1:  # ABI 1 (Linux 5.13+); ABI 2 adds refer (5.19+); ABI 3 adds truncate (6.2+).
        raise RuntimeError("landlock_unsupported")
    execute, write_file, read_file, read_dir = (1 << bit for bit in range(4))
    remove_dir, remove_file, make_dir, make_reg, refer, truncate = (1 << bit for bit in (4, 5, 7, 8, 13, 14))
    handled_bits = (1 << 13) - 1
    if abi >= 2:
        handled_bits |= refer
    if abi >= 3:
        handled_bits |= truncate
    handled = ctypes.c_uint64(handled_bits)
    ruleset = libc.syscall(create_ruleset, ctypes.byref(handled), ctypes.sizeof(handled), 0)
    if ruleset < 0:
        raise OSError(ctypes.get_errno(), "cannot create sandbox filesystem rules")

    class PathRule(ctypes.Structure):
        # Preserve the packed 12-byte ABI without Python 3.14+ writing a warning to the job's stderr.
        _layout_ = 'ms'
        _pack_ = 1
        _fields_ = [("access", ctypes.c_uint64), ("fd", ctypes.c_int)]

    def add(fd, access):
        rule = PathRule(access & handled_bits, fd)
        if libc.syscall(add_rule, ruleset, 1, ctypes.byref(rule), 0) < 0:
            raise OSError(ctypes.get_errno(), "cannot add sandbox filesystem rule")

    def add_path(path, access, optional=False):
        try:
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        except FileNotFoundError:
            if optional:
                return
            raise
        try:
            add(fd, access)
        finally:
            os.close(fd)

    try:
        # Every other path, including parent workspaces, application data,
        # /proc, and /dev/shm, remains outside the filesystem allowlist.
        for path in ("/usr/bin", "/bin", "/usr/lib", "/lib", "/lib64", "/usr/lib64", "/usr/local/lib"):
            add_path(path, execute | read_file | read_dir, optional=True)
        for path in ("/usr/share/fonts", "/usr/share/fontconfig", "/usr/share/kenshio", "/usr/share/zoneinfo",
                     "/usr/share/locale", "/etc/fonts", "/var/cache/fontconfig"):
            add_path(path, read_file | read_dir, optional=True)
        for path in ("/etc/ld.so.cache", "/etc/localtime", "/etc/mime.types", "/dev/urandom", "/dev/random"):
            add_path(path, read_file, optional=True)
        add_path("/dev/null", read_file | write_file | truncate)
        regular_files = read_file | read_dir | write_file | remove_dir | remove_file | make_dir | make_reg | refer | truncate
        add(workspace_fd, regular_files)
        add_path(scratch, regular_files)
        add_path(script, read_file)
        prctl(38, 1)  # PR_SET_NO_NEW_PRIVS
        if libc.syscall(restrict_self, ruleset, 0) < 0:
            raise OSError(ctypes.get_errno(), "cannot activate sandbox filesystem rules")
    finally:
        os.close(ruleset)


MAX_OUTPUT_BYTES = 64 * 1024
MAX_WORKSPACE_BYTES = 256 * 1024 * 1024
MAX_WORKSPACE_ENTRIES = 4096
MAX_RESULT_FILES = 200
MAX_CODE_BYTES = 128 * 1024
MAX_GROUP_RSS_BYTES = 384 * 1024 * 1024
INTERPRETERS = {"python": "/usr/bin/python3", "bash": "/bin/bash"}
DIRECTORY_FLAGS = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC if sys.platform == "linux" else 0


class WorkspaceError(Exception):
    pass


def snapshot(directory_fd, live=False):
    import stat

    files = {}
    count, total = 0, 0

    def visit(fd, prefix, depth):
        nonlocal count, total
        if depth > 32:
            raise WorkspaceError("workspace directory depth limit exceeded")
        with os.scandir(fd) as entries:
            for entry in entries:
                count += 1
                if count > MAX_WORKSPACE_ENTRIES:
                    raise WorkspaceError("workspace entry limit exceeded")
                relative = prefix + entry.name
                try:
                    metadata = entry.stat(follow_symlinks=False)
                    if stat.S_ISDIR(metadata.st_mode):
                        child_fd = os.open(entry.name, DIRECTORY_FLAGS, dir_fd=fd)
                        try:
                            visit(child_fd, relative + "/", depth + 1)
                        finally:
                            os.close(child_fd)
                    elif stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1:
                        total += metadata.st_size
                        if total > MAX_WORKSPACE_BYTES:
                            raise WorkspaceError("workspace byte limit exceeded")
                        files[relative] = (metadata.st_size, metadata.st_mtime_ns, metadata.st_ctime_ns, metadata.st_ino)
                    else:
                        raise WorkspaceError("workspace contains a link or special file")
                except (FileNotFoundError, NotADirectoryError):
                    if not live:
                        raise

    visit(directory_fd, "", 0)
    return files


def public_path(path):
    # Match the workspace API's consumable relative paths and avoid lossy byte names.
    segments = path.split("/")
    return (
        len(path) <= 200 and len(segments) <= 12 and path == path.strip()
        and "\\" not in path and not (len(path) > 1 and path[0].isascii() and path[0].isalpha() and path[1] == ":")
        and all(len(segment) <= 64 and not segment.startswith(".") for segment in segments)
        and not any(ord(char) < 32 or 0xD800 <= ord(char) <= 0xDFFF for char in path)
    )


def stop_local_group(process):
    import signal

    # WNOWAIT keeps the leader's PID reserved until the group is signaled.
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    while True:
        try:
            pid, status = os.waitpid(-process.pid, 0)
        except ChildProcessError:
            break
        if pid == process.pid:
            process.returncode = os.waitstatus_to_exitcode(status)


def enforce_group_memory(process_group):
    # The supervisor can inspect procfs. The scripts cannot. Sum resident
    # pages as an upper estimate, including any pages shared between children.
    max_pages = MAX_GROUP_RSS_BYTES // os.sysconf("SC_PAGE_SIZE")
    pages = 0
    with os.scandir("/proc") as entries:
        for entry in entries:
            if not entry.name.isdecimal():
                continue
            try:
                with open(os.path.join(entry.path, "stat"), "rb") as handle:
                    fields = handle.read().rsplit(b")", 1)[1].split()
            except (FileNotFoundError, PermissionError, ProcessLookupError):
                continue
            if int(fields[2]) == process_group:
                pages += max(int(fields[21]), 0)
                if pages > max_pages:
                    raise WorkspaceError("local sandbox process group exceeded its memory budget")


def run_local(directory_fd, scratch, interpreter, code, timeout, control_fd):
    import resource
    import selectors
    import signal
    import subprocess
    import time
    from pathlib import Path

    if os.geteuid() == 0 or os.getuid() != os.geteuid():
        raise RuntimeError("local sandbox requires an unprivileged identity")
    prctl(36, 1)  # PR_SET_CHILD_SUBREAPER, including after the script leader exits.
    prctl(4, 0)  # PR_SET_DUMPABLE; child prepares without being traceable by peers.
    script = Path(scratch) / ("main.py" if interpreter == "python" else "main.sh")
    script.write_text(code, encoding="utf-8")
    options = ("-I", "-B", "-u") if interpreter == "python" else ("--noprofile", "--norc")
    command = [os.path.realpath(INTERPRETERS[interpreter]), *options, str(script)]
    temp_dir = Path(scratch) / "tmp"
    temp_dir.mkdir(mode=0o700)
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": str(temp_dir),
        "TMPDIR": str(temp_dir),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "MPLBACKEND": "Agg",
        "MPLCONFIGDIR": str(temp_dir),
        "MATPLOTLIBRC": "/usr/share/kenshio",
        "OPENBLAS_NUM_THREADS": "1",
        "OMP_NUM_THREADS": "1",
    }

    def isolate():
        os.fchdir(directory_fd)
        apply_limits(timeout, resource, local=True)
        # Descendants inherit a single-CPU affinity. They cannot widen it via seccomp.
        os.sched_setaffinity(0, {min(os.sched_getaffinity(0))})
        install_landlock(directory_fd, temp_dir, script)
        install_filter(local=True)

    cancelled = False

    def cancel(_signum, _frame):
        nonlocal cancelled
        cancelled = True

    signal.signal(signal.SIGTERM, cancel)
    deadline = time.monotonic() + timeout
    timed_out = False
    next_workspace_scan = time.monotonic() + 0.5
    next_memory_scan = time.monotonic()
    with selectors.DefaultSelector() as selector:
        if control_fd is not None:
            selector.register(control_fd, selectors.EVENT_READ)
        if cancelled or selector.select(0):
            raise RuntimeError("local sandbox run cancelled")
        process = subprocess.Popen(
            command, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            start_new_session=True, preexec_fn=isolate,
        )
        outputs = {process.stdout: bytearray(), process.stderr: bytearray()}
        with process.stdout, process.stderr:
            try:
                for stream in outputs:
                    os.set_blocking(stream.fileno(), False)
                    selector.register(stream, selectors.EVENT_READ)
                while not cancelled:
                    if os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG):
                        break
                    now = time.monotonic()
                    if now >= deadline:
                        timed_out = True
                        break
                    if now >= next_memory_scan:
                        enforce_group_memory(process.pid)
                        next_memory_scan = now + 0.05
                    if now >= next_workspace_scan:
                        snapshot(directory_fd, live=True)
                        next_workspace_scan = now + 0.5
                    for key, _ in selector.select(min(0.05, deadline - now)):
                        if key.fileobj == control_fd:
                            cancelled = True
                            break
                        data = os.read(key.fd, MAX_OUTPUT_BYTES)
                        if data:
                            buffer = outputs[key.fileobj]
                            buffer.extend(data[: MAX_OUTPUT_BYTES - len(buffer)])
                        else:
                            selector.unregister(key.fileobj)
            finally:
                stop_local_group(process)

            # The leader can exit with data still buffered in the kernel pipes.
            for stream, buffer in outputs.items():
                while len(buffer) < MAX_OUTPUT_BYTES:
                    try:
                        data = os.read(stream.fileno(), MAX_OUTPUT_BYTES - len(buffer))
                    except BlockingIOError:
                        break
                    if not data:
                        break
                    buffer.extend(data)
    if cancelled:
        raise RuntimeError("local sandbox run cancelled")
    return {
        "ok": process.returncode == 0 and not timed_out,
        "exitCode": process.returncode,
        "timedOut": timed_out,
        "stdout": outputs[process.stdout].decode("utf-8", errors="replace"),
        "stderr": outputs[process.stderr].decode("utf-8", errors="replace"),
    }


def local_main(mode, root):
    import json
    import re
    import tempfile
    from pathlib import Path

    os.umask(0o077)
    root = Path(root)
    if not root.is_absolute() or root.resolve() != root:
        raise WorkspaceError("invalid sandbox workspace root")
    root.mkdir(parents=True, exist_ok=True)
    root_fd = os.open(root, DIRECTORY_FLAGS)
    try:
        if mode == "--local-probe":
            with tempfile.TemporaryDirectory(prefix="kenshio-probe-", dir=root) as workspace:
                fd = os.open(workspace, DIRECTORY_FLAGS)
                try:
                    probe_local(fd)
                finally:
                    os.close(fd)
            return {"ready": True}

        # Keep stdin open after this line. EOF requests shutdown if Node exits.
        payload = json.loads(sys.stdin.buffer.readline(MAX_CODE_BYTES * 6 + 4096))
        scope = payload["scopeHash"]
        language = payload["language"]
        code = payload["code"]
        timeout = payload["timeoutSec"]
        if (
            not isinstance(scope, str) or not re.fullmatch(r"[a-f0-9]{16,64}", scope)
            or language not in INTERPRETERS or not isinstance(code, str) or not code.strip()
            or len(code.encode("utf-8")) > MAX_CODE_BYTES or type(timeout) is not int or not 1 <= timeout <= 60
        ):
            raise WorkspaceError("invalid local sandbox request")
        try:
            os.mkdir(scope, dir_fd=root_fd)
        except FileExistsError:
            pass
        fd = os.open(scope, DIRECTORY_FLAGS, dir_fd=root_fd)
        try:
            before = snapshot(fd)
            with tempfile.TemporaryDirectory(prefix="kenshio-run-", dir="/tmp") as scratch:
                result = run_local(fd, scratch, language, code, timeout, sys.stdin.fileno())
            after = snapshot(fd)
        finally:
            os.close(fd)
        result["changedFiles"] = [
            {"path": path, "size": data[0]} for path, data in sorted(after.items())
            if before.get(path) != data and public_path(path)
        ][:MAX_RESULT_FILES]
        return result
    finally:
        os.close(root_fd)


def probe_local(directory_fd):
    import tempfile

    with tempfile.TemporaryDirectory(prefix="kenshio-run-", dir="/tmp") as scratch:
        python = run_local(directory_fd, scratch, "python", """
import errno, os, socket

def denied(action):
    try:
        action()
    except OSError as error:
        if error.errno in (errno.EPERM, errno.EACCES):
            return
        raise
    raise RuntimeError('missing sandbox restriction')

denied(lambda: open('/etc/passwd', 'rb'))
denied(lambda: os.listdir('..'))
denied(lambda: os.listdir('/proc'))
denied(socket.socket)
denied(lambda: os.kill(os.getppid(), 0))
with open('probe.txt', 'w') as file:
    file.write('ready')
""", 3, None)
    with tempfile.TemporaryDirectory(prefix="kenshio-run-", dir="/tmp") as scratch:
        bash = run_local(directory_fd, scratch, "bash", "cat probe.txt", 3, None)
    if not python["ok"] or not bash["ok"] or bash["stdout"] != "ready":
        raise RuntimeError("local sandbox readiness probe failed")


def probe_failure_reason(error: Exception) -> str:
    text = str(error).lower()
    if "landlock_unsupported" in text or "landlock" in text:
        return "landlock_unsupported"
    if "seccomp" in text:
        return "seccomp_unsupported"
    if "unsupported sandbox architecture" in text:
        return "unsupported_arch"
    if "unprivileged identity" in text:
        return "root_uid_forbidden"
    return "probe_failed"


def main() -> None:
    import resource

    if len(sys.argv) == 3 and sys.argv[1] in ("--local-probe", "--local-run"):
        import json
        try:
            print(json.dumps(local_main(sys.argv[1], sys.argv[2]), ensure_ascii=True))
        except WorkspaceError as error:
            if sys.argv[1] == "--local-probe":
                print(json.dumps({"ready": False, "reason": "workspace_invalid"}))
            else:
                print(json.dumps({"error": str(error)}))
        except Exception as error:
            if sys.argv[1] == "--local-probe":
                print(json.dumps({"ready": False, "reason": probe_failure_reason(error)}))
            else:
                print(json.dumps({"error": "isolated local sandbox unavailable"}))
        return
    if os.geteuid() == 0 or len(sys.argv) != 4 or sys.argv[1] not in ("python3", "bash"):
        raise SystemExit("runner must execute a supported script as a non-root identity")
    timeout = int(sys.argv[3])
    apply_limits(timeout, resource)
    install_filter()
    os.execvp(sys.argv[1], sys.argv[1:3])


if __name__ == "__main__":
    main()
