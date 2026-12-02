# Security policy

## Reporting a vulnerability

Please report security issues **privately** through GitHub:
[Report a vulnerability](https://github.com/harbor-panel/Harbor-Panel/security/advisories/new)
(repository **Security** tab, then **Report a vulnerability**).

Please do not open a public issue or discuss the problem publicly until it is fixed. Include what you found, how to reproduce it, the affected version
(git commit) and its impact. Remove real secrets and domains from your report.

You can expect an acknowledgement within a few days. This is a community project, so fixes are made on a best-effort basis, but security reports get priority.

## Supported versions

The project is in active development. Fixes land on `main` and ship with the next release (tag `v<version>`); only the
latest release is supported (panels update to it from Admin > Settings > Updates).

## Verifying releases

Releases are signed with cosign keyless signing by the release workflow on `main` (identity
`https://github.com/harbor-panel/Harbor-Panel/.github/workflows/release.yml@refs/heads/main`, issuer
`https://token.actions.githubusercontent.com`): the daemon binaries, `SHA256SUMS`, the list of image digests (`IMAGES`) and every
image in `ghcr.io/harbor-panel/harbor-panel-*`, with an SBOM per image as a signed attestation. `deploy/install.sh` verifies the signature
and the digests before it uses a prebuilt daemon or image (`PANEL_VERIFY`, default: stop for the daemon, build the images locally),
and the panel only offers an update when the release is signed. Every image is scanned with Trivy before a release; a fixable
CRITICAL vulnerability stops it. Older releases were made before the project moved to the `harbor-panel` organisation and
carry the identity of the repository they were built in; `install.sh` accepts each only for those releases:

| Releases | Identity (`.github/workflows/release.yml@refs/heads/main` of) | Images |
|---|---|---|
| from 0.9.2 | `https://github.com/harbor-panel/Harbor-Panel` | `ghcr.io/harbor-panel/harbor-panel-*` |
| 0.9.0 - 0.9.1 | `https://github.com/St3v3-B/Harbor-Panel` | `ghcr.io/st3v3-b/harbor-panel-*` |
| up to 0.8.x (BSSG Panel) | `https://github.com/St3v3-B/BSSG-Panel` | `ghcr.io/st3v3-b/bssg-panel-*` |

Check a release yourself:

```bash
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity https://github.com/harbor-panel/Harbor-Panel/.github/workflows/release.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com SHA256SUMS
sha256sum -c SHA256SUMS
cosign verify --certificate-identity https://github.com/harbor-panel/Harbor-Panel/.github/workflows/release.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com ghcr.io/harbor-panel/harbor-panel-web:<version>
```

The full procedure (images against `IMAGES`, SBOM attestations, PHP images) is in
[docs/development.md](docs/development.md#verifying-a-release). A signature that does not verify is a security issue: please
report it as below.

## Known dependency alerts

The daemon still uses the Go package `github.com/docker/docker`, which no longer gets fixes. Four advisories are reported for
it: GHSA-x86f-5xw2-fm2r, GHSA-rg2x-37c3-w2rh, GHSA-vp62-88p7-qqf5 and GHSA-pxq6-2prw-chj9. They are bugs in the Docker Engine.
Harbor Panel only uses the package as a client, and does not use the affected functions (uploading archives to a container,
`docker cp`, installing plugins).

- **Planned:** move to the successor, `moby`. Until then the alerts are closed on GitHub as "not used".
- **What you should do:** keep Docker itself up to date on every server; use version 29.5.1 or newer. Check it with
  `docker version -f '{{.Server.Version}}'`.

## Design notes

A summary of the security model is in the [README](README.md#security-model), and an internal review of the panel, daemon, Caddy and deploy setup is in
[docs/security-review.md](docs/security-review.md).
