"""Fixed iOS staging entry and native network capabilities."""

from contextlib import contextmanager
import json
from pathlib import Path
import tempfile

HOST = "relay-staging-preview.6ah33l.apps.douni.one"


@contextmanager
def client_entry(client, staging):
    if not staging:
        yield client
        return
    account = json.dumps(f"wss://{HOST}/ws")
    with tempfile.NamedTemporaryFile(mode="w", prefix=".BosunIOSStaging-", suffix=".tsx", dir=client) as entry:
        entry.write(f'import {{ mountClient }} from "./ClientApp";\nmountClient({account}, undefined, true);\n')
        entry.flush()
        yield Path(entry.name)


def restrict_staging_capabilities(app, bundle_id):
    resources = app / "nsh"
    scope = {"network": {"hosts": [HOST]}, "process": {"env": []}}
    runtime = resources / "capabilities.json"
    manifest = resources / "app.json"
    runtime.write_text(json.dumps(json.loads(runtime.read_text()) | scope))
    app_metadata = json.loads(manifest.read_text())
    if app_metadata["id"] != bundle_id:
        raise ValueError("Unexpected NSH app identity")
    app_metadata["capabilities"] = app_metadata.get("capabilities", {}) | scope
    manifest.write_text(json.dumps(app_metadata))
