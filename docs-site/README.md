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

## Public deployment

In the public mirror, select **Settings → Pages → Source → GitHub Actions**.
The dedicated **Deploy ForgeHands documentation** workflow builds and validates
the site from `master` and deploys the resulting Pages artifact. It runs on
documentation changes on `master`; you can also run it manually from that
branch. Pull requests and tags do not deploy.

The deployment is separate from preview and GHCR. Only the deploy job has
`pages: write` and `id-token: write`. Restrict the `github-pages` environment
to `master` if configuring deployment branch rules. Use the site URL reported
by the workflow's deployment job to verify the first publication.
