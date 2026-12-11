"""Build only the explicitly public documentation into an isolated MkDocs input tree."""

import argparse
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
MIRROR = "https://github.com/BelphegorPrime/forgeHands"
PAGES = {
    "index.md": "knowledge/index.md",
    "labels.md": "knowledge/labels.md",
    "ci.md": "knowledge/ci.md",
    "releases.md": "knowledge/releases.md",
    "getting-started.md": "docs/GETTING_STARTED.md",
    "upgrading.md": "docs/UPGRADING.md",
    "troubleshooting.md": "docs/TROUBLESHOOTING.md",
}
# Markdown preserves these repository links, but the site does not copy their targets.
REPO_LINKS = {
    "../compose.yaml": "compose.yaml",
    "../README.md": "README.md",
    "README.md": "README.md",
    "../CHANGELOG.md": "CHANGELOG.md",
    "e2e.md": "docs/e2e.md",
}


def public_file(name):
    src = ROOT / name
    if src.resolve() != src or not src.is_file():
        raise ValueError(f"Expected ordinary repository file: {name}")
    return src


def build(output, site_url):
    with tempfile.TemporaryDirectory() as work:
        staging = Path(work)
        source = staging / "input"
        source.mkdir()
        config = public_file("docs-site/mkdocs.yml").read_text(encoding="utf-8")
        config = config.replace(
            "site_url: https://belphegorprime.github.io/forgeHands/",
            f"site_url: {site_url}",
        )
        config_path = staging / "mkdocs.yml"
        config_path.write_text(config, encoding="utf-8")

        for output_name, repo_name in PAGES.items():
            body = public_file(repo_name).read_text(encoding="utf-8")
            for local, public in REPO_LINKS.items():
                body = body.replace(f"]({local}", f"]({MIRROR}/blob/master/{public}")
            body = body.replace("](TROUBLESHOOTING.md", "](troubleshooting.md")
            if output_name == "index.md":
                body += "\n## Project documentation\n\n- [Getting started](getting-started.md)\n- [Troubleshooting](troubleshooting.md)\n- [Upgrading](upgrading.md)\n- [API reference](api.md)\n"
            body += f"\n[View source on GitHub]({MIRROR}/blob/master/{repo_name})\n"
            (source / output_name).write_text(body, encoding="utf-8")

        shutil.copyfile(public_file("openapi.yaml"), source / "openapi.yaml")
        (source / "api.md").write_text(
            "# API reference\n\n[Download the OpenAPI definition](openapi.yaml)\n\n"
            f"[View source on GitHub]({MIRROR}/blob/master/openapi.yaml)\n",
            encoding="utf-8",
        )
        subprocess.run(
            [sys.executable, "-m", "mkdocs", "build", "--strict", "-f", str(config_path),
             "-d", str(output)],
            check=True,
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--local", action="store_true", help="Build for local HTTP at /.")
    args = parser.parse_args()
    output = args.output.resolve()
    if output.exists():
        parser.error("--output must not already exist")
    build(
        output,
        "http://localhost:8000/" if args.local else "https://belphegorprime.github.io/forgeHands/",
    )
