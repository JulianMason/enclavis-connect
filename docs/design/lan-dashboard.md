# The dashboard on the local network

Status: built. The Linux smoke proves it live on a GitHub runner. It turns the switch on in a
headless install, pairs over TLS on the runner's private address and loads the page. It checks
that a wrong Host header, a wrong code and a reused code are refused. It checks that a paired
device gets `connect_local_only` for stop, uninstall, a token read and a pairing code. It checks
that a silent socket and a slow header socket are closed. It adds a test interface, sees the
dashboard join that address and leave it when the interface goes. It then turns the switch off
and checks that the port is closed.

## What it is

The owner can open the Connect dashboard from a phone or another computer on the same network.
Before this, the dashboard lived only on loopback, opened from the window with a one time link.

## The switch

The switch is off by default. Turning it on and pairing a device let a new device in, so both need
the window. A plain caller on the control socket gets `connect_window_required`. On a headless
install, `enclavis-connect lan on --confirm` stands in for the window. Turning it off and removing a
device only narrow access, so any local caller may do them.

The setting lives in migration v123, table `lan_dashboard`, one row. When the switch was left on,
Connect opens the dashboard again on start.

## Where it listens

Connect binds only to private addresses of this machine: 10/8, 172.16/12, 192.168/16, 169.254/16
and IPv6 unique local fc00::/7. It never binds to a public address. IPv6 link local is not served,
because a browser cannot put the zone in an address. Every address shares one port. Connect tries
4792 first, then any free port, and keeps the port it got.

While the switch is on, Connect reads the interfaces again every two seconds. That read is one
local system call. A new private address gets a listener on the same port. An address the machine
lost has its listener closed. Status and pairing links show only addresses that are live now. Node
gives no event for a network change, so a short timed read is the check.

Each listener has time limits. The TLS handshake must end within five seconds. The headers must
arrive within three seconds and the whole request within five. A socket that is quiet for five
seconds is closed, and a kept alive socket waits one second. Node checks these every second. So a
device cannot hold a socket open by sending nothing, or by sending its headers a byte at a time.
There is no count cap on sockets.

## TLS

Connect makes its own self signed P-256 certificate. It lasts 397 days and is made again when fewer
than 30 days are left. The key and certificate are stored with the other credentials, under kind
`lan_tls_key`. They are never logged. The window shows the SHA-256 fingerprint, so the owner can
check it against the browser's warning. The certificate names no address, so every browser warns
once.

The first visit is the weak point. The browser cannot know the certificate yet, so it warns, and
the person decides. If someone on the network stands in the middle on that first visit, the
browser shows their certificate instead. So the window, the pairing prompt and the install guide
all say: compare the fingerprint the browser shows with the one in the Connect window, before you
type the code. If they differ, stop. A code typed into the wrong page lets the stander pair in
your place, within the five minutes the code lives. After pairing, the browser keeps its choice for
that certificate, so a later different certificate warns again.

## The Host check

Each request must name, in its Host header, the exact address and port it arrived on. Anything else
gets 400 `invalid_host`. A page on another site that points its own name at this address gets
nothing, which defends against DNS rebinding. Requests that change state must also carry the
matching Origin. Loopback keeps its own check, unchanged.

## Pairing

The window shows an eight letter code from a 32 letter set, about 40 bits. It works once, for five
minutes. The same code is in a link, `https://<address>:<port>/#pair=<code>`, which the window can
show as a QR code. A device sends the code to `POST /v1/lan/pair`. On a match, Connect stores a new
device with a plain name taken from the browser, such as iPhone or Mac. It sets a secret cookie,
`__Host-enclavis-device`, that is Secure, HttpOnly and SameSite=Strict. Connect keeps only the
SHA-256 of the secret.

A wrong code makes that source address wait 2, 4, 8 and more seconds, up to one hour, before its
next try. There is no fixed count cap. While a source waits, it gets 429 `pairing_wait`.

## What a device can do

A paired device opens a browser session with its cookie. The session is bound to that device and
to the LAN door. It works only with the same cookie, and a loopback session does not work on the
LAN door. It never gets the window seat. On the LAN door, the runtime identity and app views
answer 404. Removing a device ends its session at its next request.

A device can look, answer approvals and take power away. It cannot add power, change what runs on
this machine or see a secret. One gate in the LAN door checks each control action against an
allow list, `lanActions` in `packages/connect/src/internal/control/lan-dashboard.ts`. An action
not on the list gets 403 `connect_local_only`. A new action is closed to the network until someone
adds it. An allowed action then runs with its usual checks, as caller kind `browser-local-user`,
as from the browser page on this machine.

The allow list:

| Action | What the device may send |
|--------|--------------------------|
| `product.status` | any |
| `product.changes` | any |
| `notices.read` | any |
| `invocations.tool_calls` | any |
| `invocations.usage` | any |
| `invocations.plan_limits` | any |
| `invocations.inspect` | any |
| `built_tools.read` | any |
| `invocations.resume` | approve or deny one call, never remember it |
| `invocations.cancel` | any |
| `calls.undo` | any |
| `removals.hold` | any |
| `removals.undo` | any |
| `product.pause` | read, or pause only |
| `connections.hold_sends` | hold only |
| `models.set_enabled` | turn off only |
| `tokens.change` | revoke only |
| `schedules.change` | pause, decline, remove or stop |
| `built_tools.decide` | decline or retire |
| `product.lan` | read, off or remove a device |

So a device cannot stop, restart, update, roll back or uninstall Connect. It cannot read a harness
token or any other secret. It cannot set up the browser tool, turn the dashboard on or pair a
device. It cannot change the proxy, the port, the API, telemetry or the command line. It cannot
add a connection, a package, a schedule or a built tool, or turn one on.

## Turning it off

Off closes every listener and drops open connections at once. It also drops any shown code. Each
change waits for the one before it, so an off that comes while on is still binding cannot leave a
port open.

## Limits as built

- The first visit trusts the person to compare the fingerprint, as in TLS above.
- The cookie belongs to the address it was set on. If the machine gets a new address, the device
  pairs again.
- The wait is per source address. A device that changes its IPv6 address gets a fresh wait. The
  short life of the code and its 40 bits bound the guesses that gives.
