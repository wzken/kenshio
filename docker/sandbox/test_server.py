import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch


def load_module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(f"{name}.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


server = load_module("server")
runner = load_module("runner")


class CoordinatorTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(server.signal, "SIGKILL", 9, create=True))

    def test_capabilities_are_required_even_for_root(self):
        with patch.object(server.os, "geteuid", return_value=0, create=True):
            with patch.object(server.Path, "read_text", return_value="CapEff:\t0000000000000000\n"):
                with self.assertRaisesRegex(RuntimeError, "CAP_SETUID"):
                    server.require_runner_caps()
            with patch.object(server.Path, "read_text", return_value="CapEff:\t00000000000000ea\n"):
                server.require_runner_caps()

    def test_nonroot_coordinator_fails_before_serving(self):
        with patch.object(server.os, "geteuid", return_value=1000, create=True):
            with self.assertRaisesRegex(RuntimeError, "UID 0"):
                server.require_runner_caps()

    def test_invalid_bearer_config_fails_before_startup(self):
        for token in ("", "two words", "  token  ", "令牌"):
            with self.subTest(token=token), patch.object(server, "TOKEN", token):
                with patch.object(server, "harden_server_process") as harden:
                    with self.assertRaisesRegex(SystemExit, "ASCII bearer token"):
                        server.main()
                    harden.assert_not_called()

    def test_invalid_bearer_header_returns_unauthorized(self):
        handler = Mock(path="/exec", headers={"Authorization": "Bearer clé"})
        with patch.object(server, "TOKEN", "fixture-token"):
            server.SandboxHandler.do_POST(handler)
        handler._send.assert_called_once_with(401, {"error": "unauthorized"})

    def test_startup_probe_runs_the_real_drop_privilege_entrypoint(self):
        with patch.object(server.subprocess, "run", return_value=Mock(returncode=0)) as run:
            server.probe_runner(20400)
        command = run.call_args.args[0]
        self.assertIn("--reuid=20400", command)
        self.assertIn("--regid=20400", command)
        self.assertIn("/opt/sandbox/runner.py", command)
        self.assertEqual(set(run.call_args.kwargs["env"]), {"PATH"})

    def test_startup_probe_refuses_unusable_uid_or_filter(self):
        with patch.object(server.subprocess, "run", return_value=Mock(returncode=1)):
            with self.assertRaisesRegex(RuntimeError, "UID/GID 20400"):
                server.probe_runner(20400)

    def test_tmpfs_acl_probe_targets_tmp_and_fails_closed(self):
        with patch.object(server.tempfile, "TemporaryDirectory") as temporary:
            temporary.return_value.__enter__.return_value = "/tmp/probe"
            with patch.object(server, "grant_workspace", return_value=True):
                server.probe_tmp_acl(20400)
            temporary.assert_called_once_with(prefix="tmp-acl-probe-", dir="/tmp")
        with patch.object(server.tempfile, "TemporaryDirectory") as temporary:
            temporary.return_value.__enter__.return_value = "/tmp/probe"
            with patch.object(server, "grant_workspace", return_value=False):
                with self.assertRaisesRegex(RuntimeError, "tmpfs must support POSIX ACLs"):
                    server.probe_tmp_acl(20400)

    def test_scope_identities_are_persisted_separately_and_never_reused(self):
        with tempfile.TemporaryDirectory() as root:
            state_root = Path(root) / ".sandbox-state"
            state_root.mkdir()
            scope_a = Path(root) / ("a" * 16)
            scope_b = Path(root) / ("b" * 16)
            with patch.object(server, "UID_STATE_ROOT", state_root):
                with patch.object(server, "UID_STATE_FILE", state_root / "next-uid"):
                    first = server.runner_identity(scope_a)
                    second = server.runner_identity(scope_b)
                    self.assertGreater(first[0], server.BOT_UID)
                    self.assertLess(second[0], 65_536)
                    self.assertEqual(server.runner_identity(scope_a), first)
                    self.assertNotEqual(first, second)
                    self.assertFalse(scope_a.exists())
                    (state_root / "next-uid").unlink()
                    self.assertGreater(server.runner_identity(Path(root) / ("c" * 16))[0], second[0])

    def test_runner_identity_exhaustion_keeps_existing_scopes_usable(self):
        with tempfile.TemporaryDirectory() as root:
            state_root = Path(root)
            next_uid = state_root / "next-uid"
            last_uid = server.RUNNER_UID_LIMIT - 1
            next_uid.write_text(str(last_uid), encoding="ascii")
            with patch.object(server, "UID_STATE_ROOT", state_root), patch.object(server, "UID_STATE_FILE", next_uid):
                scope = state_root / ("a" * 16)
                self.assertEqual(server.runner_identity(scope), (last_uid, last_uid))
                with self.assertRaisesRegex(RuntimeError, "UID space exhausted"):
                    server.runner_identity(state_root / ("b" * 16))
                self.assertEqual(server.runner_identity(scope), (last_uid, last_uid))

    def test_corrupt_identity_state_fails_closed(self):
        with tempfile.TemporaryDirectory() as root:
            state_root = Path(root)
            identity = state_root / ("a" * 16)
            identity.write_text("0", encoding="ascii")
            with patch.object(server, "UID_STATE_ROOT", state_root):
                with self.assertRaisesRegex(RuntimeError, "out of range"):
                    server.runner_identity(Path(root) / identity.name)

    def test_workspace_acl_preserves_bot_access_without_sharing_runner_groups(self):
        with patch.object(server, "setfacl", return_value=True) as acl:
            self.assertTrue(server.grant_workspace(Path("scope"), 200001))
            for call in acl.call_args_list:
                self.assertRegex(call.args[1], r"u:1000:rw[xX]")
                self.assertRegex(call.args[1], r"u:200001:rw[xX]")
                self.assertIn("o::---", call.args[1])
        command = server.runner_helper(200001, 200001, ["python3"])
        self.assertIn("--clear-groups", command)
        self.assertIn("--no-new-privs", command)

    def test_acl_failure_prevents_execution(self):
        with tempfile.TemporaryDirectory() as root:
            with patch.object(server, "prepare_workspace", return_value=Path(root)):
                with patch.object(server, "runner_identity", return_value=(200001, 200001)):
                    with patch.object(server, "grant_workspace", return_value=False):
                        with patch.object(server, "revoke_workspace", return_value=True):
                            with patch.object(server.subprocess, "Popen") as execute:
                                status, payload = server.execute_request("a" * 16, "python", "print(1)", 1)
                                self.assertEqual(status, 500)
                                self.assertIn("ACL", payload["error"])
                                execute.assert_not_called()

    def test_invalid_scope_cannot_prepare_a_path(self):
        for scope in ("../other", "/tmp/other", "a" * 15, "g" * 16):
            with self.assertRaisesRegex(ValueError, "scopeHash"):
                server.prepare_workspace(scope)

    def test_group_is_signaled_before_leader_is_reaped(self):
        proc = Mock(pid=123)
        proc.wait.return_value = 0
        calls = Mock()
        calls.attach_mock(proc.wait, "wait")
        with patch.object(server.os, "killpg", calls.killpg, create=True):
            with patch.object(server, "runner_processes_alive", calls.alive):
                calls.alive.return_value = False
                self.assertEqual(server.finish_runner(proc, 200001), 0)
        self.assertEqual([call[0] for call in calls.mock_calls], ["killpg", "wait", "alive"])
        calls.killpg.assert_called_once_with(123, server.signal.SIGKILL)
        calls.alive.assert_called_once_with(200001)

    def test_uncertain_process_cleanup_terminates_the_sidecar(self):
        proc = Mock(pid=123)
        with patch.object(server.os, "killpg", create=True):
            with patch.object(server, "runner_processes_alive", return_value=True):
                with patch.object(server.os, "_exit", side_effect=SystemExit) as terminate:
                    with self.assertRaises(SystemExit):
                        server.finish_runner(proc, 200001)
                    terminate.assert_called_once_with(1)

    def test_revoke_closes_runners_access_at_workspace_root(self):
        with patch.object(server, "setfacl", return_value=True) as acl:
            self.assertTrue(server.revoke_workspace(Path("scope"), 200001))
        acl.assert_called_once_with(["scope"], "u:200001:---,d:u:200001:---,o::---")

    def test_unsafe_cleanup_removes_new_links_without_following_them(self):
        with tempfile.TemporaryDirectory() as root:
            workdir = Path(root)
            target = workdir / "target.txt"
            target.write_text("keep", encoding="utf-8")
            (workdir / "link").symlink_to(target)
            nested = workdir / "nested"
            nested.mkdir()
            (nested / "escape").symlink_to(workdir)
            paths = server.unsafe_paths(workdir)
            self.assertEqual({path.relative_to(workdir).as_posix() for path in paths}, {"link", "nested/escape"})
            self.assertTrue(server.cleanup_unsafe_paths(workdir, paths))
            self.assertEqual(target.read_text(encoding="utf-8"), "keep")
            self.assertFalse((workdir / "link").exists())
            self.assertFalse((nested / "escape").exists())
            self.assertTrue(nested.is_dir())

    def test_unsafe_cleanup_refuses_paths_outside_the_workspace(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as outside:
            victim = Path(outside) / "victim.txt"
            victim.write_text("keep", encoding="utf-8")
            self.assertFalse(server.cleanup_unsafe_paths(Path(root), [victim]))
            self.assertEqual(victim.read_text(encoding="utf-8"), "keep")


class RunnerTests(unittest.TestCase):
    def test_seccomp_blocks_socket_creation_and_releases_context(self):
        library = Mock()
        library.seccomp_init.return_value = 123
        library.seccomp_syscall_resolve_name.side_effect = [41, 53, 425, 112, 109]
        library.seccomp_rule_add.return_value = 0
        library.seccomp_load.return_value = 0
        with patch.object(runner.ctypes, "CDLL", return_value=library):
            runner.install_filter()
        self.assertEqual(library.seccomp_rule_add.call_count, 5)
        self.assertEqual([call.args[0] for call in library.seccomp_syscall_resolve_name.call_args_list],
                         [b"socket", b"socketpair", b"io_uring_setup", b"setsid", b"setpgid"])
        library.seccomp_release.assert_called_once_with(123)

    def test_local_seccomp_handles_python_file_open_and_realpath(self):
        library = Mock()
        library.seccomp_init.return_value = 456
        resolved = {}

        def resolve(name):
            resolved.setdefault(name, len(resolved) + 1)
            return resolved[name]

        library.seccomp_syscall_resolve_name.side_effect = resolve
        library.seccomp_rule_add.return_value = 0
        library.seccomp_rule_add_array.return_value = 0
        library.seccomp_load.return_value = 0
        with patch.object(runner.ctypes, "CDLL", return_value=library):
            runner.install_filter(local=True)
        self.assertIn(b"readlink", resolved)
        self.assertIn(b"readlinkat", resolved)
        self.assertIn(b"flock", resolved)
        self.assertIn(b"ioctl", resolved)
        self.assertIn(b"openat2", resolved)
        ioctl_calls = [
            call.args for call in library.seccomp_rule_add.call_args_list
            if call.args[2] == resolved[b"ioctl"]
        ]
        self.assertEqual(ioctl_calls, [(456, 0x00050000 | runner.errno.ENOTTY, resolved[b"ioctl"], 0)])
        openat2_calls = [
            call.args for call in library.seccomp_rule_add.call_args_list
            if call.args[2] == resolved[b"openat2"]
        ]
        self.assertEqual(openat2_calls, [(456, 0x00050000 | runner.errno.ENOSYS, resolved[b"openat2"], 0)])
        library.seccomp_release.assert_called_once_with(456)

    def test_seccomp_install_failure_fails_closed(self):
        library = Mock()
        library.seccomp_init.return_value = 123
        library.seccomp_syscall_resolve_name.return_value = 41
        library.seccomp_rule_add.return_value = 0
        library.seccomp_load.return_value = -1
        with patch.object(runner.ctypes, "CDLL", return_value=library):
            with self.assertRaisesRegex(RuntimeError, "activate"):
                runner.install_filter()
        library.seccomp_release.assert_called_once_with(123)

    def test_resource_limits_clamp_to_the_current_hard_limit(self):
        resource = Mock()
        resource.RLIM_INFINITY = -1
        resource.RLIMIT_CORE = 1
        resource.RLIMIT_FSIZE = 2
        resource.RLIMIT_CPU = 3
        resource.RLIMIT_NPROC = 4
        resource.RLIMIT_NOFILE = 5
        resource.getrlimit.side_effect = [
            (0, 0),
            (64 * 1024 * 1024, 1024),
            (60, 3),
            (64, -1),
            (256, 128),
        ]
        runner.apply_limits(30, resource)
        self.assertEqual(
            [call.args for call in resource.setrlimit.call_args_list],
            [
                (1, (0, 0)),
                (2, (1024, 1024)),
                (3, (3, 3)),
                (4, (64, 64)),
                (5, (128, 128)),
            ],
        )

    def test_local_resource_limits_allow_scientific_python_virtual_memory(self):
        resource = Mock()
        resource.RLIM_INFINITY = -1
        resource.RLIMIT_CORE = 1
        resource.RLIMIT_FSIZE = 2
        resource.RLIMIT_CPU = 3
        resource.RLIMIT_NPROC = 4
        resource.RLIMIT_NOFILE = 5
        resource.RLIMIT_AS = 6
        resource.getrlimit.side_effect = [(-1, -1)] * 6
        runner.apply_limits(30, resource, local=True)
        limits = dict(call.args for call in resource.setrlimit.call_args_list)
        self.assertEqual(limits[6], (2048 * 1024 * 1024, 2048 * 1024 * 1024))

    def test_probe_failure_reason_maps_known_isolation_causes(self):
        self.assertEqual(runner.probe_failure_reason(RuntimeError("landlock_unsupported")), "landlock_unsupported")
        self.assertEqual(runner.probe_failure_reason(RuntimeError("cannot activate runner seccomp filter")), "seccomp_unsupported")
        self.assertEqual(runner.probe_failure_reason(RuntimeError("unsupported sandbox architecture")), "unsupported_arch")
        self.assertEqual(runner.probe_failure_reason(RuntimeError("local sandbox requires an unprivileged identity")), "root_uid_forbidden")
        self.assertEqual(runner.probe_failure_reason(RuntimeError("unexpected")), "probe_failed")


if __name__ == "__main__":
    unittest.main()
