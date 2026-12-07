# Agent Client Protocol v1 schema (vendored)

The stable ACP v1 schema the ACP adapters are written against. The files are
unmodified copies from the upstream repository and are covered by its
Apache License 2.0 (`LICENSE` here).

- Upstream: https://github.com/agentclientprotocol/agent-client-protocol
- Tag: `schema-v1.34.1`
- Commit: `17747b91cd79442e796204b85cad7112bcc876b0`
- Source paths: `schema/v1/schema.json`, `schema/v1/meta.json`, `LICENSE`

| File | SHA-256 |
| --- | --- |
| `schema.json` | `79fbeccc5cb5668259ee35ff7440ffd79eaf813742366ac06f707b98bbf789db` |
| `meta.json` | `061edb6efa8fb2aa2792459a86ec7268de5fe665bba48b2ffe7939df01481f88` |
| `LICENSE` | `f250d08cee4549b22b3b4aaaf3a743473336fd280316df5d0340717e5127a221` |

The unstable schema (`schema.unstable.json`) is deliberately not vendored.

## Bumping the pin

1. Pick a `schema-v1.*` release tag that is at least two weeks old:
   `git ls-remote --tags https://github.com/agentclientprotocol/agent-client-protocol 'schema-v1.*'`.
2. Download the three files into a new `acp-schema/<tag>/` directory:
   `curl -fsSL https://raw.githubusercontent.com/agentclientprotocol/agent-client-protocol/<tag>/schema/v1/schema.json -o schema.json`
   (likewise `schema/v1/meta.json` and the repository `LICENSE`), copy this README,
   and update the tag, commit and `shasum -a 256` values.
3. Set `ACP_SCHEMA_TAG` in `../../acp.ts`, remove the old directory, and update the
   path in the repository README's license section.
4. Run `bun test apps/bosund/src/adapters/acp apps/bosund/src/adapters/dsh`. Every method, `sessionUpdate`
   kind, content type, stop reason, option kind, status or error code the new
   schema adds or removes fails `acp.test.ts` until it is placed in a tier in
   `acp.ts`, and a new `sessionUpdate` kind or content type fails
   `adapters/dsh/adapter.test.ts` until it has a sample there.
