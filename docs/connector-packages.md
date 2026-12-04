# Install or upgrade Contextory packages

Start with the [Contextory quickstart](../README.md#quickstart). The core uses
Node.js 24 or newer and is available on npm:

```sh
npm install --save-exact contextory@beta
```

## Compatibility and upgrades

Install exactly one compatible connector per workspace. Follow the connector's
own instructions and check its declared Contextory peer dependency before
upgrading. If it requires a specific core version, install that exact version
instead of relying on the moving `beta` tag. Use separate workspace folders
for different sources. A connector runs inside Contextory's local process;
only install connectors you trust.

## Upgrade an existing workspace

Stop downloads and conversion. Back up the configuration, download folder,
and private `.contextory/` state together. Keep the same source, instance, and
download path when resuming. Install a compatible core and connector pair,
then run `validate-config`. Use `resume` for interrupted work or `start` for
a fresh scan. Existing files are not automatically redacted again; see
[redaction and retained copies](download-reference.md#what-gets-redacted).

## Build a pair of tarballs

This is a maintainer workflow, not required to install the core from npm.
Check out the reviewed core and connector commits into sibling directories.
From the core checkout:

```sh
npm run bundle:connector -- ../connector-checkout
```

Replace `../connector-checkout` with the actual path. The bundler accepts
supported connector checkouts, builds and packs the core, then tests and packs
the connector against that core. It prints the local install command and does
not publish anything.
