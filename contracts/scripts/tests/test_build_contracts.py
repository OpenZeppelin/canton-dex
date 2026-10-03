#!/usr/bin/env python3
"""Exercise cache/publication behavior with a fake DPM, never a Daml compiler."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest


CONTRACTS = Path(__file__).resolve().parents[2]
DEX_DAR = "canton-dex-ri-0.1.0.dar"
FAUCET_DAR = "canton-dex-test-faucet-0.1.0.dar"

FAKE_DPM = r'''
import json
import os
from pathlib import Path
import sys
import time
import zipfile

package = os.environ.get("DAML_PACKAGE")
if sys.argv[1:] != ["build"] or package not in (".", "faucet"):
    raise SystemExit("Unexpected DPM invocation")
with open(os.environ["DEX_TEST_DPM_LOG"], "a") as log:
    log.write(json.dumps({
        "package": package, "args": sys.argv[1:],
        "configs": {path: Path(path).read_text() for path in (
            "daml.yaml", "api/daml.yaml", "faucet/daml.yaml", "multi-package.yaml"
        )},
    }) + "\n")
time.sleep(float(os.environ.get("DEX_TEST_DPM_DELAY", "0")))
if os.environ.get("DEX_TEST_DPM_FAIL_PACKAGE") == package:
    raise SystemExit(17)

def dar(path, name, main_id, package_ids):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    main = f"{name}/{name}-{main_id}.dalf"
    line = f"Main-Dalf: {main}"
    manifest = "Manifest-Version: 1.0\r\n" + "\r\n ".join(
        line[index:index + 60] for index in range(0, len(line), 60)
    ) + "\r\n"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("META-INF/MANIFEST.MF", manifest)
        for package_id in package_ids:
            entry = main if package_id == main_id else f"{name}/dependency-{package_id}.dalf"
            archive.writestr(entry, b"fixture DALF")

if package == ".":
    dar("api/.daml/dist/canton-dex-api-0.1.0.dar", "api", "a" * 64, ["a" * 64])
    dar(".daml/dist/canton-dex-ri-0.1.0.dar", "dex", "b" * 64, ["b" * 64, "a" * 64])
else:
    dar("faucet/.daml/dist/canton-dex-test-faucet-0.1.0.dar", "faucet", "c" * 64, ["c" * 64])
'''


class RuntimeBuildTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="dex-contract-cache-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "contracts"
        shutil.copytree(CONTRACTS, self.source, ignore=shutil.ignore_patterns(".daml", "__pycache__"))
        self.output = self.root / "dars"
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "dpm.jsonl"
        self.executable("dpm-fixture", FAKE_DPM)
        # Linux exercises the real GNU mv/flock. macOS uses equivalents only for
        # these Linux-only command interfaces; flock uses the inherited open FD.
        if not shutil.which("flock"):
            self.executable("flock", "import fcntl, sys\nfcntl.flock(int(sys.argv[-1]), fcntl.LOCK_EX)\n")
        mv_version = subprocess.run(["mv", "--version"], capture_output=True)
        if mv_version.returncode != 0:
            self.executable("mv", "import os, sys\nos.replace(sys.argv[-2], sys.argv[-1])\n")
        self.env = {
            **os.environ,
            "PATH": str(self.bin) + os.pathsep + os.environ["PATH"],
            "DEX_CONTRACT_SOURCE_DIRECTORY": str(self.source),
            "DEX_CONTRACT_DAR_DIRECTORY": str(self.output),
            "DEX_DAML_TOOLCHAIN_VERSION": "fixture-sdk",
            "DEX_DAML_SDK_VERSION": "3.5.7",
            "DEX_TEST_DPM_LOG": str(self.log),
            "DPM_BIN": str(self.bin / "dpm-fixture"),
        }
        self.env.pop("DPM_SDK_VERSION", None)
        self.env.pop("DEX_DAML_COMPILER_VERSION", None)
        self.command = ["bash", str(self.source / "scripts/build-contracts.sh")]

    def executable(self, name, source):
        path = self.bin / name
        path.write_text(f"#!{sys.executable}\n" + source)
        path.chmod(0o755)

    def run_builder(self, **environment):
        return subprocess.run(
            self.command, env={**self.env, **environment}, capture_output=True, text=True, timeout=30
        )

    def successful_build(self, **environment):
        result = self.run_builder(**environment)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def current(self):
        return (self.output / "current").resolve(strict=True)

    def change_runtime(self):
        path = self.source / "daml/Errors.daml"
        path.write_text(path.read_text() + "\n-- Cache fixture change\n")

    def assert_valid_generation(self):
        directory = self.current()
        self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o755)
        self.assertEqual(stat.S_IMODE((directory / "manifest.json").stat().st_mode), 0o644)
        manifest = json.loads((directory / "manifest.json").read_text())
        self.assertEqual(manifest["schemaVersion"], 1)
        self.assertRegex(manifest["fingerprint"], r"^[0-9a-f]{64}$")
        self.assertEqual([dar["file"] for dar in manifest["dars"]], [DEX_DAR, FAUCET_DAR])
        for descriptor in manifest["dars"]:
            self.assertEqual(stat.S_IMODE((directory / descriptor["file"]).stat().st_mode), 0o644)
            checksum = hashlib.sha256((directory / descriptor["file"]).read_bytes()).hexdigest()
            self.assertEqual(descriptor["sha256"], checksum)
            self.assertIn(descriptor["mainPackageId"], descriptor["packageIds"])
        self.assertIn("a" * 64, manifest["dars"][0]["packageIds"])

    def test_unchanged_inputs_reuse_complete_generation(self):
        before = {path.relative_to(self.source): path.read_bytes() for path in self.source.rglob("*") if path.is_file()}
        self.successful_build()
        first = self.current()
        result = self.successful_build()
        self.assertIn("cache hit", result.stdout)
        self.assertEqual(self.current(), first)
        self.assertEqual([call["package"] for call in self.calls()], [".", "faucet"])
        self.assert_valid_generation()
        after = {path.relative_to(self.source): path.read_bytes() for path in self.source.rglob("*") if path.is_file()}
        self.assertEqual(before, after)

    def test_runtime_change_and_deletion_invalidate_cache(self):
        self.successful_build()
        first = self.current()
        self.change_runtime()
        self.successful_build()
        second = self.current()
        self.assertNotEqual(first, second)
        (self.source / "daml/Errors.daml").unlink()
        self.successful_build()
        self.assertNotEqual(self.current(), second)
        self.assertEqual(len(self.calls()), 6)
        self.assert_valid_generation()

    def test_test_source_changes_do_not_recompile_runtime(self):
        self.successful_build()
        first = self.current()
        test = self.source / "tests/daml/MathTests.daml"
        test.write_text(test.read_text() + "\n-- Test-only cache fixture change\n")
        (self.source / "faucet/tests/daml/TestTokenFaucetTests.daml").unlink()
        self.successful_build()
        self.assertEqual(self.current(), first)
        self.assertEqual(len(self.calls()), 2)

    def test_minimal_image_uses_components_in_copy_only(self):
        original = {path: (self.source / path).read_text() for path in (
            "daml.yaml", "api/daml.yaml", "faucet/daml.yaml", "multi-package.yaml"
        )}
        self.successful_build(DEX_DAML_COMPILER_VERSION="3.5.2")
        for call in self.calls():
            for path in ("daml.yaml", "api/daml.yaml", "faucet/daml.yaml"):
                expected = "".join(line for line in original[path].splitlines(keepends=True)
                                   if not line.startswith("sdk-version:"))
                self.assertEqual(call["configs"][path], expected)
            self.assertEqual(call["configs"]["multi-package.yaml"],
                             "packages:\n  - api\n  - .\n  - faucet\ncomponents:\n  - damlc:3.5.2\n")
        for path, text in original.items():
            self.assertEqual((self.source / path).read_text(), text)
        self.assert_valid_generation()

    def test_invalid_compiler_component_fails_before_build(self):
        result = self.run_builder(DEX_DAML_COMPILER_VERSION="3.5.2\ncomponents: []")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.calls(), [])
        self.assertFalse((self.output / "current").exists())

    def test_compiler_component_identity_invalidates_cache(self):
        self.successful_build(DEX_DAML_COMPILER_VERSION="3.5.2")
        first = self.current()
        self.successful_build(DEX_DAML_COMPILER_VERSION="3.5.3")
        self.assertNotEqual(self.current(), first)
        self.assertEqual(len(self.calls()), 4)

    def test_minimal_image_rejects_sdk_override(self):
        result = self.run_builder(DEX_DAML_COMPILER_VERSION="3.5.2", DPM_SDK_VERSION="3.5.7")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cannot override", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_minimal_image_rejects_uncoordinated_sdk_bump(self):
        path = self.source / "api/daml.yaml"
        path.write_text(path.read_text().replace("sdk-version: 3.5.7", "sdk-version: 3.5.8"))
        result = self.run_builder(DEX_DAML_COMPILER_VERSION="3.5.2")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("must use SDK", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_corrupt_artifact_rebuilds_without_mutating_prior_generation(self):
        self.successful_build()
        old = self.current()
        corrupted = old / DEX_DAR
        corrupted.write_bytes(b"not a DAR")
        self.successful_build()
        self.assertNotEqual(self.current(), old)
        self.assertEqual(corrupted.read_bytes(), b"not a DAR")
        self.assertEqual(len(self.calls()), 4)
        self.assert_valid_generation()

    def test_invalid_manifest_rebuilds(self):
        self.successful_build()
        old = self.current()
        (old / "manifest.json").write_text('{"schemaVersion":2}\n')
        self.successful_build()
        self.assertNotEqual(self.current(), old)
        self.assertEqual(len(self.calls()), 4)
        self.assert_valid_generation()

    def test_failed_build_preserves_current_and_has_no_cache_stamp(self):
        self.successful_build()
        old = self.current()
        old_manifest = (old / "manifest.json").read_bytes()
        before_cache = set((self.output / "cache").iterdir())
        self.change_runtime()
        failure = self.run_builder(DEX_TEST_DPM_FAIL_PACKAGE="faucet")
        self.assertNotEqual(failure.returncode, 0)
        self.assertEqual(self.current(), old)
        self.assertEqual((old / "manifest.json").read_bytes(), old_manifest)
        self.assertEqual(set((self.output / "cache").iterdir()), before_cache)
        self.assertEqual(len(list((self.output / "generations").iterdir())), 1)
        self.successful_build()
        self.assertNotEqual(self.current(), old)
        self.assertEqual(len(self.calls()), 6)
        self.assert_valid_generation()

    def test_concurrent_builders_compile_once(self):
        environment = {**self.env, "DEX_TEST_DPM_DELAY": "0.2"}
        processes = [subprocess.Popen(self.command, env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for _ in range(2)]
        for process in processes:
            self.addCleanup(lambda process=process: process.kill() if process.poll() is None else None)
        outputs = []
        for process in processes:
            stdout, stderr = process.communicate(timeout=30)
            self.assertEqual(process.returncode, 0, stdout + stderr)
            outputs.append(stdout)
        self.assertEqual(len(self.calls()), 2)
        self.assertEqual(sum("cache hit" in output for output in outputs), 1)
        self.assertEqual(len(list((self.output / "generations").iterdir())), 1)
        self.assert_valid_generation()


if __name__ == "__main__":
    unittest.main()
