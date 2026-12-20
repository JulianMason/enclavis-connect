import { randomBytes } from "node:crypto";
import { sendOutbound, type OutboundRequest, type OutboundResponse } from "./http-request.js";

/*
 * The handle, egress and redaction rules are ported from Executor
 * (packages/sdk/src/implementation/credential-handles.ts and packages/apps/src/contracts/provider.ts).
 * MIT License. Copyright (c) 2026 Rhys Sullivan.
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction,
 * subject to the conditions of the MIT License; the above copyright notice and this permission
 * notice shall be included in all copies or substantial portions of the Software.
 *
 * Package code and code mode programs never hold a sealed secret. They hold a
 * stand in (a handle) minted here per run, and every call that carries one goes
 * out through `send`, which puts the real value in only for a declared host,
 * over HTTPS (or HTTP to this computer), in an allowed place. What comes back
 * has the value, and its common encodings, replaced by the handle again.
 */

export type FieldExposure = "plain" | "sealed";

const plainFields = new Set(["region", "account", "account_id", "accountid", "workspace", "workspace_id", "tenant", "tenant_id", "org", "org_id", "organization", "project", "project_id", "site", "domain", "base_url", "endpoint", "username", "user", "email"]);
const secretWords = /token|key|password|passwd|secret|credential|auth|cookie|session|private|bearer|signature|pin/i;
/**
 * The provider's declaration decides first, as Executor's does: a declared plain field is plain and every
 * other field is sealed. With no declaration, a field that looks secret is sealed, and so is one this build does not know.
 */
export const fieldExposure = (name: string, declaredPlain?: readonly string[]): FieldExposure =>
  declaredPlain !== undefined ? declaredPlain.includes(name) ? "plain" : "sealed" : !secretWords.test(name) && plainFields.has(name.toLowerCase()) ? "plain" : "sealed";

/** Where a handle may be placed in a request. A header or query value, or a top level JSON body field. */
export interface CredentialPlacement { readonly in: "header" | "query" | "body"; readonly name: string }
const defaultPlacements: readonly CredentialPlacement[] = [{ in: "header", name: "authorization" }, { in: "header", name: "x-api-key" }];

export interface CredentialHandleBinding {
  readonly runId: string;
  readonly connectionId: string;
  readonly generation: number;
  readonly field: string;
  /** Capped to one hour from minting. */
  readonly expiresAtMs?: number;
}

/** One outbound call. Hosts are `URL.host` values; `*.example.com` matches exactly one more label. */
export interface EgressScope {
  readonly signal?: AbortSignal;
  /** Last synchronous admission, after all lookups and before any bytes can leave. */
  readonly beforeSend?: () => void;
  readonly withdrawn?: (() => boolean) | undefined;
  readonly runId: string;
  readonly connectionId: string;
  readonly generation: number;
  readonly hosts: readonly string[];
  readonly placements?: readonly CredentialPlacement[];
  /** Parts of a sealed value that are secret on their own, hidden in the answer as the whole value is. */
  readonly parts?: ((value: string) => readonly string[]) | undefined;
  /** Code mode reads only in this build; writes wait for the approval gate. */
  readonly readOnly?: boolean;
  /** The sentence a refused write gets, when the caller is not code mode. */
  readonly readOnlyReason?: string;
  readonly budgetMs?: number;
}
export interface EgressRequest { readonly method: string; readonly url: string; readonly headers?: Readonly<Record<string, string>>; readonly body?: string }
export type EgressRefusalCode = "credential_method" | "credential_unknown" | "credential_expired" | "credential_run" | "credential_transport" | "credential_host" | "credential_placement" | "credential_unavailable" | "egress_failed";
export type EgressAnswer =
  | { readonly ok: true; readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string }
  | { readonly ok: false; readonly code: EgressRefusalCode; readonly message: string };

export interface CredentialEgress {
  /** `read` is asked for the value only at send time, so a rotation or switch off is honoured. */
  mint(binding: CredentialHandleBinding, read: () => Promise<string | undefined>): string;
  send(scope: EgressScope, request: EgressRequest): Promise<EgressAnswer>;
  /** A finished run's handles expire at once. */
  end(runId: string): void;
}

