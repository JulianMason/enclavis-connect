/*
 * Which agent a session belongs to. The Mac names it in the session's metadata, so one list holds every
 * harness's sessions: each row shows the harness logo and name, and the list can show one harness only.
 * Connect's own asks, from a program on the Mac or held for a harness, show Connect's mark and always show.
 */
import type { SessionInfo } from "@opencode/client/promise"
import { SegmentedControl, SegmentedControlItem } from "@opencode/ui/segmented-control"
import { createSignal, For, Match, Show, Switch } from "solid-js"

const harnesses: Record<string, { readonly label: string; readonly logo: string }> = {
  opencode: { label: "OpenCode", logo: "opencode.svg" },
  codex: { label: "Codex", logo: "openai.svg" },
  claude: { label: "Claude Code", logo: "claude.svg" },
  pi: { label: "Pi", logo: "pi.svg" },
  connect: { label: "Connect", logo: "" },
}

export const harnessOf = (session: SessionInfo): string | undefined => {
  const named = (session.metadata as { harness?: unknown } | undefined)?.harness
  return typeof named === "string" && Object.hasOwn(harnesses, named) ? named : undefined
}

export const harnessLabel = (session: SessionInfo): string | undefined => {
  const harness = harnessOf(session)
  return harness === undefined ? undefined : harnesses[harness]!.label
}

/**
 * What the composer shows for a session of a harness other than OpenCode: the model that harness
 * reports in the session's metadata, if it reports one. The phone cannot change that harness's agent
 * or model, so no picker. The model is not the session's own model field, which names an OpenCode model.
 */
export const harnessComposer = (session: SessionInfo | undefined): { readonly model?: string } | undefined => {
  const harness = session === undefined ? undefined : harnessOf(session)
  if (harness === undefined || harness === "opencode") return undefined
  const model = (session?.metadata as { model?: unknown } | undefined)?.model
  return typeof model === "string" && model !== "" ? { model } : {}
}

/** The harness's model as plain text, set where OpenCode's model chip sits. */
export function HarnessModel(props: { model?: string }) {
  return (
    <Show when={props.model}>
      {(model) => (
        <span
          data-slot="enclavis-harness-model"
          class="flex h-7 min-w-0 max-w-[60cqw] items-center px-[11px] text-[13px] leading-5 text-v2-text-text-muted [font-weight:440]"
        >
          <bdi class="min-w-0 truncate">{model()}</bdi>
        </span>
      )}
    </Show>
  )
}

/**
 * The harness logo, painted in the muted ink as the Connect window paints it. OpenCode's is its own
 * two tone mark, as OpenCode draws it, so it reads as the OpenCode O and not as a filled square. A
 * session that waits on the owner, or has news, carries the dot OpenCode puts on its project avatar.
 */
export function HarnessLogo(props: { session: SessionInfo; unread?: boolean }) {
  return (
    <>
      <HarnessMark session={props.session} />
      <Show when={props.unread}>
        <span data-slot="project-avatar-unread-dot" aria-hidden="true" />
      </Show>
    </>
  )
}

function HarnessMark(props: { session: SessionInfo }) {
  return (
    <Show when={harnessOf(props.session)}>
      {(harness) => (
        <Switch
          fallback={
            <span
              data-slot="enclavis-harness-logo"
              data-harness={harness()}
              data-session={props.session.id}
              aria-hidden="true"
              class="block size-4 shrink-0 bg-v2-text-text-muted"
              style={{
                "mask-image": `url(${import.meta.env.BASE_URL}harness/${harnesses[harness()]!.logo})`,
                "mask-size": "contain",
                "mask-repeat": "no-repeat",
                "mask-position": "center",
              }}
            />
          }
        >
          <Match when={harness() === "opencode"}>
            <svg data-slot="enclavis-harness-logo" data-harness="opencode" data-session={props.session.id} aria-hidden="true" viewBox="0 0 16 20" class="block size-4 shrink-0 text-v2-text-text-muted">
              <path d="M12 16H4V8H12V16Z" fill="currentColor" opacity="0.35" />
              <path d="M12 4H4V16H12V4ZM16 20H0V0H16V20Z" fill="currentColor" />
            </svg>
          </Match>
          <Match when={harness() === "connect"}>
            <svg data-slot="enclavis-harness-logo" data-harness="connect" data-session={props.session.id} aria-hidden="true" viewBox="0 0 100 100" fill="none" class="block size-4 shrink-0 text-v2-text-text-muted">
              <circle cx="50" cy="50" r="12" stroke="currentColor" stroke-width="6" />
              <path d="M50 8L88 27V73L50 92L12 73V27L50 8Z" stroke="currentColor" stroke-width="9" stroke-linejoin="round" />
              <circle cx="50" cy="50" r="6" fill="currentColor" />
            </svg>
          </Match>
        </Switch>
      )}
    </Show>
  )
}

const saved = localStorage.getItem("enclavis.harness")
const [shown, setShown] = createSignal(saved && saved !== "connect" && Object.hasOwn(harnesses, saved) ? saved : null)
const [listed, noteSessions] = createSignal<readonly SessionInfo[]>([])

/** The home list tells the filter every session it holds, before the filter applies. */
export { noteSessions }

/** True when the session's harness is the one picked, or when no harness is picked. Connect's own asks always show. */
export const harnessShown = (session: SessionInfo): boolean => {
  const picked = shown()
  return picked === null || harnessOf(session) === picked || harnessOf(session) === "connect"
}

/** A session Connect holds itself: an ask with no diff, no files and no model to pick. */
export const connectSession = (session: SessionInfo | undefined): boolean => session !== undefined && harnessOf(session) === "connect"

/** All, or one harness. Shown once the list holds sessions of some harness. */
export function HarnessFilter() {
  const present = () => Object.keys(harnesses).filter((harness) => harness !== "connect" && listed().some((session) => harnessOf(session) === harness))
  const pick = (value: string | null) => {
    const next = value === "all" ? null : value
    setShown(next)
    if (next === null) localStorage.removeItem("enclavis.harness")
    else localStorage.setItem("enclavis.harness", next)
  }
  return (
    <Show when={present().length > 0}>
      <SegmentedControl data-slot="enclavis-harness-filter" aria-label="Agent" value={shown() ?? "all"} onChange={pick} class="mb-3">
        <SegmentedControlItem value="all">All</SegmentedControlItem>
        <For each={present()}>{(harness) => <SegmentedControlItem value={harness}>{harnesses[harness]!.label}</SegmentedControlItem>}</For>
      </SegmentedControl>
    </Show>
  )
}
