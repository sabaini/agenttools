from __future__ import annotations

import importlib.util
import io
import json
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch


MODULE_PATH = Path(__file__).parents[1] / "scripts" / "preflight.py"
SPEC = importlib.util.spec_from_file_location("reproduce_issue_preflight", MODULE_PATH)
assert SPEC and SPEC.loader
preflight = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(preflight)


def successful_probes(
    *, arch: str = "amd64", pools: list | None = None, controllers: dict | None = None
):
    pools = (
        pools
        if pools is not None
        else [{"name": "default", "driver": "zfs", "status": "Created"}]
    )
    controllers = controllers if controllers is not None else {"local": {}}

    def fake_run(argv):
        command = tuple(argv[1:])
        if command == ("--print-architecture",):
            return {"ok": True, "stdout": arch}
        if command == ("--force-local", "info"):
            return {"ok": True, "stdout": "api_extensions: []"}
        if command == ("--version",):
            return {"ok": True, "stdout": "5.21.5 LTS"}
        if command == (
            "--force-local",
            "storage",
            "list",
            "--format=json",
        ):
            return {"ok": True, "stdout": json.dumps(pools)}
        if command == ("version",):
            return {"ok": True, "stdout": "3.6.25-genericlinux-amd64"}
        if command == ("clouds", "--client", "--all", "--format=json"):
            return {
                "ok": True,
                "stdout": json.dumps(
                    {
                        "localhost": {
                            "type": "lxd",
                            "defined": "built-in",
                            "credential-count": 1,
                        }
                    }
                ),
            }
        if command == ("controllers", "--format=json"):
            return {
                "ok": True,
                "stdout": json.dumps({"controllers": controllers}),
            }
        raise AssertionError(f"unexpected probe: {argv}")

    return fake_run


class PreflightTests(unittest.TestCase):
    def run_main(self, fake_run, which=None, kernel_arch="x86_64"):
        which = which or (lambda name: f"/usr/bin/{name}")
        with (
            patch.object(preflight.shutil, "which", side_effect=which),
            patch.object(preflight.platform, "machine", return_value=kernel_arch),
            patch.object(preflight, "run", side_effect=fake_run),
            redirect_stdout(io.StringIO()) as output,
        ):
            return_code = preflight.main()
        return return_code, json.loads(output.getvalue())

    def test_healthy_local_substrate_is_feasible(self):
        return_code, result = self.run_main(successful_probes())

        self.assertEqual(return_code, 0)
        self.assertTrue(result["feasible"])
        self.assertEqual(result["blockers"], [])
        self.assertEqual(result["checks"]["juju"]["local_lxd_clouds"], ["localhost"])

    def test_non_amd64_package_architecture_is_a_blocker(self):
        return_code, result = self.run_main(successful_probes(arch="arm64"))

        self.assertEqual(return_code, 1)
        self.assertFalse(result["feasible"])
        self.assertIn("package architecture", result["blockers"][0])

    def test_non_amd64_kernel_is_a_blocker_even_with_amd64_userspace(self):
        return_code, result = self.run_main(
            successful_probes(arch="amd64"), kernel_arch="aarch64"
        )

        self.assertEqual(return_code, 1)
        self.assertFalse(result["feasible"])
        self.assertIn("host kernel architecture", result["blockers"][0])

    def test_missing_controller_is_warning_not_blocker(self):
        return_code, result = self.run_main(successful_probes(controllers={}))

        self.assertEqual(return_code, 0)
        self.assertTrue(result["feasible"])
        self.assertTrue(any("controller" in item for item in result["warnings"]))

    def test_missing_lxd_storage_pool_is_a_blocker(self):
        return_code, result = self.run_main(successful_probes(pools=[]))

        self.assertEqual(return_code, 1)
        self.assertFalse(result["feasible"])
        self.assertTrue(any("storage pool" in item for item in result["blockers"]))

    def test_unusable_lxd_storage_pool_is_a_blocker(self):
        pools = [{"name": "broken", "driver": "zfs", "status": "Error"}]
        return_code, result = self.run_main(successful_probes(pools=pools))

        self.assertEqual(return_code, 1)
        self.assertEqual(result["checks"]["lxd"]["usable_storage_pools"], [])
        self.assertTrue(any("status Created" in item for item in result["blockers"]))

    def test_malformed_storage_json_is_a_blocker(self):
        base_run = successful_probes()

        def fake_run(argv):
            if tuple(argv[1:]) == (
                "--force-local",
                "storage",
                "list",
                "--format=json",
            ):
                return {"ok": True, "stdout": "not json"}
            return base_run(argv)

        return_code, result = self.run_main(fake_run)

        self.assertEqual(return_code, 1)
        self.assertFalse(result["feasible"])
        self.assertTrue(any("storage pool" in item for item in result["blockers"]))

    def test_missing_lxc_command_is_a_blocker(self):
        return_code, result = self.run_main(
            successful_probes(),
            which=lambda name: None if name == "lxc" else f"/usr/bin/{name}",
        )

        self.assertEqual(return_code, 1)
        self.assertFalse(result["checks"]["lxd"]["installed"])
        self.assertIn("lxc command is not installed", result["blockers"])

    def test_missing_local_cloud_credentials_is_warning_not_blocker(self):
        base_run = successful_probes()

        def fake_run(argv):
            if tuple(argv[1:]) == (
                "clouds",
                "--client",
                "--all",
                "--format=json",
            ):
                return {
                    "ok": True,
                    "stdout": json.dumps(
                        {
                            "localhost": {
                                "type": "lxd",
                                "defined": "built-in",
                                "credential-count": 0,
                            },
                            "remote-lxd": {
                                "type": "lxd",
                                "defined": "local",
                                "credential-count": 1,
                            },
                        }
                    ),
                }
            return base_run(argv)

        return_code, result = self.run_main(fake_run)

        self.assertEqual(return_code, 0)
        self.assertTrue(result["feasible"])
        self.assertEqual(result["checks"]["juju"]["local_lxd_clouds"], ["localhost"])
        self.assertTrue(any("credential" in item for item in result["warnings"]))

    def test_user_defined_lxd_cloud_named_localhost_is_a_blocker(self):
        base_run = successful_probes()

        def fake_run(argv):
            if tuple(argv[1:]) == (
                "clouds",
                "--client",
                "--all",
                "--format=json",
            ):
                return {
                    "ok": True,
                    "stdout": json.dumps(
                        {
                            "localhost": {
                                "type": "lxd",
                                "defined": "local",
                                "credential-count": 1,
                            }
                        }
                    ),
                }
            return base_run(argv)

        return_code, result = self.run_main(fake_run)

        self.assertEqual(return_code, 1)
        self.assertFalse(result["feasible"])
        self.assertEqual(result["checks"]["juju"]["local_lxd_clouds"], [])


if __name__ == "__main__":
    unittest.main()
