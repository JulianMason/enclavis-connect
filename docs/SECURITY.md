# Security boundary

## Vulnerability reporting

Please report a suspected vulnerability privately through the repository's
[GitHub Security Advisories](https://github.com/JulianMason/enclavis-connect/security/advisories/new)
form. Include the affected release, macOS and arm64 version, reproduction
steps, impact, and any redacted logs needed to reproduce it. Do not include
upstream access tokens, OS credential-store material, Connect attachment
credentials, or private user data in a report. Reports are triaged privately;
public disclosure should wait until a fix or mitigation is available and a
coordinated disclosure date has been agreed.

The release process records the exact source commit, artifact hashes, bundled
licence inventory, SBOM and provenance document. Production packaging fails
closed when any of those publication inputs are missing or do not match the
published bytes. Telemetry is disabled by default; the release evidence for
that policy is [docs/release/telemetry-defaults.json](release/telemetry-defaults.json).

C0 exposes the daemon control contract only over a Unix-domain socket with owner-only permissions. The socket and database live below the per-user application-data directory. The CLI and Desktop receive redacted empty snapshots only.

No upstream credential, bearer token, private registry URL, Clavis import, or durable Connect token is accepted or persisted by C0. The credential adapter reports platform capability without reading or writing secret material.

The browser server binds only to `127.0.0.1`, requires the exact Host and same-origin Origin, applies bounded Node HTTP limits and a restrictive CSP, and serves product status/lifecycle only after a one-use short-lived capability issued over the owner-only Unix socket. Missing, wrong, expired and replayed capabilities are rejected; no permissive CORS or unauthenticated localhost admin route exists. A hostile same-user process could scrape and replay a capability; the product does not claim hostile same-user process isolation, and that limitation is outside the declared C0 threat model. A later milestone must implement the OS credential namespace, attachment grants and agent-facing authentication before real connections are enabled.

## What agent attachment does not claim

Attaching an agent edits a file that belongs to the owner and then runs the agent's own binary, so the following limits are stated rather than fixed.

Claude Code owns its tool server file and rewrites it whenever it runs. Connect never writes that file; it runs the official `claude mcp` commands and reads the result back. Those commands read the whole file and write it again, so an owner running Claude Code at the same moment as an attach can lose an unrelated edit to that file. Connect writes the settings file itself, and that file is compared before and after and given back byte for byte.

A canary proves that a process holding the pass reached this daemon on the address Connect wrote. It does not prove that the detected binary itself made the call. The owner's own hooks and their other tool servers run inside that process tree and inherit the environment, so any of them could carry the pass. This is a limit of running a real agent as the proof, and it is the same limit for every agent Connect certifies.

Connect reads and writes the settings file as JSON. Detach restores every value the owner had, but a file that used exotic spacing, or held an integer too large for a double, comes back with that detail changed. A file Connect cannot read whole is a file Connect will not write at all.

Each adapter names the versions it was proved against by running the real binary. Versions inside that range that were not run are accepted on the strength of the format staying the same. The binary is detected before the plan is shown and run again after the owner approves; a binary replaced in the moment between those two points is not detected.

The control socket and the browser session both prove that the caller is this user. Neither proves that a person read the plan. A program running as the owner can ask for a plan and answer it, and the daemon records that answer as the owner's, because on this machine it is. The confirmation digest binds an answer to the exact plan it names; it is not evidence that the plan was ever on a screen. The agents Connect attaches also run as the owner, so an attached agent could attach another one. Hostile same-user process isolation stays outside the C0 threat model, and closing this needs the operating system to say which window asked, not a stronger digest.

One agent command may hold a connection for three minutes while that agent's binary runs. Nothing bounds how many such commands may be started at once, and dropping the connection does not stop work already under way. Within the same-user boundary above, that is a program on this machine spending its owner's own resources.
