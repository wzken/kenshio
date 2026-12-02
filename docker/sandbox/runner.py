#!/usr/bin/env python3
"""Apply limits and install the inherited sandbox filter before executing a script."""

import ctypes
import errno
import os
import sys

BLOCKED_SYSCALLS = (b"socket", b"socketpair", b"io_uring_setup", b"setsid", b"setpgid")


def install_filter() -> None:
    library = ctypes.CDLL("libseccomp.so.2", use_errno=True)
    library.seccomp_init.argtypes = [ctypes.c_uint32]
    library.seccomp_init.restype = ctypes.c_void_p
    library.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    library.seccomp_syscall_resolve_name.restype = ctypes.c_int
    library.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    library.seccomp_rule_add.restype = ctypes.c_int
    library.seccomp_load.argtypes = [ctypes.c_void_p]
    library.seccomp_load.restype = ctypes.c_int
    library.seccomp_release.argtypes = [ctypes.c_void_p]
    context = library.seccomp_init(0x7FFF0000)
    if not context:
        raise RuntimeError("cannot initialize runner seccomp filter")
    try:
        for name in BLOCKED_SYSCALLS:
            syscall = library.seccomp_syscall_resolve_name(name)
            if syscall < 0 or library.seccomp_rule_add(context, 0x00050000 | errno.EPERM, syscall, 0) != 0:
                raise RuntimeError("cannot configure runner seccomp filter")
        if library.seccomp_load(context) != 0:
            raise RuntimeError("cannot activate runner seccomp filter")
    finally:
        library.seccomp_release(context)


def main() -> None:
    import resource

    if os.geteuid() == 0 or len(sys.argv) != 4 or sys.argv[1] not in ("python3", "bash"):
        raise SystemExit("runner must execute a supported script as a non-root identity")
    timeout = int(sys.argv[3])
    for limit, value in (
        (resource.RLIMIT_CORE, 0),
        (resource.RLIMIT_FSIZE, 64 * 1024 * 1024),
        (resource.RLIMIT_CPU, timeout + 1),
        (resource.RLIMIT_NPROC, 64),
        (resource.RLIMIT_NOFILE, 256),
    ):
        resource.setrlimit(limit, (value, value))
    install_filter()
    os.execvp(sys.argv[1], sys.argv[1:3])


if __name__ == "__main__":
    main()
