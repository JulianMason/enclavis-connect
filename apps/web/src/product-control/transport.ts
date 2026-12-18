import { confirmAgain, ON_HOST_ONLY, refused } from "./plain";
import type { ControlSession, ControlTransport, ProductControlEnvelope, ProductControlError, ProductControlOperation, ProductStatus } from "./types";
import { MAC, THIS_MAC } from "../data/platform";

const MAX_RESPONSE_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const LONG_REQUEST_TIMEOUT_MS = 420_000;
const TICKET = /^[A-Za-z0-9_-]{43}$/;
const SESSION_KEY = "enclavis-connect-session";
const SURFACE_KEY = "enclavis-connect-surface";
/** The shape of a refusal code connectd answers with, which the desktop bridge passes on as is. Bridge faults are sentences. */
const DAEMON_CODE = /^[a-z][a-z0-9_]*$/;
/* Refusals whose message Connect wrote for the person, passed through as they are. */
const SAYS_WHY = /^(trust_refused|room_wake_refused|built_tool_changed|schedule_changed|event_hook_changed|connection_changed|trial_refused|run_refused|built_tool_data_refused|screen_refused|token_refused|command_link_refused|sign_in_ended|sign_in_refused|hosted_refused|reach_refused): /;
/* The desktop bridge could not open the socket (no such file, connection refused), so the request never left this window. */
const NOT_SENT = /\(os error (2|61)\)$|^invalid Product Control envelope$|^unsupported connectd command path$|^Connect could not reach its window\.$/;
const CHANGES: readonly ProductControlOperation[] = ["commit", "resume"];
const ANSWERED = "connect-answered-again";
const PROOF = "connect-browser-proof";

class ControlTransportFailure extends Error {
  readonly code: string;
  readonly status?: number;
  /** A change went to Connect and got no answer, so it may have run. */
  readonly mayHaveRun: boolean;
  /** For a setup change a browser tab was refused: what would let it, a fresh link or Approve in the app. */
  readonly proof?: "link" | "ask";

  constructor(code: string, message: string, status?: number, mayHaveRun = false, proof?: "link" | "ask") {
    super(message);
    this.name = "ControlTransportFailure";
    this.code = code;
    this.status = status;
    this.mayHaveRun = mayHaveRun;
    this.proof = proof;
  }
}

/** The words for a call that got no answer. Only a change that never left this window surely changed nothing. */
const noAnswerWords = (operation: ProductControlOperation, sent: boolean): string =>
  !CHANGES.includes(operation) ? "Connect is not answering. Try again in a moment."
    : sent ? "Connect did not answer, so it is not known if the change ran. When Connect answers again, this window shows what is true now."
      : `Connect is not answering, so nothing was changed. Check that Connect is open on ${THIS_MAC}, then try again.`;

export const mayHaveRun = (error: unknown): boolean => error instanceof ControlTransportFailure && error.mayHaveRun;

/** Calls `then` once Connect answers again after a change that got no answer. Returns the way to stop listening. */
export const onAnsweredAgain = (then: () => unknown): (() => void) => {
  const heard = () => void then();
  window.addEventListener(ANSWERED, heard);
  return () => window.removeEventListener(ANSWERED, heard);
};

/** A setup change this tab was refused, and how to answer: settle(true) once the app approved it, so the change is sent again. */
export type BrowserProofAsk = { readonly proof: "link" | "ask"; readonly settle: (approved: boolean) => void };

/** Hears each setup change this tab is refused. A listener that takes the ask calls preventDefault and later settle. */
export const onBrowserProof = (heard: (event: CustomEvent<BrowserProofAsk>) => void): (() => void) => {
  const listener = (event: Event) => heard(event as CustomEvent<BrowserProofAsk>);
  window.addEventListener(PROOF, listener);
  return () => window.removeEventListener(PROOF, listener);
};

/** Says the refusal to the page and waits for its answer. With no one to take it, the answer is no. */
const askForProof = (proof: "link" | "ask"): Promise<boolean> => new Promise((settle) => {
  if (window.dispatchEvent(new CustomEvent<BrowserProofAsk>(PROOF, { cancelable: true, detail: { proof, settle } }))) settle(false);
});

/* One wait for the whole window: it reads the status on a beat until Connect answers, then tells every screen to read again. */
let asking: Promise<void> | undefined;
const askUntilAnswered = (status: () => Promise<unknown>): void => {
  asking ??= (async () => {
    for (;;) {
      await new Promise((done) => window.setTimeout(done, 2_000));
      try { await status(); break; } catch (error) {
        if (error instanceof ControlTransportFailure && ["missing_ticket", "invalid_or_expired_ticket", "invalid_or_expired_session"].includes(error.code)) break;
      }
    }
    asking = undefined;
    window.dispatchEvent(new Event(ANSWERED));
  })();
};

