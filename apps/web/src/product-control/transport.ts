import { refused } from "./plain";
import type { ControlSession, ControlTransport, ProductControlEnvelope, ProductControlError, ProductStatus } from "./types";

const MAX_RESPONSE_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const LONG_REQUEST_TIMEOUT_MS = 420_000;
const TICKET = /^[A-Za-z0-9_-]{43}$/;
const SESSION_KEY = "enclavis-connect-session";
const SURFACE_KEY = "enclavis-connect-surface";
/** The shape of a refusal code connectd answers with, which the desktop bridge passes on as is. Bridge faults are sentences. */
const DAEMON_CODE = /^[a-z][a-z0-9_]*$/;

class ControlTransportFailure extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "ControlTransportFailure";
    this.code = code;
    this.status = status;
  }
}

const readJson = async <T>(response: Response): Promise<T> => {
  const reader = response.body?.getReader();
  if (!reader) throw new ControlTransportFailure("empty_response", "Connect sent back an empty answer. Try again. If it happens again, restart Connect.", response.status);
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new ControlTransportFailure("response_too_large", "Connect sent back more than this window can safely read, so it stopped reading. Try again. If it happens again, restart Connect.", response.status);
      }
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new ControlTransportFailure("invalid_response", "Connect sent back an answer this window could not read. Try again. If it happens again, restart Connect.", response.status); }
  if (!response.ok) {
    const error = value as Partial<ProductControlError>;
    const code = typeof error.error === "string" ? error.error : "control_request_failed";
    const message = (value as { readonly message?: unknown }).message;
    throw new ControlTransportFailure(code, code === "invalid_or_expired_session" || code === "invalid_or_expired_ticket"
      ? "Your Connect session has expired. Reload Connect from its signed link."
      : code === "room_wake_refused" && typeof message === "string" ? message : refused(code), response.status);
  }
  return value as T;
};

const request = async <T>(url: string, init: RequestInit, timeoutMs: number): Promise<T> => {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await readJson<T>(await fetch(url, { ...init, signal: controller.signal }));
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ControlTransportFailure("timeout", "Connect took too long to answer, so nothing was changed. Try again in a moment. If it happens again, restart Connect.");
    }
    if (error instanceof ControlTransportFailure) throw error;
    throw new ControlTransportFailure("unreachable", "Connect is not answering, so nothing was changed. Check that Connect is open on this Mac, then try again.");
  } finally {
    window.clearTimeout(timer);
  }
};

const ticketFromHash = (): string | undefined => {
  const hash = window.location.hash;
  if (!hash.startsWith("#ticket=")) return undefined;
  const ticket = decodeURIComponent(hash.slice("#ticket=".length));
  window.history.replaceState(window.history.state, document.title, `${window.location.pathname}${window.location.search}`);
  return TICKET.test(ticket) ? ticket : undefined;
};

const persistedSession = (): ControlSession | undefined => {
  try {
    const token = sessionStorage.getItem(SESSION_KEY);
    const surface = JSON.parse(sessionStorage.getItem(SURFACE_KEY) ?? "null") as Partial<ControlSession> | null;
    const generation = surface?.generation;
    if (!token || !surface || surface.schema !== "BrowserSessionV1" || typeof surface.expiresInMs !== "number" || typeof surface.surfaceSessionId !== "string" || typeof generation !== "number" || !Number.isSafeInteger(generation)) return undefined;
    return { schema: "BrowserSessionV1", token, expiresInMs: surface.expiresInMs, surfaceSessionId: surface.surfaceSessionId, generation };
  } catch { return undefined; }
};

const persistSession = (session: ControlSession): void => {
  sessionStorage.setItem(SESSION_KEY, session.token);
  sessionStorage.setItem(SURFACE_KEY, JSON.stringify({ schema: session.schema, expiresInMs: session.expiresInMs, surfaceSessionId: session.surfaceSessionId, generation: session.generation }));
};

const clearSession = (): void => {
  sessionStorage.removeItem(SESSION_KEY);
  sessionStorage.removeItem(SURFACE_KEY);
};

const browserDownload = (name: string, body: string, mediaType: "text/csv" | "application/json"): "saved" => {
  const href = URL.createObjectURL(new Blob([body], { type: mediaType }));
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 0);
  return "saved";
};