const handleLifetimeMs = 60 * 60 * 1000;
export const credentialBodyLimit = 1024 * 1024;
const handlePattern = /exsec2_[0-9a-f]{64}_/g;
const methods = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]);
const readMethods = new Set(["GET", "HEAD"]);
const loopback = new Set(["127.0.0.1", "[::1]", "localhost"]);
const shortestRedacted = 8;

/** The value as it may come back: raw, JSON escaped, URL and form encoded, and base64 at any byte alignment. */
const encodedForms = (value: string): readonly string[] => {
  const bytes = Buffer.from(value, "utf8");
  const forms = new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2)]);
  for (const shift of [0, 1, 2]) {
    const whole = shift + bytes.length;
    const tail = whole % 3;
    const shifted = Buffer.concat([Buffer.alloc(shift), bytes]);
    for (const alphabet of ["base64", "base64url"] as const) forms.add(shifted.toString(alphabet).slice([0, 2, 3][shift], Math.floor(whole / 3) * 4 + [0, 1, 2][tail]));
  }
  return [...forms].filter((form) => form.length >= shortestRedacted);
};

/** Replaces every encoded form of every value, longest first, with its stand in. */
export const redactValues = (text: string, pairs: readonly { readonly value: string; readonly replacement: string }[]): string => {
  const forms = pairs.flatMap(({ value, replacement }) => encodedForms(value).map((form) => [form, replacement] as const)).sort((left, right) => right[0].length - left[0].length);
  return forms.reduce((current, [form, replacement]) => current.split(form).join(replacement), text);
};

const hostMatches = (declared: string, host: string): boolean => {
  if (!declared.startsWith("*.")) return declared === host;
  const rest = declared.slice(1);
  return host.endsWith(rest) && host.length > rest.length && !host.slice(0, -rest.length).includes(".");
};

interface HandleEntry extends CredentialHandleBinding { readonly expiresAtMs: number; readonly read: () => Promise<string | undefined> }