const unanswered = (code: "timeout" | "unreachable", operation: ProductControlOperation, sent: boolean): ControlTransportFailure =>
  new ControlTransportFailure(code, noAnswerWords(operation, sent), undefined, sent && CHANGES.includes(operation));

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
    const said = value as { readonly message?: unknown; readonly proof?: unknown };
    const proof = code === "connect_window_required" && (said.proof === "link" || said.proof === "ask") ? said.proof : undefined;
    throw new ControlTransportFailure(code, code === "invalid_or_expired_session" || code === "invalid_or_expired_ticket"
      ? "This Connect link or session has expired. Run enclavis-connect link and open the new address."
      : SAYS_WHY.test(`${code}: `) && typeof said.message === "string" ? said.message : refused(proof === undefined ? code : `${code}_${proof}`), response.status, false, proof);
  }
  return value as T;
};

const request = async <T>(url: string, init: RequestInit, timeoutMs: number, operation: ProductControlOperation): Promise<T> => {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await readJson<T>(await fetch(url, { ...init, signal: controller.signal }));
  } catch (error) {
    if (error instanceof ControlTransportFailure) throw error;
    /* A page cannot tell a request that never left from one whose answer was lost, so it says neither. */
    throw unanswered(error instanceof DOMException && error.name === "AbortError" ? "timeout" : "unreachable", operation, true);
  } finally {
    window.clearTimeout(timer);
  }
};

/* The window's one time link carries #ticket=, and a pairing link for another device carries #pair=. Either is read once. */
const fromHash = (name: "ticket" | "pair"): string | undefined => {
  const hash = window.location.hash;
  if (!hash.startsWith(`#${name}=`)) return undefined;
  window.history.replaceState(window.history.state, document.title, `${window.location.pathname}${window.location.search}`);
  try { return decodeURIComponent(hash.slice(name.length + 2)); } catch { return ""; }
};

const persistedSession = (): ControlSession | undefined => {
  try {
    const token = sessionStorage.getItem(SESSION_KEY);
    const surface = JSON.parse(sessionStorage.getItem(SURFACE_KEY) ?? "null") as Partial<ControlSession> | null;
    const generation = surface?.generation;
    if (!token || !surface || surface.schema !== "BrowserSessionV1" || typeof surface.expiresInMs !== "number" || typeof surface.surfaceSessionId !== "string" || typeof generation !== "number" || !Number.isSafeInteger(generation)) return undefined;
    return { schema: "BrowserSessionV1", token, expiresInMs: surface.expiresInMs, surfaceSessionId: surface.surfaceSessionId, generation, ...surface.lan === true ? { lan: true } : {} };
  } catch { return undefined; }
};

const persistSession = (session: ControlSession): void => {
  sessionStorage.setItem(SESSION_KEY, session.token);
  sessionStorage.setItem(SURFACE_KEY, JSON.stringify({ schema: session.schema, expiresInMs: session.expiresInMs, surfaceSessionId: session.surfaceSessionId, generation: session.generation, lan: session.lan }));
};

const clearSession = (): void => {
  try {
    sessionStorage.removeItem(SESSION_KEY);
    sessionStorage.removeItem(SURFACE_KEY);
  } catch { /* Storage-restricted tabs can still exchange a one-use link. */ }
};

const browserDownload = (name: string, body: Blob): "saved" => {
  const href = URL.createObjectURL(body);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 0);
  return "saved";
};

// One page holds one session. Its signed link works once, so every transport in the page shares the one exchange.
let session: ControlSession | undefined;
let sessionPromise: Promise<ControlSession> | undefined;
// A second link pasted into this tab changes only the fragment. Start a new page, never
// carry a pending command or a previous tab's permission into the new session.
if (typeof window !== "undefined") window.addEventListener("hashchange", () => {
  if (window.location.hash.startsWith("#ticket=")) window.location.reload();
});
/** True once Connect said this page came in through the local network. Known from the first status read on. */
export const onLan = (): boolean => session?.lan === true;

