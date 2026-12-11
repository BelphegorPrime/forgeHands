# ForgeHands documentation preview

Install the dedicated build dependency with
`python3 -m pip install -r docs-site/requirements.txt`.
Run `python3 docs-site/test_build.py` for the preview smoke tests.

For a local preview:

```sh
python3 docs-site/build.py --local --output /tmp/forgehands-docs
python3 -m http.server 8000 --directory /tmp/forgehands-docs
```

Open <http://localhost:8000/>. Choose a new output directory for each build.
The GitHub workflow uploads a `docs-preview` artifact for review; it does not deploy.

For a later, deliberate deployment, configure **Settings → Pages → Source →
GitHub Actions** on the public mirror. Use a separate deployment workflow
restricted to the default branch and the `github-pages` environment, with
`pages: write` and `id-token: write` scoped to its deploy job only. It must
rebuild and validate the approved revision before uploading a Pages artifact
and deploying it. See the [GitHub Pages guide](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site).
