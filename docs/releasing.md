# Releases

Images are published to the GitHub Container Registry for `linux/amd64` and `linux/arm64`, with signed SLSA provenance:

| Tag                                   | What it is                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| `ghcr.io/jtcorrin/tramline:latest`    | The latest release. `docker-compose.yml` and the agents on every node run `latest` |
| `ghcr.io/jtcorrin/tramline:<version>` | A release, e.g. `0.2.0` or `0.3.0-rc.1`                                            |
| `ghcr.io/jtcorrin/tramline:main`      | The latest commit on `main`, built on every push                                   |
| `ghcr.io/jtcorrin/tramline:<sha>`     | Any of those commits                                                               |

The node agent's image, `ghcr.io/jtcorrin/tramline-agent`, has the same tags.

**Cutting a release:** in the repository's **Actions** tab, open **Release**, click **Run workflow** on `main` and enter a version such as `0.2.0`. The workflow ([`.github/workflows/release.yml`](../.github/workflows/release.yml)):

1. checks the version is new, and that CI passed on `main`'s latest commit (if it didn't, fix or re-run it first);
2. builds both images from that commit, tagged with the version and, unless it's a pre-release (`0.3.0-rc.1`), `latest`;
3. tags the commit `v0.2.0` and publishes the GitHub Release, with notes listing the pull requests merged since the last one. Attached are `docker-compose.yml` and `tramline-release.json`, which pins both images by digest.

A pre-release moves nothing: `latest` stays where it was, and installs aren't offered it.
