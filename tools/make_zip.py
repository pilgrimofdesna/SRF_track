"""Build the install zip for the laptop from extension/.

Run: uv run tools/make_zip.py   (or: python tools/make_zip.py). Standard library only.
Writes dist/srf-recorder-sr<major>.zip. Everything inside sits under srf-recorder/, the folder
name the install guide uses. Non-ASCII names (the Korean guide) get the UTF-8 flag, so Windows
Explorer shows them correctly.
"""
import json
import pathlib
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
SKIP = {"Thumbs.db", "desktop.ini"}


def main() -> None:
    version = json.loads((EXT / "manifest.json").read_text(encoding="utf-8"))["version"]
    out = ROOT / "dist" / f"srf-recorder-sr{version.split('.')[0]}.zip"
    out.parent.mkdir(exist_ok=True)
    files = sorted(p for p in EXT.rglob("*") if p.is_file() and not p.name.startswith(".") and p.name not in SKIP)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for p in files:
            z.write(p, "srf-recorder/" + p.relative_to(EXT).as_posix())
    print(f"{out} ({len(files)} files, version {version})")


if __name__ == "__main__":
    main()