const browserTransport = (): ControlTransport => {
  let session: ControlSession | undefined = persistedSession();
  let sessionPromise: Promise<ControlSession> | undefined;
  const exchange = async (): Promise<ControlSession> => {
    const ticket = ticketFromHash();
    if (!ticket) throw new ControlTransportFailure("missing_ticket", "This page has no signed link from Connect, so it cannot start. Open it again from the Connect app.");
    return request<ControlSession>("/v1/ui/session", {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}`, "content-type": "application/json" },
      body: "{}",
    }, REQUEST_TIMEOUT_MS);
  };
  const ensureSession = async (): Promise<ControlSession> => {
    if (session) return session;
    sessionPromise ??= exchange().then((value) => { session = value; persistSession(value); return value; }).finally(() => { sessionPromise = undefined; });
    return sessionPromise;
  };
  const call = async <T>(envelope: ProductControlEnvelope): Promise<T> => {
    const active = await ensureSession();
    try {
      return await request<T>("/v1/ui/action", {
        method: "POST",
        headers: { authorization: `Bearer ${active.token}`, "content-type": "application/json" },
        body: JSON.stringify(envelope),
      }, envelope.operation === "query" ? REQUEST_TIMEOUT_MS : LONG_REQUEST_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof ControlTransportFailure && error.code === "invalid_or_expired_session") { session = undefined; clearSession(); }
      throw error;
    }
  };
  return {
    kind: "browser",
    status: () => call<ProductStatus>({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} }),
    action: call,
    prepareSkillImport: async () => { throw new ControlTransportFailure("unsupported_host", "Only the Connect app can import a Skill folder. Open the Connect app on this Mac and import it there."); },
    exportUsage: async (name, body, mediaType) => browserDownload(name, body, mediaType),
    openAuthorization: async (url) => {
      const opened = window.open(url, "_blank", "noopener,noreferrer");
      return opened !== null;
    },
  };
};

type TauriInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
const tauriInvoke = (): TauriInvoke | undefined => {
  const candidate = (window as Window & { __TAURI__?: { core?: { invoke?: TauriInvoke } } }).__TAURI__?.core?.invoke;
  return typeof candidate === "function" ? candidate : undefined;
};

const tauriTransport = (): ControlTransport => {
  const invoke = tauriInvoke();
  if (!invoke) throw new ControlTransportFailure("unsupported_host", "The desktop control bridge is unavailable.");
  const call = async <T>(envelope: ProductControlEnvelope): Promise<T> => {
    let timer: number | undefined;
    try { return await Promise.race([invoke("connect_control", { envelope }), new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new ControlTransportFailure("timeout", "Connect took too long to answer. Try again in a moment. If it happens again, restart Connect.")), envelope.operation === "query" ? REQUEST_TIMEOUT_MS : LONG_REQUEST_TIMEOUT_MS); })]) as T; }
    catch (error) {
      if (error instanceof ControlTransportFailure) throw error;
      if (typeof error === "string" && error.startsWith("room_wake_refused: ")) throw new ControlTransportFailure("room_wake_refused", error.slice("room_wake_refused: ".length));
      /* Connect answered with a refusal code, such as an action this build does not know; only a call that got no answer is "not answering". */
      if (typeof error === "string" && DAEMON_CODE.test(error)) throw new ControlTransportFailure(error, refused(error));
      if (error === "connectd refused that request") throw new ControlTransportFailure("refused", refused(error));
      throw new ControlTransportFailure("unreachable", "Connect is not answering, so nothing was changed. Check that Connect is open on this Mac, then try again.");
    }
    finally { if (timer !== undefined) window.clearTimeout(timer); }
  };
  return {
    kind: "tauri",
    status: () => call<ProductStatus>({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} }),
    action: call,
    prepareSkillImport: async () => {
      let timer: number | undefined;
      try {
        return await Promise.race([
          invoke("connect_skill_import"),
          new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new ControlTransportFailure("timeout", "Connect took too long to read that Skill folder. Try again with a smaller folder.")), LONG_REQUEST_TIMEOUT_MS); }),
        ]);
      } catch (error) {
        if (error instanceof ControlTransportFailure) throw error;
        const message = typeof error === "string" && error.length > 0 ? error : "Connect could not read that Skill folder. Choose a folder with a SKILL.md file in it, then try again.";
        throw new ControlTransportFailure("skill_import_failed", message);
      } finally { if (timer !== undefined) window.clearTimeout(timer); }
    },
    exportUsage: async (name, body, mediaType) => {
      try {
        const result = await invoke("connect_usage_export", { name, body, mediaType });
        if (result === "saved" || result === "cancelled") return result;
        throw new Error("invalid usage export result");
      }
      catch (error) {
        const message = typeof error === "string" && error.length > 0 ? error : "Connect could not save the export. Try again. If it happens again, restart Connect.";
        throw new ControlTransportFailure("usage_export_failed", message);
      }
    },
    openAuthorization: async (url) => {
      try { await invoke("connect_open_authorization", { url }); return true; }
      catch { throw new ControlTransportFailure("browser_open_failed", "Connect could not open your browser. Check that a default browser is set in System Settings, then try again."); }
    },
    service: {
      diagnose: async () => {
        const value = await invoke("connect_service_state") as { cause?: unknown };
        if (typeof value?.cause !== "string") throw new Error("invalid service diagnosis");
        return value.cause;
      },
      start: async () => { await invoke("connect_lifecycle", { action: "start" }); },
      // A service that runs but does not answer still holds its data, so Start alone refuses it.
      restart: async () => { await invoke("connect_lifecycle", { action: "stop" }); await invoke("connect_lifecycle", { action: "start" }); },
      openLog: async () => {
        try { await invoke("connect_open_log"); }
        catch (error) { throw new Error(typeof error === "string" && error.length > 0 ? error : "Console could not open the log."); }
      },
      relaunch: async () => { await invoke("connect_relaunch"); },
    },
  };
};

export const createControlTransport = (): ControlTransport => tauriInvoke() ? tauriTransport() : browserTransport();
export { ControlTransportFailure };