const browserTransport = (): ControlTransport => {
  if (!sessionPromise && !session && !window.location.hash.startsWith("#ticket=")) session = persistedSession();
  const open = (ticket?: string) => request<ControlSession>("/v1/ui/session", {
    method: "POST",
    headers: { ...ticket === undefined ? {} : { authorization: `Bearer ${ticket}` }, "content-type": "application/json" },
    body: "{}",
  }, REQUEST_TIMEOUT_MS, "query");
  const pair = (code: string) => request("/v1/lan/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) }, REQUEST_TIMEOUT_MS, "query");
  const exchange = async (): Promise<ControlSession> => {
    const ticket = fromHash("ticket");
    if (ticket !== undefined) {
      clearSession();
      if (!TICKET.test(ticket)) throw new ControlTransportFailure("invalid_or_expired_ticket", "This link is incomplete. Run enclavis-connect link and open the new address.");
      return open(ticket);
    }
    /* Only the dashboard on the local network is served over https. A paired device opens with its own cookie, and a new one pairs first. */
    if (window.location.protocol !== "https:") throw new ControlTransportFailure("missing_ticket", "Run enclavis-connect link and open the new address to reconnect this tab.");
    try { return await open(); }
    catch (error) {
      if (!(error instanceof ControlTransportFailure && error.code === "pairing_required")) throw error;
      const typed = fromHash("pair") ?? window.prompt("First check that the certificate fingerprint this browser shows matches the one in the Connect window. If it does not, stop. If it does, type the pairing code from the Connect window.");
      if (!typed) throw error;
      await pair(typed);
      return open();
    }
  };
  const ensureSession = async (): Promise<ControlSession> => {
    if (session) return session;
    sessionPromise ??= exchange().then((value) => {
      try { persistSession(value); } catch { clearSession(); }
      session = value;
      return value;
    }).finally(() => { sessionPromise = undefined; });
    return sessionPromise;
  };
  const call = async <T>(envelope: ProductControlEnvelope, again = false): Promise<T> => {
    const active = await ensureSession();
    try {
      return await request<T>("/v1/ui/action", {
        method: "POST",
        headers: { authorization: `Bearer ${active.token}`, "content-type": "application/json" },
        body: JSON.stringify(envelope),
      }, envelope.operation === "query" ? REQUEST_TIMEOUT_MS : LONG_REQUEST_TIMEOUT_MS, envelope.operation);
    } catch (error) {
      if (error instanceof ControlTransportFailure && error.code === "invalid_or_expired_session" && active === session) { session = undefined; clearSession(); }
      if (error instanceof ControlTransportFailure && error.code === "connect_local_only" && envelope.operation === "query") throw new ControlTransportFailure(error.code, ON_HOST_ONLY, error.status);
      if (mayHaveRun(error)) askUntilAnswered(status);
      /* A setup change this tab was refused: the page offers the link or Approve in the app, and an Approve sends the same change once more. */
      if (error instanceof ControlTransportFailure && error.proof !== undefined && !again && await askForProof(error.proof) && active === session) return call<T>(envelope, true);
      throw error;
    }
  };
  const status = () => call<ProductStatus>({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} });
  return {
    kind: "browser",
    status,
    action: call,
    prepareSkillImport: async () => { throw new ControlTransportFailure("unsupported_host", `Only the Connect app can import a Skill folder. Open the Connect app on ${THIS_MAC} and import it there.`); },
    exportUsage: async (name, body, mediaType) => browserDownload(name, new Blob([body], { type: mediaType })),
    openAuthorization: async (url) => {
      const opened = window.open(url, "_blank", "noopener,noreferrer");
      return opened !== null;
    },
    shareUsage: async (share) => {
      if (share.action === "save") browserDownload(share.name, share.png);
      else if (share.action === "copy") await navigator.clipboard.write([new ClipboardItem({ "image/png": share.png })]);
      else window.open(share.url, "_blank", "noopener,noreferrer");
    },
  };
};

type TauriInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
export const tauriInvoke = (): TauriInvoke | undefined => {
  const candidate = (window as Window & { __TAURI__?: { core?: { invoke?: TauriInvoke } } }).__TAURI__?.core?.invoke;
  return typeof candidate === "function" ? candidate : undefined;
};

/* The last control pressed, whatever its kind; the desktop shell checks a yes against a real press there, and names it when macOS did not confirm.
   A mouse press counts at pointerup, the moment the shell sees it and before a select or menu acts on it; a key press counts at its click. */
let pressed: { at: { x: number; y: number; width: number; height: number }; name: string } | undefined;
const press = (event: Event) => {
  if (event.type === "click" && (event as MouseEvent).detail > 0) return;
  const control = event.target instanceof Element ? event.target.closest("button, a, input, select, label, summary, [role]") ?? event.target : undefined;
  const box = control?.getBoundingClientRect();
  pressed = control && box && { at: { x: box.x, y: box.y, width: box.width, height: box.height }, name: (control.getAttribute("aria-label") ?? control.textContent ?? "").trim().slice(0, 80) };
};
if (typeof document !== "undefined") { document.addEventListener("pointerup", press, true); document.addEventListener("click", press, true); }

