# Upgrade notes: the security batch

Read this before you upgrade Connect. Some things you did before now take one more step.

## Changes that give power take the window

Connect now asks for the Connect window before a change that gives more power. Examples: a wider tool scope, a new Always allow, a plan that adds a connection, harness, Toolkit, Package or channel, a higher room wake level, a proxy, a port or a telemetry address. Changes that remove, narrow or clear power stay open to every owner caller.

On a headless Connect, set `ENCLAVIS_CONNECT_HEADLESS=on` and add `--confirm` to the command, for example `enclavis-connect control <action> <operation> [input] --confirm`. The Linux and Windows service commands set the variable for you. The confirm counts only on the owner's own socket. It never counts on the API port, and it never counts while Touch ID is on.

## The connect command takes no token on its command line

The `--token` flag is gone, because other programs on the computer can read a command line. Put the harness token in `ENCLAVIS_CONNECT_TOKEN`, or pass `--token-stdin` and send the token as the first line of standard input. A command that still uses `--token` is refused with a message that names both ways.

## Choose the Codex level for teammates again

Codex reads the whole disk even in its read only sandbox. So teammates get nothing from Codex until you choose a teammates level for it again. Until then, a teammate's request to Codex is refused. A rule for a named teammate counts as a choice for that teammate. If you turned on proposals for Codex before levels existed, that choice still counts. Claude Code keeps its levels.

## The browser page cannot add power

The Connect page in your browser can still look, answer approvals that give no new power, and take power away. It cannot approve a plan or a change that gives more power. Open the Connect window for those, or use `--confirm` on a headless Connect.

## Sign in sources register again

Connect now keeps each OAuth dynamic client registration for one sign in server and one tool source address together. A registration saved before this release is not used again. Connections you already signed in keep working. The next time you sign in to such a source, Connect registers a new client with the server first. An app you registered yourself is kept and still used.

## Always allow ends when a tool changes

When a tool source refreshes and a tool changes its input, its description or whether it reads or writes, Connect ends the Always allow for that tool. A tool that is gone loses its Always allow too. The next call asks you again, and the approval says the tool changed. That note now stays after a restart. Choose Always allow again if you still trust the tool.

## Code mode programs run in their own process

Each code mode program now runs in its own child process. That process starts with Node's permission model, no environment and no secret. Node's model refuses reads and writes through the file system module, new processes and workers. On a Mac the system sandbox also keeps the process off the network and the disk, out of your home folder, and away from other processes. On Linux and Windows a small guard, `connectd-runner`, holds the process at the strongest level the system allows. `enclavis-connect status` names that level and says what it keeps the program from. Status starts no process to learn it. `docs/platforms/linux.md` lists the level each Linux package gets.

## The dashboard on your local network

Connect can now show its dashboard on a phone or another computer on the same network. It is off by default. Turn it on in Settings in the Connect window, or with `enclavis-connect lan on --confirm` on a headless Connect. A paired device can look, answer approvals and take power away. It cannot stop or uninstall Connect, read a secret or add power. See "The dashboard on your local network" in `docs/release/install.md`.
