# The dashboard on the local network

Status: built. The Linux smoke proves it live on a GitHub runner. It turns the switch on in a
headless install, pairs over TLS on the runner's private address and loads the page. It checks
that a wrong Host header, a wrong code and a reused code are refused. It then turns the switch off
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

A new network interface is bound only when the switch is turned on again or Connect starts again.

## TLS

Connect makes its own self signed P-256 certificate. It lasts 397 days and is made again when fewer
than 30 days are left. The key and certificate are stored with the other credentials, under kind
`lan_tls_key`. They are never logged. The window shows the SHA-256 fingerprint, so the owner can
check it against the browser's warning. The certificate names no address, so every browser warns
once.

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
LAN door. The session acts as the browser page on this machine does, as caller kind
`browser-local-user`. It never gets the window seat. On the LAN door, the runtime identity and app
views answer 404. Removing a device ends its session at its next request.

## Turning it off

Off closes every listener and drops open connections at once. It also drops any shown code. Each
change waits for the one before it, so an off that comes while on is still binding cannot leave a
port open.

## Limits as built

- A paired device has every power of the browser page on this machine. That includes stopping
  Connect, where the page offers it.
- The cookie belongs to the address it was set on. If the machine gets a new address, the device
  pairs again.
- The wait is per source address. A device that changes its IPv6 address gets a fresh wait. The
  short life of the code and its 40 bits bound the guesses that gives.
- There is no cap on open connections beyond the timeouts the loopback page uses.
