# Contributing to Bosun

Open a GitHub issue for a bug or feature proposal. Include the affected platform, Bosun version, and steps to reproduce. Use synthetic conversations and redact credentials, pairing codes, account identifiers, and private paths from logs and screenshots. For a vulnerability, use GitHub's private reporting option when available and keep exploit details out of public issues.

Run `bun install --frozen-lockfile`, `bun test`, and `bun run typecheck` before submitting a pull request. Use the [client guide](apps/client/README.md) for native tests and the [design system](skills/design-system/SKILL.md) for UI changes. Keep generated screenshots out of the repository.

The account service and relay must keep conversation content opaque. Users approve actions with client-device signatures, and delegation can only narrow permissions. Preserve these invariants and keep product telemetry disabled. Discuss wire-format and authorization changes in an issue with the `contract` label before updating the [protocol reference](docs/protocol.md).