export const createCredentialEgress = (now: () => number = Date.now, send: (request: OutboundRequest) => Promise<OutboundResponse> = sendOutbound): CredentialEgress => {
  const handles = new Map<string, HandleEntry>();
  const sweep = (): void => { for (const [handle, entry] of handles) if (entry.expiresAtMs + handleLifetimeMs < now()) handles.delete(handle); };
  const refused = (code: EgressRefusalCode, message: string): EgressAnswer => ({ ok: false, code, message });
  return {
    mint: (binding, read) => {
      sweep();
      const handle = `exsec2_${randomBytes(32).toString("hex")}_`;
      handles.set(handle, { ...binding, expiresAtMs: Math.min(binding.expiresAtMs ?? Infinity, now() + handleLifetimeMs), read });
      return handle;
    },
    end: (runId) => {
      const at = now();
      for (const [handle, entry] of handles) if (entry.runId === runId && entry.expiresAtMs > at) handles.set(handle, { ...entry, expiresAtMs: at });
    },
    send: async (scope, request) => {
      const method = request.method.toUpperCase();
      if (method === "TRACE") return refused("credential_method", "Connect does not send TRACE requests.");
      if (!methods.has(method)) return refused("credential_method", `Connect does not send ${method} requests.`);
      if (scope.readOnly === true && !readMethods.has(method)) return refused("credential_method", scope.readOnlyReason ?? "Code mode only reads through a connection in this build, with GET or HEAD. Use the connection's tools to change something.");
      let url: URL;
      try { url = new URL(request.url); } catch { return refused("credential_host", "The address is not a URL."); }
      const headers = { ...request.headers };
      const found = new Set([request.url, ...Object.keys(headers), ...Object.values(headers), request.body ?? ""].flatMap((text) => text.match(handlePattern) ?? []));
      // Basic auth carries the handle inside base64, so it is opened, swapped and closed again.
      const basic = new Set<string>();
      for (const [name, value] of Object.entries(headers)) {
        const inside = /^basic /i.test(value) ? Buffer.from(value.slice(6), "base64").toString("utf8") : "";
        const handlesInside = inside.match(handlePattern) ?? [];
        if (handlesInside.length === 0) continue;
        for (const handle of handlesInside) found.add(handle);
        headers[name] = `${value.slice(0, 6)}${inside}`;
        basic.add(name);
      }
      const values = new Map<string, string>();
      for (const handle of found) {
        const entry = handles.get(handle);
        if (entry === undefined) return refused("credential_unknown", "Connect does not know this stand in for a sealed key.");
        if (entry.expiresAtMs <= now()) return refused("credential_expired", "This stand in for a sealed key has expired.");
        if (entry.runId !== scope.runId || entry.connectionId !== scope.connectionId || entry.generation !== scope.generation) return refused("credential_run", "This stand in for a sealed key belongs to another run or connection.");
      }
      const secure = url.protocol === "https:" || (url.protocol === "http:" && loopback.has(url.hostname));
      if (!secure) return refused("credential_transport", "Connect sends a request through a connection only over HTTPS, or plain HTTP to this computer.");
      if (!scope.hosts.some((declared) => hostMatches(declared, url.host))) return refused("credential_host", `${url.host} is not on the list of addresses this call may reach.`);
      const placements = scope.placements ?? defaultPlacements;
      const placed = (where: CredentialPlacement["in"], name: string): boolean => placements.some((placement) => placement.in === where && placement.name === name.toLowerCase());
      const carries = (text: string): boolean => found.size > 0 && [...found].some((handle) => text.includes(handle));
      const placementRefusal = refused("credential_placement", `A sealed key may only go in ${placements.map((placement) => `the ${placement.name} ${placement.in === "body" ? "body field" : placement.in}`).join(" or ")}.`);
      if (carries(`${url.username}${url.password}${url.pathname}${url.hash}`) || Object.keys(headers).some(carries) || [...url.searchParams.keys()].some(carries)) return placementRefusal;
      if (Object.entries(headers).some(([name, value]) => carries(value) && !placed("header", name))) return placementRefusal;
      if ([...url.searchParams].some(([name, value]) => carries(value) && !placed("query", name))) return placementRefusal;
      let body = request.body;
      if (body !== undefined && carries(body)) {
        let parsed: unknown;
        try { parsed = JSON.parse(body); } catch { return placementRefusal; }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return placementRefusal;
        const fields = Object.entries(parsed);
        if (fields.some(([name, value]) => typeof value !== "string" ? carries(JSON.stringify(value)) : carries(value) && !placed("body", name))) return placementRefusal;
      }
      for (const handle of found) {
        scope.signal?.throwIfAborted();
        const value = await handles.get(handle)?.read();
        if (value === undefined || value.length === 0) return refused("credential_unavailable", "The sealed key could not be read, so Connect did not send this request.");
        values.set(handle, value);
      }
      const swap = (text: string): string => [...values].reduce((current, [handle, value]) => current.split(handle).join(value), text);
      const swapJson = (text: string): string => [...values].reduce((current, [handle, value]) => current.split(handle).join(JSON.stringify(value).slice(1, -1)), text);
      const sentHeaders = Object.fromEntries(Object.entries(headers).map(([name, value]) => {
        const swapped = swap(value);
        return [name, basic.has(name) ? `${value.slice(0, 6)}${Buffer.from(swapped.slice(6), "utf8").toString("base64")}` : swapped];
      }));
      for (const [name, value] of [...url.searchParams]) if (carries(value)) url.searchParams.set(name, swap(value));
      if (body !== undefined && carries(body)) body = swapJson(body);
      const pairs = [...values].flatMap(([handle, value]) => [value, ...scope.parts?.(value) ?? []].map((each) => ({ value: each, replacement: handle })));
      const scrub = (text: string): string => redactValues(text, pairs);
      // Stop can arrive while a key is being read. Once sent, wait for the actual receipt.
      scope.signal?.throwIfAborted();
      scope.beforeSend?.();
      try {
        const budget = Math.max(1_000, Math.min(scope.budgetMs ?? 300_000, 300_000));
        const answer = await send({ withdrawn: scope.withdrawn, url: url.href, method: method as OutboundRequest["method"], headers: sentHeaders, ...(body === undefined ? {} : { body }), timeoutMs: budget, overallTimeoutMs: budget, maximumBytes: credentialBodyLimit });
        return { ok: true, status: answer.status, headers: Object.fromEntries(Object.entries(answer.headers).map(([name, value]) => [name, scrub(value)])), body: scrub(answer.body) };
      } catch (error) {
        return refused("egress_failed", scrub(error instanceof Error ? error.message : String(error)).slice(0, 1_024));
      }
    },
  };
};
