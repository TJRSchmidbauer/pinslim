"""Guards against ports that reference a name nothing defines (a NameError only
shows up at runtime, e.g. 'custom_wifi_ssids is not defined' on an ESP32 build)."""
import subprocess
import sys
from pathlib import Path


def test_backend_has_no_undefined_names():
    app = Path(__file__).resolve().parents[1] / "app"
    out = subprocess.run(
        [sys.executable, "-m", "pyflakes", str(app)], capture_output=True, text=True
    )
    bad = [l for l in out.stdout.splitlines() if "undefined name" in l]
    assert not bad, "\n".join(bad)
