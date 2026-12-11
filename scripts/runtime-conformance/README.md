# Antigravity question conformance

From the Bosun checkout on macOS, with repository dependencies available and the installed Antigravity CLI already signed in:

```sh
bun scripts/runtime-conformance/agy.ts --output ./agy-conformance-live
```

Use `--agy /absolute/path/to/agy` to choose an installed binary. Use a fresh output directory for each run. The live run includes a 15-minute form hold. The runner creates the original `/tmp/agy-conf/project` and `/tmp/agy-conf/outside` fixtures and refuses to take over an existing `/tmp/agy-conf`. It recreates the three launch profiles with macOS write confinement, the relative app-data argument on the retry profiles, and terminal device access on the follow-up profile. The profile policy is reconstructed from the probe report.

Run the same harness on the in-repository fake CLI, without Antigravity sign-in:

```sh
bun scripts/runtime-conformance/agy.ts --dry --output ./agy-conformance-dry
bun test scripts/runtime-conformance
```

Add `--case conf-06` or another case ID to investigate one case. Each case writes a JSON result. `result.json` contains the release record and `release-note.txt` contains the short summary. Dry and single-case runs are ineligible for version admission. The mismatch case always uses a hermetic executable. The kit changes the admitted version only on its local copy of the dialect. It performs no version-list update.

The writer accepts signed test-device commands through a loopback relay. Each permission case attempts the original one-time decisions, matching command lines and edit inputs for grants. Unexpected cards receive a signed decline and are recorded. Each profile initially runs three times. A disagreement adds three runs per profile, for up to three rounds total. The JSON reports each run and the difference between the sets of distinct signatures in both directions.

Question records include whether terminal updates carried a `content` field, both reported versions, form and permission shape violations, cancellation and restart evidence, and the order of shutdown messages. The live probes require the runtime to produce the relevant events naturally. If an installed version does not produce a mode drift, repeated form, runtime cancellation, or an open form at turn end, the corresponding probe reports missing evidence. The fixture scripts force these situations to verify adapter behavior. The run records counts and shape codes without retaining raw ACP transcripts or reading sign-in files.
