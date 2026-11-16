import { randomBytes } from "node:crypto";

export type SurfaceSessionV1 = Readonly<{ surfaceSessionId: string; generation: number }>;
export type SurfaceCallerV1 =
  | Readonly<{
      readonly kind: "browser-local-user";
      readonly surfaceSessionId: string;
      readonly generation: number;
      /** Trusted host identity; never decoded from the public envelope. */
      readonly identity: string;
    }>
  | Readonly<{
      readonly kind: "local-control";
      /** Supplied only by a future authenticated attachment route. */
      readonly identity?: string;
      /** The Connect window names itself on each request. Other callers on the socket name no surface. */
      readonly surface?: "desktop-window";
      /** Set only when the request carried the key of the window seat. Only this caller answers approvals. */
      readonly window?: true;
    }>;
export type SurfacePresentationActionV1 =
  | Readonly<{ kind: "presentation_share_surface"; surfaceSessionId: string; generation: number; permittedActionIds: readonly string[]; expiresInMs: number }>
  | Readonly<{ kind: "presentation_revoke_surface"; surfaceSessionId: string; generation: number }>
  | Readonly<{ kind: "presentation_reveal"; surfaceSessionId: string; generation: number; grant: string; viewId: string }>
  | Readonly<{ kind: "presentation_receive"; surfaceSessionId: string; generation: number }>;

export type SurfacePresentationResultV1 = Readonly<{
  schema: "PresentationResultV1";
  status: "shared" | "revoked" | "queued" | "applied" | "no_pending" | "stale_target" | "unsupported_target" | "no_target_surface" | "unauthorized";
  surfaceSessionId?: string;
  generation?: number;
  grant?: string;
  expiresAt?: string;
  permittedActionIds?: readonly string[];
  viewId?: string;
}>;

const views = new Set(["model", "tool", "packages", "mcp-app", "agents", "workbench", "toolkits"]);
const actions = new Set(["presentation.reveal"]);
const minimumExpiryMs = 60_000;
const maximumExpiryMs = 15 * 60_000;
const heldPerSession = 16;

type Session = {
  readonly session: SurfaceSessionV1;
  readonly grants: Map<string, { readonly identity: string; readonly permittedActionIds: readonly string[]; readonly expiresAt: number }>;
  readonly pending: SurfacePresentationActionV1[];
};

export interface SurfaceSessionAuthority {
  register(): SurfaceSessionV1;
  close(surfaceSessionId: string): void;
  present(action: SurfacePresentationActionV1, caller: SurfaceCallerV1): Promise<SurfacePresentationResultV1>;
}

const result = (status: SurfacePresentationResultV1["status"], session?: SurfaceSessionV1): SurfacePresentationResultV1 => {
  return { schema: "PresentationResultV1", status, surfaceSessionId: session?.surfaceSessionId, generation: session?.generation };
};

export const createSurfaceSessionAuthority = (currentView: () => Promise<string | undefined>): SurfaceSessionAuthority => {
  const sessions = new Map<string, Session>();

  const find = (id: string, generation: number): Session | undefined => {
    const session = sessions.get(id);
    return session?.session.generation === generation ? session : undefined;
  };
  const target = (action: SurfacePresentationActionV1): SurfaceSessionV1 => ({ surfaceSessionId: action.surfaceSessionId, generation: action.generation });
  const localTarget = (caller: SurfaceCallerV1, action: SurfacePresentationActionV1): Session | undefined => caller.kind === "browser-local-user" && caller.surfaceSessionId === action.surfaceSessionId && caller.generation === action.generation ? find(action.surfaceSessionId, action.generation) : undefined;

  const present = async (action: SurfacePresentationActionV1, caller: SurfaceCallerV1): Promise<SurfacePresentationResultV1> => {
    const session = find(action.surfaceSessionId, action.generation);
    if (session === undefined) return result("stale_target", target(action));
    if (action.kind === "presentation_share_surface") {
      if (caller.kind !== "browser-local-user" || localTarget(caller, action) === undefined) return result("unauthorized", session.session);
      if (!Number.isSafeInteger(action.expiresInMs) || action.expiresInMs < minimumExpiryMs || action.expiresInMs > maximumExpiryMs || action.permittedActionIds.length === 0 || action.permittedActionIds.some((id) => !actions.has(id))) return result("unsupported_target", session.session);
      const grant = randomBytes(32).toString("base64url");
      const expiresAt = Date.now() + action.expiresInMs;
      for (const [held, value] of session.grants) if (value.expiresAt <= Date.now()) session.grants.delete(held);
      const oldest = session.grants.keys().next();
      if (session.grants.size >= heldPerSession && oldest.done !== true) session.grants.delete(oldest.value);
      session.grants.set(grant, { identity: caller.identity, permittedActionIds: [...action.permittedActionIds], expiresAt });
      return { ...result("shared", session.session), grant, expiresAt: new Date(expiresAt).toISOString(), permittedActionIds: action.permittedActionIds };
    }
    if (action.kind === "presentation_revoke_surface") {
      if (caller.kind !== "browser-local-user" || localTarget(caller, action) === undefined) return result("unauthorized", session.session);
      session.grants.clear();
      session.pending.length = 0;
      return result("revoked", session.session);
    }
    if (action.kind === "presentation_receive") {
      if (caller.kind !== "browser-local-user" || localTarget(caller, action) === undefined) return result("unauthorized", session.session);
      while (session.pending.length > 0) {
        const pending = session.pending.shift();
        if (pending?.kind === "presentation_reveal") {
          if ((await currentView()) !== pending.viewId) return result("stale_target", session.session);
          return { ...result("applied", session.session), viewId: pending.viewId };
        }
      }
      return result("no_pending", session.session);
    }
    if (!views.has(action.viewId)) return result("unsupported_target", session.session);
    const grant = session.grants.get(action.grant);
    if (caller.kind !== "local-control" || caller.identity === undefined || grant === undefined || grant.identity !== caller.identity || grant.expiresAt <= Date.now() || !grant.permittedActionIds.includes("presentation.reveal")) return result("unauthorized", session.session);
    if ((await currentView()) !== action.viewId) return result("stale_target", session.session);
    if (session.pending.length >= heldPerSession) session.pending.shift();
    session.pending.push(action);
    return result("queued", session.session);
  };

  return {
    register: (): SurfaceSessionV1 => {
      const session = { surfaceSessionId: randomBytes(16).toString("base64url"), generation: 1 };
      sessions.set(session.surfaceSessionId, { session, grants: new Map(), pending: [] });
      return session;
    },
    close: (surfaceSessionId: string): void => { sessions.delete(surfaceSessionId); },
    present,
  };
};
