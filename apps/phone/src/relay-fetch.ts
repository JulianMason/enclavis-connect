/*
 * The phone app's fetch: same origin /api calls go to the Mac's phone door over the sealed link, and
 * nothing else does. When the Mac wants Face ID before a yes (428 phone_presence_required), the
 * passkey signs its challenge and the same request goes once more with the answer.
 */
import { isRecord, isText, toBase64url, type Json, type SealedLink } from "@enclavis/sealed-link-web"
import { confirmPresence, type PresenceAsk } from "./passkey"

/** The challenge in a 428 phone_presence_required answer, or undefined for any other answer. */
export const presenceAsk = (answer: Json | undefined): PresenceAsk | undefined => {
  if (!isRecord(answer)) return undefined
  const { error, presence } = answer
  if (!isRecord(error) || error.code !== "phone_presence_required" || !isRecord(presence)) return undefined
  const { challenge, rpId, credentialId } = presence
  return isText(challenge) && isText(rpId) && isText(credentialId) ? { challenge, rpId, credentialId } : undefined
}

export const relayFetch = (link: SealedLink): typeof fetch => {
  const plain = globalThis.fetch.bind(globalThis)
  const over = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const asked = new Request(input, init)
    const url = new URL(asked.url)
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return plain(asked)
    const again = asked.clone()
    const answer = await link.fetch(asked)
    if (answer.status !== 428) return answer
    const ask = presenceAsk((await answer.clone().json().catch(() => undefined)) as Json | undefined)
    if (ask === undefined) return answer
    const presence = await confirmPresence(ask)
    again.headers.set("x-enclavis-presence", toBase64url(new TextEncoder().encode(JSON.stringify(presence))))
    return link.fetch(again)
  }
  return over as typeof fetch
}
