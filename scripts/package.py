"""Build a deterministic, allowlisted Chrome Web Store / unpacked-install ZIP."""
import hashlib
import json
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parent.parent
FILES = [
    "manifest.json", "background.js", "popup.html", "popup.css", "popup.js",
    "history-platforms.mjs", "history-list.mjs", "history-retry.mjs",
    "markdown-renderer.mjs", "dom-markdown.mjs", "doubao-completion.mjs",
    "kimi-response.mjs", "qianwen-response.mjs", "yuanbao-content.mjs",
    "yuanbao-interaction.mjs", "submission-policy.mjs", "query-diagnostics.mjs",
    "wenxin-stream.mjs", "workspace-ui.mjs", "icon-16.png", "icon-32.png", "icon-48.png", "icon-128.png",
    "vendor/xlsx.full.min.js", "vendor/SHEETJS-LICENSE.txt", "LICENSE",
]


def build():
    version = json.loads((ROOT / "manifest.json").read_text())["version"]
    output = ROOT / "dist" / f"kuyu-collector-{version}.zip"
    output.parent.mkdir(exist_ok=True)
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name in sorted(FILES):
            entry = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, (ROOT / name).read_bytes())
    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    (output.parent / "SHA256SUMS.txt").write_text(f"{digest}  {output.name}\n")
    print(f"{output}\nSHA256: {digest}")


if __name__ == "__main__":
    build()
