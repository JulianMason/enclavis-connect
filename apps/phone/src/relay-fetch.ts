/*
 * The phone app's fetch: same origin /api calls go to the Mac's phone door over the sealed link, and
 * nothing else does. When the Mac wants Face ID before a yes (428 phone_presence_required), the
 * passkey signs its challenge and the same request goes once more with the answer.
 */
import { isRecord, isText, parseJson, toBase64url, type Json, type SealedLink } from "@enclavis/sealed-link-web"
import { fingerprint } from "./pairing"
import { confirmPresence, type PresenceAsk } from "./passkey"

/** The challenge in a 428 phone_presence_required answer, or undefined for any other answer. */
export const presenceAsk = (answer: Json | undefined): PresenceAsk | undefined => {
  if (!isRecord(answer)) return undefined
  const { error, presence } = answer
  if (!isRecord(error) || error.code !== "phone_presence_required" || !isRecord(presence)) return undefined
  const { challenge, rpId, credentialId } = presence
  return isText(challenge) && isText(rpId) && isText(credentialId) ? { challenge, rpId, credentialId } : undefined
}

// Re-unlocking in the same document must not chain through a previous phone's transport.
export const relayFetch = (link: SealedLink, plain = globalThis.fetch.bind(globalThis)): typeof fetch => {
  // The composer retries a failed admission with the same id. A lost response
  // doesn't mean prompt_async failed. Keep recent ids, never prompt contents.
  type Attempt = { digest?: string; refusal?: Response; conflict?: boolean; retryUntil?: number }
  const sent = new Map<string, Attempt>()
  const over = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const asked = new Request(input, init)
    const url = new URL(asked.url)
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return plain(asked)
    const current = link.isCurrent()
    if (asked.method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
      const raw = await asked.text()
      const prompt = parseJson(raw)
      let body = raw
      // Match mac-link's byte cap. Only discard redundant presentation data:
      // phone-wire reads agent and model, and the composer already folded
      // quotes, comments and attachment references into text. Keep files intact.
      const images = isRecord(prompt) && Array.isArray(prompt.files) ? prompt.files.flatMap(file =>
        isRecord(file) && isText(file.uri) && file.uri.startsWith("data:image/") ? [file.uri] : []) : []
      const imageBytes = images.reduce((size, uri) => size + uri.length, 0)
      // A URI includes a header and up to two padding characters. Count the actual bytes
      // before sending. The Mac still validates the encoding, file signature and budget.
      const decoded = images.reduce((size, uri) => {
        const start = /^data:image\/(?:png|jpeg|webp);base64,/.exec(uri)?.[0].length
        if (!start || (uri.length - start) % 4) return Infinity
        return size + (uri.length - start) / 4 * 3 - (uri.endsWith("==") ? 2 : uri.endsWith("=") ? 1 : 0)
      }, 0)
      if (images.length > 4 || decoded > 3 * 1024 * 1024) return Response.json({ message: "Send up to four PNG, JPEG or WebP screenshots totalling 3 MiB." }, { status: 400 })
      const fits = (value: string) => new TextEncoder().encode(value).length <= 128 * 1024 + Math.min(imageBytes, 4 * 1024 * 1024)
      if (!fits(body) && isRecord(prompt) && isRecord(prompt.metadata)) {
        const { displayText, comments, attachments, ...metadata } = prompt.metadata
        body = JSON.stringify({ ...prompt, metadata })
      }
      // The generated prompt client declares 400 but not 413.
      if (!fits(body)) return Response.json({ message: "This phone message exceeds 128 KiB. Shorten it or remove attachments." }, { status: 400 })
      const key = isRecord(prompt) && isText(prompt.id) ? `${url.pathname}:${prompt.id}` : undefined
      if (!current()) throw new DOMException("The connection changed. Check the session again.", "AbortError")
      let previous = key ? sent.get(key) : undefined
      if (previous?.digest !== undefined && previous.digest !== fingerprint(body)) {
        // After busy, a conflict for changed bytes must not mask the original retry.
        // Only the Mac knows which digest owns the ID.
        if (!previous.conflict) return Response.json({ error: { code: "phone_conflict" }, message: "That message id has already been used." }, { status: 409 })
        previous = undefined
      }
      const retry = previous?.retryUntil !== undefined && previous.retryUntil > Date.now() && images.length > 0
      if (previous && !retry) return previous.refusal?.clone() ?? Response.json({ message: "Check the session on your Mac before sending again." }, { status: 409 })
      const attempt: Attempt = {}
      if (key) {
        sent.set(key, attempt)
        if (sent.size > 256) sent.delete(sent.keys().next().value!)
      }
      let received: Response
      try {
        received = await link.fetch(new Request(asked, { body }))
        // Headers can arrive before a disconnect. Finish the screenshot receipt
        // here so a lost body uses the same single retry as a lost header.
        if (key && images.length && received.ok && received.body) {
          const receipt = await received.arrayBuffer()
          asked.signal.throwIfAborted()
          received = new Response(receipt, received)
        }
      } catch (error) {
        if (key && images.length && !retry && !asked.signal.aborted) {
          attempt.digest = fingerprint(body)
          attempt.retryUntil = Date.now() + 30_000
        }
        throw error
      }
      // The Mac can have a tighter budget than this page. Keep the refusal readable on retries too.
      const answer = received.status === 413
        ? Response.json({ message: "Your Mac refused this message (413). Shorten it or remove attachments." }, { status: 400 })
        : received
      if (key && !answer.ok) {
        // Only a known pre-admission refusal releases the ID. A busy recovery stays spent.
        const refused = answer.status === 409 ? await answer.clone().json().catch(() => undefined) : undefined
        if (!retry && refused?.error?.code === "phone_busy") {
          if (sent.get(key) === attempt) sent.delete(key)
        } else {
          attempt.digest = previous?.digest ?? fingerprint(body)
          attempt.conflict = !retry && refused?.error?.code === "phone_conflict"
          attempt.refusal = answer.clone()
        }
      }
      return answer
    }
    const again = asked.clone()
    const answer = await link.fetch(asked)
    if (answer.status !== 428) return answer
    const ask = presenceAsk((await answer.clone().json().catch(() => undefined)) as Json | undefined)
    if (ask === undefined) return answer
    if (!current()) throw new DOMException("The connection changed. Check the request again.", "AbortError")
    const presence = await confirmPresence(ask)
    if (!current()) throw new DOMException("The connection changed. Check the request again.", "AbortError")
    again.headers.set("x-enclavis-presence", toBase64url(new TextEncoder().encode(JSON.stringify(presence))))
    return link.fetch(again)
  }
  return over as typeof fetch
}
