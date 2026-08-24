# Haven {“Heaven,” a discreet reference to JMComic} Node Updater

[中文](README.md)

This Node.js tool checks Haven's upstream hot-update version, downloads and decrypts the update package, extracts hard-coded environment configuration from the built JavaScript, and produces an `env.json` artifact for stable downstream consumption. Repository automation builds and publishes only when a new upstream version is found.

## How it works

A complete update has the following stages:

1. Query the upstream version endpoint and strictly validate the version.
2. Check the GitHub Release, tag, and `env.json` asset state for `upstream-v<version>`.
3. Only for a new version, download the hot-update package, obtain the remote AES key/IV, decrypt it, and extract it.
4. Scan JavaScript listed by the build manifest and select one unambiguous, trusted environment object.
5. Write `dist/env.json` deterministically.
6. Create a draft Release, upload and verify the asset, then publish the Release and mark it as latest.

## `env.json` schema

The published asset is always named `env.json` and has this shape:

```json
{
	"schemaVersion": 1,
	"version": "2.0.33",
	"env": {
		"NODE_ENV": "production",
		"REACT_APP_VERSION": "2.0.33"
	}
}
```

- `schemaVersion`: an integer, currently `1`; incremented for incompatible structural changes.
- `version`: a string containing the upstream hot-update version.
- `env`: the JSON object extracted from the upstream build.
- Object keys are sorted by name; the file uses two-space indentation and ends with a newline.
- Volatile fields such as build timestamps and workflow run numbers are excluded. Provenance and checksums belong in the Release notes.

## Downloading releases

Always download the latest complete release from:

```text
https://github.com/all-thoughts-are-broken/HavenNodeUpdater/releases/latest/download/env.json
```

Each upstream version also has an immutable Release tagged `upstream-v<version>`. For example:

```text
https://github.com/all-thoughts-are-broken/HavenNodeUpdater/releases/download/upstream-v2.0.33/env.json
```

Historical Releases are never overwritten, which supports version pinning and rollback. `latest` is GitHub's Release pointer, not a movable Git tag; it changes only after the new asset has been uploaded and verified.

## Running locally

Node.js 24 and npm are required.

```bash
npm ci
npm test
npm run build
```

`npm run build` performs one complete update and writes `dist/env.json`. To use another upstream API root, set:

```bash
HAVEN_API_URL="https://example.com" npm run build
```

In PowerShell:

```powershell
$env:HAVEN_API_URL = "https://example.com"
npm run build
```

Treat the scripts actually present in `package.json` as authoritative. Network, version, decryption, ZIP, required-build-file, or environment-selection failures should make the command exit nonzero without publishing a result.

## Automated updates

`.github/workflows/update.yml` supports manual runs and runs twice per day:

- 04:00 Beijing time, corresponding to UTC cron `0 20 * * *` on the preceding UTC date;
- 20:00 Beijing time, corresponding to UTC cron `0 12 * * *`.

The workflow uses the combined expression `0 20,12 * * *`. Beijing does not observe daylight saving time. Concurrent runs do not cancel a publication already in progress.

The workflow installs dependencies and runs tests, then queries only the version and checks Release/tag/asset consistency. An existing complete published Release is skipped; inconsistent state fails. Only a new version triggers the build. Publication creates a draft Release first, uploads and verifies `env.json`, and only then publishes it and explicitly marks it as latest.

## Security boundary

- This tool processes public upstream resources. It neither bypasses access controls nor supplies private upstream credentials.
- `HAVEN_API_URL` is a trust boundary and should point only to a trusted HTTPS service. Remote versions, key/IV material, archives, and JavaScript are untrusted inputs and must be validated.
- Decrypted files and build content may expose sensitive endpoints or tokens. Only the deterministic environment object may enter `env.json`; never commit `temp/`, `staging/`, `.env`, `.enc`, `.zip`, or other intermediate artifacts.
- Workflow permissions are read-only by default. Only the publication job receives `contents: write`; the program must not receive `GITHUB_TOKEN` or other secrets as upstream credentials.
- GitHub Actions dependencies are pinned to full commit SHAs. Review action changes before updating a SHA.
- Releases are convenience mirrors of extracted data, not upstream endorsements. Users are responsible for compliance with applicable law, upstream terms, and organizational policy.

## Troubleshooting

- **Version query fails:** check networking and `HAVEN_API_URL`, and confirm that the version endpoint returns a supported version string.
- **Release state is inconsistent:** inspect the `upstream-v<version>` tag, Release state, and its single `env.json` asset. Automation intentionally stops rather than overwriting or accepting partial state.
- **Decryption or ZIP validation fails:** the upstream key/IV or archive format may have changed. Do not publish stale local intermediates.
- **Extraction candidates conflict:** the upstream build structure may have changed. Update and test the extraction rules instead of choosing an arbitrary candidate.
- **Stable URL does not advance:** verify that the new draft was published, its asset is downloadable, and the Release was marked latest.

## License

This project is licensed under the [ISC License](LICENSE).
