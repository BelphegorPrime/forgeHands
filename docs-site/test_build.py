import http.server
from functools import partial
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from urllib.request import urlopen


HERE = Path(__file__).resolve().parent


class QuietServer(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


class DocumentationBuild(unittest.TestCase):
    def test_root_and_project_subpath(self):
        for mount in ("", "forgeHands"):
            with self.subTest(mount=mount), tempfile.TemporaryDirectory() as work:
                web = Path(work)
                output = web / (mount or "local")
                extra = [] if mount else ["--local"]
                subprocess.run(
                    [sys.executable, str(HERE / "build.py"), "--output", str(output), *extra],
                    check=True,
                )
                document_root = web if mount else output
                with http.server.ThreadingHTTPServer(
                    ("127.0.0.1", 0), partial(QuietServer, directory=document_root)
                ) as server:
                    thread = threading.Thread(target=server.serve_forever)
                    thread.start()
                    try:
                        base = f"http://127.0.0.1:{server.server_port}/{mount + '/' if mount else ''}"
                        for path, content in (
                            ("", b"ForgeHands knowledge"),
                            ("getting-started/", b"Getting Started"),
                            ("troubleshooting/", b"No worker starts"),
                            ("labels/", b"LABEL_ROUTES"),
                            ("openapi.yaml", b"openapi:"),
                            ("css/base.css", b"body"),
                        ):
                            with urlopen(base + path, timeout=5) as response:
                                self.assertIn(content, response.read())
                    finally:
                        server.shutdown()
                        thread.join()
                self.assertFalse((output / "inventory.json").exists())
                self.assertFalse((output / "compose.yaml").exists())

    def test_broken_link_fails_strict_build(self):
        with tempfile.TemporaryDirectory() as work:
            checkout = Path(work)
            archive = subprocess.check_output(
                ["git", "archive", "HEAD", "docs", "knowledge", "openapi.yaml"], cwd=HERE.parent
            )
            subprocess.run(["tar", "-xf", "-"], cwd=checkout, input=archive, check=True)
            test_dir = checkout / "docs-site"
            test_dir.mkdir()
            for name in ("build.py", "mkdocs.yml"):
                (test_dir / name).write_bytes((HERE / name).read_bytes())
            with (checkout / "docs" / "GETTING_STARTED.md").open("a") as doc:
                doc.write("\n[Broken](no-such-page.md)\n")
            result = subprocess.run(
                [sys.executable, str(test_dir / "build.py"), "--output", str(checkout / "site")],
                capture_output=True, text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("no-such-page.md", result.stderr)


if __name__ == "__main__":
    unittest.main()
