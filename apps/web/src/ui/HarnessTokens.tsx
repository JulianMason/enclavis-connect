import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import type { HarnessTokensV1, HarnessTokenV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import type { TrustSettingV1, TrustValueV1 } from "../../../../packages/connect/src/contracts/trust-types";
import { useHolds } from "../product-control/Holds";
import { Confirm } from "./AccountSheets";
import { CopyName } from "./Note";
import { ago, endsIn } from "./RoomWakeRows";
import { Amount } from "./Trust";

const MONTH = 30 * 24 * 3_600_000;
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";
const line = (token: HarnessTokenV1): string =>
  `Made ${ago(token.createdAt)}, ${token.lastUsedAt === null ? "not used yet" : `used ${ago(token.lastUsedAt)}`}${token.expiresAt === null ? "" : `, ends ${endsIn(token.expiresAt)}`}`;

/**
 * A section of a harness's page: named tokens for the connect command and for a
 * harness that reaches Connect's tools from a shell. A token acts as this
 * harness with its Toolkit and Trust settings, never more. It shows once, and
 * ends when you revoke it, when its time runs out, or when you detach the harness.
 * Revoke asks first and has no Undo: a revoke that waited would leave a token
 * someone may have taken working for that time.
 */
export function HarnessTokens({ agentId, name }: { readonly agentId: string; readonly name: string }) {
  const holds = useHolds();
  const [read, setRead] = useState<HarnessTokensV1>();
  /* Null keeps the default name, so the open form needs only Make. */
  const [label, setLabel] = useState<string | null>(null);
  const [made, setMade] = useState<string>();
  const [ending, setEnding] = useState<HarnessTokenV1>();
  const reread = useCallback(() => { void holds?.tokens(agentId).then(setRead, () => setRead(undefined)); }, [holds, agentId]);
  useEffect(reread, [reread]);
  if (holds === null || read === undefined) return null;
  const setting: TrustSettingV1 = { key: "token_lifetime", label: "Token lifetime", kind: "duration", value: null, levels: ["harness"], looser: "longer", min: 60_000, ...(read.cap === null ? {} : { max: read.cap, required: true }) };
  const named = (label ?? `${name} token ${read.tokens.length + 1}`).trim();
  const make = (lifetime: TrustValueV1) => {
    if (named === "") { toast("Name the token first."); return; }
    void holds.changeTokens({ op: "make", agentId, name: named, lifetimeMs: typeof lifetime === "number" ? lifetime : null })
      .then((answer) => { setMade(answer.token); setLabel(null); reread(); }, (error: unknown) => toast(said(error)));
  };
  const link = () => {
    void holds.changeTokens({ op: "link_command", agentId }).then(() => { toast("connect and enclavis-connect are in ~/.local/bin. Open a new shell to use them."); reread(); }, (error: unknown) => toast(said(error)));
  };
  const revoke = (token: HarnessTokenV1) => holds.changeTokens({ op: "revoke", agentId, tokenId: token.tokenId })
    .then(() => { setEnding(undefined); toast(`${token.name} is revoked`); reread(); }, (error: unknown) => toast(said(error)));
  return (
    <section aria-label={`${name} tokens`}>
      <h2>Tokens<span className="grow"></span>{read.command === "not_linked" ? <button type="button" className="btn sm" onClick={link}>Put connect on PATH</button> : null}</h2>
      {made !== undefined ? (
        <div className="made" role="status">
          <p className="k-said">Copy it now; Connect cannot show it again. In a shell: <span className="acct-mono">ENCLAVIS_CONNECT_TOKEN=token connect tools</span></p>
          <div className="note-acts"><CopyName name={made} label="Copy token" className="cta" /><button type="button" className="btn sm" onClick={() => setMade(undefined)}>Done</button></div>
        </div>
      ) : null}
      {made === undefined ? (
        <div className="made" data-find="token-make">
          <div className="field">
            <label htmlFor={`token-name-${agentId}`}>Name</label>
            <input id={`token-name-${agentId}`} value={label ?? named} maxLength={80} spellCheck={false} autoComplete="off" onChange={(event) => setLabel(event.target.value)} />
          </div>
          <Amount setting={setting} value={read.cap ?? MONTH} label="Lasts" said="" act="Make token" onSave={make} quiet />
        </div>
      ) : null}
      {read.tokens.length === 0 ? null : (
        <div className="list">{read.tokens.map((token) => (
          <div key={token.tokenId} className="set" data-find={`token:${token.tokenId}`}>
            <span>{token.name}<small>{line(token)}</small></span>
            <button className="btn sm danger" type="button" aria-label={`Revoke ${token.name}`} onClick={() => setEnding(token)}>Revoke</button>
          </div>
        ))}</div>
      )}
      {ending ? <Confirm title={`Revoke ${ending.name}?`} say={`Anything that uses ${ending.name} stops at once. A revoke cannot be undone; make a new token to give access again.`} act="Revoke" onConfirm={() => revoke(ending)} onClose={() => setEnding(undefined)} /> : null}
    </section>
  );
}