const tauriTransport = (): ControlTransport => {
  const invoke = tauriInvoke();
  if (!invoke) throw new ControlTransportFailure("unsupported_host", "The desktop control bridge is unavailable.");
  const answer = async <T>(envelope: ProductControlEnvelope): Promise<T> => {
    let timer: number | undefined;
    const update = envelope.actionId === "product.update";
    const timeout = update ? 3_610_000 : envelope.operation === "query" ? REQUEST_TIMEOUT_MS : LONG_REQUEST_TIMEOUT_MS;
    const control = CHANGES.includes(envelope.operation) ? pressed : undefined;
    try { return await Promise.race([invoke("connect_control", { envelope, ...(control ? { at: control.at } : {}) }), new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(unanswered("timeout", envelope.operation, true)), timeout); })]) as T; }
    catch (error) {
      if (error instanceof ControlTransportFailure) throw error;
      if (typeof error === "string" && SAYS_WHY.test(error)) { const [code, ...said] = error.split(": "); throw new ControlTransportFailure(code!, said.join(": ")); }
      /* Connect answered with a refusal code, such as an action this build does not know; only a call that got no answer is "not answering". */
      if (error === "approval_needs_touch_id") throw new ControlTransportFailure(error, confirmAgain(control?.name));
      if (typeof error === "string" && DAEMON_CODE.test(error)) throw new ControlTransportFailure(error, refused(error));
      if (error === "connectd refused that request") throw new ControlTransportFailure("refused", refused(error));
      if (error === "connectd command exceeded 1 MiB") throw new ControlTransportFailure("command_too_large", "This is more than Connect takes in one change, which is 1 MiB. Make it smaller, then try again.");
      throw unanswered("unreachable", envelope.operation, !(typeof error === "string" && NOT_SENT.test(error)));
    }
    finally { if (timer !== undefined) window.clearTimeout(timer); }
  };
  const call = async <T>(envelope: ProductControlEnvelope): Promise<T> => {
    try { return await answer<T>(envelope); }
    catch (error) { if (mayHaveRun(error)) askUntilAnswered(status); throw error; }
  };
  const status = () => answer<ProductStatus>({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} });
  return {
    kind: "tauri",
    status,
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
        if (result === "saved") return result;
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
    openApp: async (name) => invoke("connect_open_app", { name }).then(() => true, () => false),
    shareUsage: async (share) => {
      try {
        if (share.action === "open") await invoke("connect_open_share", { url: share.url });
        else await invoke("connect_usage_image", { png: Array.from(new Uint8Array(await share.png.arrayBuffer())), name: share.action === "save" ? share.name : null });
      } catch (error) { throw new ControlTransportFailure("usage_share_failed", typeof error === "string" && error.length > 0 ? error : "Connect could not share that card. Try again."); }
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
      resetPreview: async () => {
        const said = await invoke("connect_reset", { apply: false });
        if (typeof said !== "string") throw new Error("invalid reset preview");
        return said;
      },
      // A failed reset can leave files split between two directories. Start only after a confirmed move.
      reset: async () => {
        try { await invoke("connect_lifecycle", { action: "stop" }); }
        catch { throw new ControlTransportFailure("reset_stop_failed", "Connect could not confirm the service stopped. The reset did not start."); }
        try { await invoke("connect_reset", { apply: true }); }
        catch { throw new ControlTransportFailure("reset_unconfirmed", "Connect could not confirm the reset. Check the data and backup folders before starting the service or resetting again.", undefined, true); }
        try { await invoke("connect_lifecycle", { action: "start" }); }
        catch { throw new ControlTransportFailure("reset_start_failed", "Connect moved your data to a backup but could not confirm the service started. Check the log before starting the service again.", undefined, true); }
      },
      openLog: async () => {
        try { await invoke("connect_open_log"); }
        catch (error) { throw new Error(typeof error === "string" && error.length > 0 ? error : MAC ? "Console could not open the log." : "The log could not be opened."); }
      },
      relaunch: async () => { await invoke("connect_relaunch"); },
      quit: async () => { await invoke("connect_quit"); },
    },
  };
};

export const createControlTransport = (): ControlTransport => tauriInvoke() ? tauriTransport() : browserTransport();
export { ControlTransportFailure };
