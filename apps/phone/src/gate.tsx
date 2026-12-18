/*
 * Enclavis Connect's own first screens, in place of OpenCode's server sign in: pair this phone from
 * the QR code link, or open the sealed link with the passkey. The app shows only once the link is up,
 * and from then on every /api call it makes goes to the Mac over that link.
 */
import { Button } from "@opencode/ui/button"
import { createSignal, Match, type ParentProps, Show, Switch } from "solid-js"
import "@/servers/connect/screen.css"
import { createLink, relayOf, type LinkState } from "@enclavis/sealed-link-web"
import { pairPhone, readInvite } from "./pairing"
import { createPasskey, recoverPasskey, type PhoneKeys } from "./passkey"
import { relayFetch } from "./relay-fetch"

type Step = { at: "pair" } | { at: "code"; code: string } | { at: "unlock" } | { at: "linking" } | { at: "open" } | { at: "removed" }

// A page served on this machine may name another relay, for tests; the real page uses its own host.
const local = location.hostname === "127.0.0.1" || location.hostname === "localhost"
const relay = (local ? new URLSearchParams(location.search).get("relay") : null) ?? relayOf(location.host)

export function EnclavisGate(props: ParentProps<{ platform: { fetch?: typeof fetch } }>) {
  const invite = readInvite(location.hash)
  const [step, setStep] = createSignal<Step>(invite ? { at: "pair" } : { at: "unlock" })
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [reconnecting, setReconnecting] = createSignal(false)
  const plain = globalThis.fetch.bind(globalThis)
  const off = "Turn on Phone remote in Connect on your Mac, then use your passkey again."

  const open = async (keys: PhoneKeys) => {
    setStep({ at: "linking" })
    const link = createLink({ relay, route: keys.route, macKey: keys.macKey, own: keys.own }, (state: LinkState) => {
      if (state === "removed") setStep({ at: "removed" })
      setReconnecting(state === "offline" || state === "linking")
      if (state === "linked" && step().at === "open") {
        // An ordinary disconnect keeps the thread. A confirmed remote-off response locks it.
        void verify().catch(error => {
          if (error !== disabled || step().at !== "open") return
          link.close()
          setError(off)
          setStep({ at: "unlock" })
        })
      }
    })
    const disabled = new Error(off)
    const verify = async (): Promise<void> => {
      const current = link.isCurrent()
      const response = await link.fetch("/api/info", { signal: AbortSignal.timeout(10_000) })
      const body = await response.json()
      if (!current()) throw new Error()
      if (response.status === 409 && body?.error?.code === "phone_remote_off") throw disabled
      if (!response.ok || typeof body?.version !== "string") throw new Error()
    }
    try {
      await link.connect()
      await verify()
    } catch (error) {
      link.close()
      if (link.state === "removed") {
        setStep({ at: "removed" })
        return
      }
      if (error === disabled) throw error
      throw new Error("Check that your Mac is awake and Connect is running, then use your passkey again.")
    }
    const fetchOver = relayFetch(link, plain)
    props.platform.fetch = fetchOver
    // The app's few direct fetches of /api paths go over the link too.
    globalThis.fetch = fetchOver
    setStep({ at: "open" })
  }

  let inviteSpent = !invite
  const run = (work: () => Promise<void>, back: Step) => async () => {
    if (busy()) return
    setBusy(true)
    setError("")
    try {
      await work()
    } catch (failure) {
      if (step().at === "removed") return
      setError(failure instanceof DOMException && (failure.name === "NotAllowedError" || failure.name === "AbortError")
        ? "The passkey check didn’t finish. Try again."
        : failure instanceof Error ? failure.message : "Something went wrong. Try again.")
      setStep(inviteSpent ? { at: "unlock" } : back)
    } finally {
      setBusy(false)
    }
  }

  const pair = run(async () => {
    if (!invite) return
    const made = await createPasskey(invite, "Enclavis Connect phone")
    await pairPhone(relay, invite, made.own, made.passkey, "Phone", (code) => {
      // The Mac may already have consumed this invitation. A lost confirmation
      // can leave a valid passkey, so don't offer to reuse the link.
      inviteSpent = true
      history.replaceState(null, "", "/" + location.search)
      setStep({ at: "code", code })
    })
    await open(made)
  }, { at: "pair" })

  const unlock = run(async () => open(await recoverPasskey()), { at: "unlock" })

  return (
    <Show when={step().at !== "open"} fallback={<>
      {props.children}
      <Show when={reconnecting()}>
        <div role="status" style={{ position: "fixed", top: "env(safe-area-inset-top)", width: "100%", "z-index": 1000, "text-align": "center", background: "var(--v2-background-bg-base)", color: "var(--v2-text-text-base)" }}>
          Reconnecting to your Mac…
        </div>
      </Show>
    </>}>
      <main data-component="connect-server" aria-labelledby="enclavis-gate-title">
        <div class="server-connect-content">
          <div class="server-connect-brand" role="img" aria-label="Enclavis Connect">
            <img src={`${import.meta.env.BASE_URL}icons/web-app-manifest-192x192.png`} alt="" width="96" height="96" style={{ margin: "0 auto", display: "block" }} />
          </div>
          <Switch>
            <Match when={step().at === "pair"}>
              <header>
                <h1 id="enclavis-gate-title">Pair this phone</h1>
                <p>Your phone makes a passkey for your Mac. Then you check a code on your Mac.</p>
              </header>
              <Button variant="contrast" size="large" disabled={busy()} onClick={pair}>
                Make passkey and pair
              </Button>
            </Match>
            <Match when={step().at === "code"}>
              <header>
                <h1 id="enclavis-gate-title">Check this code on your Mac</h1>
                <p>Type it in Connect on your Mac to finish pairing.</p>
              </header>
              <p data-slot="enclavis-pair-code" style={{ "font-size": "32px", "letter-spacing": "0.2em", "text-align": "center", color: "var(--v2-text-text-base)" }}>
                {(step() as { code: string }).code}
              </p>
            </Match>
            <Match when={step().at === "unlock"}>
              <header>
                <h1 id="enclavis-gate-title">Open your Mac</h1>
                <p>Use your passkey to reach the agents on your Mac.</p>
              </header>
              <Button variant="contrast" size="large" disabled={busy()} onClick={unlock}>
                Use passkey
              </Button>
            </Match>
            <Match when={step().at === "linking"}>
              <header>
                <h1 id="enclavis-gate-title">Reaching your Mac</h1>
                <p>This takes a moment.</p>
              </header>
            </Match>
            <Match when={step().at === "removed"}>
              <header>
                <h1 id="enclavis-gate-title">This phone was removed</h1>
                <p>Pair it again from Connect on your Mac.</p>
              </header>
            </Match>
          </Switch>
          <Show when={error()}>
            <p class="server-connect-error" role="alert">
              {error()}
            </p>
          </Show>
        </div>
      </main>
    </Show>
  )
}
