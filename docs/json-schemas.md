# JSON schemas

Contextory bundles two JSON Schema Draft 2020-12 files:

- [Configuration](../schemas/contextory.config.schema.json): `contextory.config.json`, schema version 2.
- [Downloaded ticket](../schemas/contextory.download.schema.json): each `<identity-hash>.json` in `downloadDirectory`, schema version 2.

The [configuration example](../schemas/examples/contextory.config.json) uses placeholder
Jira settings. The [download example](../schemas/examples/downloaded-ticket.json)
contains synthetic, sanitized data with a comment and a relationship. Neither
contains credentials. Keep Jira credentials in environment variables as described
in the [README](../README.md).

## Validation

`contextory validate-config` checks the configuration schema, then the existing
configuration and local-path rules. `start` and `resume` perform the same validation.
These checks do not verify credentials, Jira permissions or whether the scope exists.

Every new or updated downloaded envelope is schema-checked before its write journal
or JSON file is saved. Invalid data leaves the ticket pending and preserves an
existing download. Reads also check the schema. Hashes, identity consistency,
checkpoints and filesystem safety have additional runtime checks.

Validation uses the bundled files offline. Their `$id` URLs identify the schemas;
the CLI does not fetch those URLs. For other validators, select Draft 2020-12 and
enable `date-time` format validation. A schema pass alone does not prove source
authenticity, hash correctness, safe paths, valid Jira access or absence of secrets.

Associate the schema externally in your editor. Do not add `$schema` to the config
or downloaded JSON: those documents reject unknown top-level properties. For example,
in VS Code workspace settings, with a source checkout beside the project:

```json
{
  "json.schemas": [
    {
      "fileMatch": ["/contextory.config.json"],
      "url": "../contextory/schemas/contextory.config.schema.json"
    },
    {
      "fileMatch": ["/downloads/jira/*.json"],
      "url": "../contextory/schemas/contextory.download.schema.json"
    }
  ]
}
```

Adjust the schema paths and download pattern for your project. Installed packages
also include `schemas/` beside their `package.json`.

## Contract

Downloaded data uses a provider-neutral `ticket` model, including identity, fields,
comments, relationships, attachment links and provenance. Fields distinguish
available, partial and unavailable data; collections distinguish known-empty results
from incomplete retrieval. Read each `state` before using `value` or `items`.

The envelope also records `downloadedAt`, a content `revision`, and conversion status
and reason. The [`/contextory` skill](conversion-skill.md) changes only
`conversion.status` to `converted` in its private retained copy after validating
durable OKF output, then safely removes that exact queue JSON. The downloader honors
the retained converted status and requeues updated source revisions. Conversion and
download writes are locked against overlap. Do not edit statuses by hand. Sanitized
fields can be marked partial; this format is not a raw Jira backup.

The configuration currently supports Jira Cloud and the synthetic
`storyboard-fixture` provider only. A generic downloaded identity does not imply
support for another live provider. Nested normalized data allows some extension
properties, but sanitization removes unapproved metadata before saving.

The schemas describe the current version 2 contract. Runtime checks remain
authoritative for constraints JSON Schema cannot express, including equal identities
across nested records, unique comment/attachment IDs, computed hashes, parsed URL
semantics, UTF-16 string limits and local file safety. Tests check both schemas,
examples and runtime validation together.
