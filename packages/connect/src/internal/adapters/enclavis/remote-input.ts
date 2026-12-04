import { encodeRemoteAuthorityClientEnvelopeV1, remoteAuthorityProtocolVersionV1, type JsonV1 } from "@enclavis/connect-sdk/contracts";
import { RemoteRefusalError, type RemoteChannel, type RemoteStreamResultV1 } from "./remote-channel.js";

/** Pieces of one input that may wait for their answer at once. It bounds the socket send buffer to a few hundred KiB per input, so pings, cancels and other calls go out between pieces. */
const pieceWindow = 4;
/** A start this far under the frame size goes as one message, as before. */
const startHeadroomBytes = 4096;
/** Room for the envelope around one piece's base64. */
const pieceHeadroomBytes = 8192;
const busyWords = "Enclavis is taking as many large requests as it can. Ask again in a moment.";
const wholeWords = "Enclavis did not receive this request whole. Ask again.";
const sizeWords = (bytes: number): string => bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${Math.floor(bytes / 1024)} KiB`;
const tooLarge = (bytes: number): RemoteRefusalError => new RemoteRefusalError("input_too_large", `Enclavis accepts hosted model requests up to ${sizeWords(bytes)}.`);
const object = (value: JsonV1 | undefined): value is { readonly [key: string]: JsonV1 } => value !== null && value !== undefined && !Array.isArray(value) && typeof value === "object";

// Connect's own words for a refusal, whatever Enclavis wrote.
const reworded = (error: unknown, maximumTotalBytes: number): unknown => !(error instanceof RemoteRefusalError) ? error : error.code === "input_too_large" ? tooLarge(maximumTotalBytes) : new RemoteRefusalError(error.code, error.code === "input_busy" ? busyWords : wholeWords);

export interface RemoteInput {
  /** Starts a hosted model call. A start too large for one message goes as pieces when Enclavis offers it, and is refused before sending when it does not. heard runs each time Enclavis takes a piece or answers the start. */
  startModel(payload: JsonV1, onEvent: (value: JsonV1) => void, signal?: AbortSignal, heard?: () => void): Promise<RemoteStreamResultV1>;
}

export const createRemoteInput = (channel: RemoteChannel): RemoteInput => {
  let open = 0;
  const waiting = new Set<() => void>();
  const holds = new Map<string, Promise<void>>();
  // Enclavis holds at most this many inputs per socket, from the first piece until the start that names them is answered.
  const takeSlot = async (limit: number, signal?: AbortSignal): Promise<() => void> => {
    while (open >= limit) {
      signal?.throwIfAborted();
      await new Promise<void>((resolve) => { const wake = (): void => { waiting.delete(wake); signal?.removeEventListener("abort", wake); resolve(); }; waiting.add(wake); signal?.addEventListener("abort", wake, { once: true }); });
    }
    signal?.throwIfAborted();
    open += 1; let freed = false;
    return () => { if (freed) return; freed = true; open -= 1; for (const wake of [...waiting]) wake(); };
  };
  // Two calls with one invocation id upload one after the other, so Enclavis never sees a second first piece for an input it still holds.
  const hold = async (invocationId: string): Promise<() => void> => {
    for (let held = holds.get(invocationId); held !== undefined; held = holds.get(invocationId)) await held;
    let release = (): void => undefined; const held = new Promise<void>((resolve) => { release = resolve; });
    holds.set(invocationId, held);
    return () => { if (holds.get(invocationId) === held) holds.delete(invocationId); release(); };
  };
  const accepted = (answer: JsonV1, invocationId: string, index: number, receivedBytes: number): void => {
    if (object(answer) && answer.schema === "RemoteAuthorityErrorV1" && typeof answer.code === "string") throw new RemoteRefusalError(answer.code.slice(0, 64), wholeWords);
    if (!object(answer) || answer.schema !== "RemoteAuthorityInvocationInputAcceptedV1" || answer.invocationId !== invocationId || answer.index !== index || answer.receivedBytes !== receivedBytes) throw new RemoteRefusalError("input_invalid", wholeWords);
  };
  const upload = async (invocationId: string, body: Buffer, pieceBytes: number, signal?: AbortSignal, heard?: () => void): Promise<number> => {
    const count = Math.ceil(body.byteLength / pieceBytes); const unanswered: Promise<void>[] = [];
    // The first refusal ends the upload at once, even while earlier pieces still wait for their answer.
    let refuse = (_error: unknown): void => undefined; const refused = new Promise<never>((_resolve, reject) => { refuse = reject; }); refused.catch(() => undefined);
    let sent = 0;
    try {
      for (let index = 0; index < count; index += 1) {
        if (unanswered.length >= pieceWindow) await Promise.race([unanswered.shift(), refused]);
        signal?.throwIfAborted();
        const piece = body.subarray(index * pieceBytes, (index + 1) * pieceBytes);
        const answer = channel.request("invocation.input", { schema: "RemoteAuthorityInvocationInputV1", invocationId, index, count, totalBytes: body.byteLength, contentBase64: piece.toString("base64") }).then((value) => { accepted(value, invocationId, index, Math.min(body.byteLength, (index + 1) * pieceBytes)); heard?.(); }).catch((error: unknown) => { refuse(error); throw error; });
        answer.catch(() => undefined); unanswered.push(answer); sent += 1;
      }
      await Promise.race([Promise.all(unanswered), refused]);
      return count;
    } catch (error) {
      // The agent went away: Enclavis drops what it holds of this input, as it does for a cancelled stream.
      if (signal?.aborted === true && sent > 0) void channel.request("invocation.cancel", { schema: "RemoteAuthorityStreamCancelV1", streamId: invocationId }, undefined, true).catch(() => undefined);
      throw error;
    }
  };
  return {
    startModel: async (payload, onEvent, signal, heard) => {
      const request = object(payload) ? payload.request : undefined; const identity = object(payload) ? payload.identity : undefined;
      if (!object(payload) || !object(request) || typeof request.body !== "string" || !object(identity) || typeof identity.invocationId !== "string") return channel.stream("invocation.start", payload, onEvent, signal, heard);
      const limits = await channel.limits();
      const body = Buffer.from(request.body, "utf8");
      // The envelope escapes the body, so a body at the frame size never fits in one message.
      if (body.byteLength < limits.maximumFrameBytes && Buffer.byteLength(encodeRemoteAuthorityClientEnvelopeV1({ schema: "RemoteAuthorityClientEnvelopeV1", protocolVersion: remoteAuthorityProtocolVersionV1, socketGeneration: Number.MAX_SAFE_INTEGER, requestId: "r".repeat(32), kind: "invocation.start", payload })) <= limits.maximumFrameBytes - startHeadroomBytes) return channel.stream("invocation.start", payload, onEvent, signal, heard);
      if (limits.input === undefined) throw tooLarge(limits.maximumFrameBytes);
      if (body.byteLength > limits.input.maximumTotalBytes) throw tooLarge(limits.input.maximumTotalBytes);
      const pieceBytes = Math.min(limits.input.maximumPieceBytes, Math.floor((limits.maximumFrameBytes - pieceHeadroomBytes) / 4) * 3);
      const invocationId = identity.invocationId; const total = limits.input.maximumTotalBytes;
      const unhold = await hold(invocationId); let free: (() => void) | undefined;
      const done = (): void => { free?.(); unhold(); };
      let count: number;
      try { free = await takeSlot(limits.input.maximumPendingInputs, signal); count = await upload(invocationId, body, pieceBytes, signal, heard); }
      catch (error) { done(); throw reworded(error, total); }
      const { body: _body, ...rest } = request;
      return channel.stream("invocation.start", { ...payload, request: { ...rest, bodyPieces: { count, totalBytes: body.byteLength } } }, onEvent, signal, () => { done(); heard?.(); })
        .catch((error: unknown) => { throw reworded(error, total); })
        .finally(done);
    },
  };
};
