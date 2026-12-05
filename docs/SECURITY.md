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

## Team single sign on

The owner may let people join the team by signing in with the company's identity provider. Only the owner sets it, in the Connect window, or with `--confirm` on a headless Connect. The client secret is kept in the credential store; the database holds only where to find it, and no answer, log or event carries it.

Connect reads the provider's discovery document from the issuer's well known address over https, follows no redirect, and refuses a document that names another issuer (OpenID Connect Discovery 1.0, sections 4 and 4.3). Signing keys are kept and fetched again only when a token names a key not seen yet, at most once every ten seconds (OpenID Connect Core 1.0, section 10.1.1).

A device starts the sign in with PKCE and catches the browser's answer on its own loopback address (RFC 7636, RFC 8252). It sends the code to the team server over a sealed link that names the device's key. The nonce is a hash of that key and a secret salt, so a token made for one device does not work for another, and the state is used once (Core 1.0, sections 3.1.2.1 and 15.5.2). The ID token must be signed with RS256 or ES256; `none` and shared secret methods are refused. Issuer, audience, authorized party, expiry, not before and nonce are checked, with one minute of clock allowance (Core 1.0, section 3.1.3.7). The email counts only when the provider says it is verified, and an email from the account details address counts only when its subject matches the token (Core 1.0, sections 5.1 and 5.3.2). The email's domain must be on the owner's list.

One person is one member, named by the issuer and the subject, never by the email alone. A first sign in gets the owner's default role when open join is on, or needs an invitation for that email. A person who was removed needs a new invitation. Only the owner and admins change roles. When discovery or the keys fail, sign in is refused in plain words and invite codes keep working. Turning single sign on off ends nothing that invite codes made.

Not claimed: the proof runs against a stand in provider on this machine. Real providers such as Google Workspace, Microsoft Entra and Okta have not been run against this code.
