/*
 * A harness's own ask waits on the Mac only as long as the harness's hook holds it. The Mac names
 * that end in the request's metadata; the dock counts down to it, so the owner knows when the
 * harness asks in its own prompt instead.
 */
import { createSignal, onCleanup, Show } from "solid-js"

export function AskCountdown(props: { metadata: unknown }) {
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 1_000)
  onCleanup(() => clearInterval(timer))

  const given = () => props.metadata as { expiresAt?: unknown; harnessLabel?: unknown } | undefined
  const ends = () => (typeof given()?.expiresAt === "number" ? (given()!.expiresAt as number) : undefined)
  const harness = () => (typeof given()?.harnessLabel === "string" ? (given()!.harnessLabel as string) : "The agent")
  const left = () => Math.max(0, Math.ceil(((ends() ?? 0) - now()) / 1_000))

  return (
    <Show when={ends() !== undefined}>
      <div data-slot="permission-row">
        <span data-slot="permission-spacer" aria-hidden="true" />
        <div data-slot="permission-hint" data-enclavis="ask-countdown">
          {left() > 0
            ? `Answer within ${left()} ${left() === 1 ? "second" : "seconds"}, or ${harness()} asks on your Mac.`
            : `${harness()} now asks on your Mac.`}
        </div>
      </div>
    </Show>
  )
}
