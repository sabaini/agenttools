#!/usr/bin/env python3
"""Check whether the host supports the local issue-reproduction skill.

Usage:
    python3 scripts/preflight.py

Output:
    A local-repro-preflight.v1 JSON document on stdout.

Exit behavior:
    0 when the required local amd64/LXD/Juju substrate is available.
    1 when one or more blockers are found. Details remain in the JSON output.

Requirements:
    Python 3 and the host commands inspected by the skill (`dpkg`, `lxc`, `juju`).
    The probes are read-only and force LXC to use the local Unix-socket server.
"""

from __future__ import annotations

import json
import platform
import shutil
import subprocess
import sys
from typing import Any

TIMEOUT_SECONDS = 15


def run(argv: list[str]) -> dict[str, Any]:
    """Run a read-only probe and return a compact result."""
    try:
        proc = subprocess.run(
            argv,
            check=False,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": f"timed out after {TIMEOUT_SECONDS}s"}
    except OSError as exc:
        return {"ok": False, "error": str(exc)}

    result: dict[str, Any] = {"ok": proc.returncode == 0}
    if proc.returncode != 0:
        result["returncode"] = proc.returncode
        result["error"] = (proc.stderr or proc.stdout).strip()[-500:]
    else:
        result["stdout"] = proc.stdout.strip()
    return result


def parse_json_probe(probe: dict[str, Any]) -> Any | None:
    if not probe.get("ok"):
        return None
    try:
        return json.loads(probe.get("stdout", ""))
    except json.JSONDecodeError:
        return None


def main() -> int:
    blockers: list[str] = []
    warnings: list[str] = []

    kernel_architecture = platform.machine().lower()
    dpkg_path = shutil.which("dpkg")
    arch_probe = run([dpkg_path, "--print-architecture"]) if dpkg_path else None
    package_architecture = (
        arch_probe.get("stdout") if arch_probe and arch_probe.get("ok") else None
    )
    kernel_architecture_ok = kernel_architecture in {"amd64", "x86_64"}
    package_architecture_ok = package_architecture in {None, "amd64", "x86_64"}
    architecture_ok = kernel_architecture_ok and package_architecture_ok
    if not kernel_architecture_ok:
        blockers.append(
            f"host kernel architecture is {kernel_architecture!r}; v1 requires amd64"
        )
    if not package_architecture_ok:
        blockers.append(
            f"package architecture is {package_architecture!r}; v1 requires amd64"
        )

    lxc_path = shutil.which("lxc")
    lxd_info = (
        run([lxc_path, "--force-local", "info"])
        if lxc_path
        else {"ok": False, "error": "lxc not found"}
    )
    lxd_version = run([lxc_path, "--version"]) if lxc_path else {"ok": False}
    storage_probe = (
        run(
            [
                lxc_path,
                "--force-local",
                "storage",
                "list",
                "--format=json",
            ]
        )
        if lxc_path and lxd_info.get("ok")
        else {"ok": False}
    )
    storage_data = parse_json_probe(storage_probe)
    storage_pools = []
    if isinstance(storage_data, list):
        storage_pools = [
            {
                "name": item.get("name"),
                "driver": item.get("driver"),
                "status": item.get("status"),
                "usable": str(item.get("status", "")).lower() == "created",
            }
            for item in storage_data
            if isinstance(item, dict)
        ]
    usable_storage_pools = [pool for pool in storage_pools if pool["usable"]]

    if not lxc_path:
        blockers.append("lxc command is not installed")
    elif not lxd_info.get("ok"):
        blockers.append(
            f"LXD is not responsive: {lxd_info.get('error', 'unknown error')}"
        )
    elif not usable_storage_pools:
        blockers.append(
            "LXD has no usable storage pool (status Created) for local "
            "instances/volumes"
        )

    juju_path = shutil.which("juju")
    juju_version = (
        run([juju_path, "version"])
        if juju_path
        else {"ok": False, "error": "juju not found"}
    )
    clouds_probe = (
        run([juju_path, "clouds", "--client", "--all", "--format=json"])
        if juju_path
        else {"ok": False}
    )
    clouds_data = parse_json_probe(clouds_probe)
    local_lxd_clouds = []
    local_lxd_cloud_credentials = {}
    if isinstance(clouds_data, dict):
        localhost = clouds_data.get("localhost")
        if (
            isinstance(localhost, dict)
            and localhost.get("type") == "lxd"
            and localhost.get("defined") == "built-in"
        ):
            local_lxd_clouds.append("localhost")
            local_lxd_cloud_credentials["localhost"] = localhost.get("credential-count")

    controllers_probe = (
        run([juju_path, "controllers", "--format=json"]) if juju_path else {"ok": False}
    )
    controllers_data = parse_json_probe(controllers_probe)
    controllers = []
    if isinstance(controllers_data, dict):
        raw_controllers = controllers_data.get("controllers")
        if isinstance(raw_controllers, dict):
            controllers = sorted(raw_controllers)

    if not juju_path:
        blockers.append("juju command is not installed")
    elif not juju_version.get("ok"):
        blockers.append(
            f"Juju CLI is not usable: {juju_version.get('error', 'unknown error')}"
        )
    elif not local_lxd_clouds:
        blockers.append("Juju does not expose a client-side local LXD cloud")

    if juju_path and not controllers:
        warnings.append(
            "no Juju controller is registered; a fresh local controller may be "
            "bootstrapped"
        )
    if controllers_probe and not controllers_probe.get("ok"):
        warnings.append("could not inspect registered Juju controllers")
    if local_lxd_clouds and not any(
        isinstance(count, int) and count > 0
        for count in local_lxd_cloud_credentials.values()
    ):
        warnings.append(
            "the local LXD cloud has no reported registered credential; verify or "
            "establish credential readiness before provisioning"
        )

    result = {
        "schema": "local-repro-preflight.v1",
        "feasible": not blockers,
        "checks": {
            "architecture": {
                "required": "amd64",
                "kernel": kernel_architecture,
                "package": package_architecture,
                "ok": architecture_ok,
            },
            "lxd": {
                "installed": bool(lxc_path),
                "responsive": bool(lxd_info.get("ok")),
                "version": lxd_version.get("stdout") if lxd_version.get("ok") else None,
                "storage_pools": storage_pools,
                "usable_storage_pools": [pool["name"] for pool in usable_storage_pools],
                "virtual_block_devices": (
                    "candidate-supported; verify by creating a disposable block volume "
                    "when the reproducer requires one"
                    if usable_storage_pools
                    else "unavailable"
                ),
            },
            "juju": {
                "installed": bool(juju_path),
                "version": juju_version.get("stdout")
                if juju_version.get("ok")
                else None,
                "local_lxd_clouds": sorted(local_lxd_clouds),
                "local_lxd_cloud_credentials": local_lxd_cloud_credentials,
                "registered_controllers_unverified": controllers,
                "controller_required_for_feasibility": False,
            },
        },
        "blockers": blockers,
        "warnings": warnings,
    }
    json.dump(result, sys.stdout, indent=2, sort_keys=True)
    sys.stdout.write("\n")
    return 0 if not blockers else 1


if __name__ == "__main__":
    raise SystemExit(main())
