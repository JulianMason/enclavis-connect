import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import type { HarnessTokensV1, HarnessTokenV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import type { TrustSettingV1, TrustValueV1 } from "../../../../packages/connect/src/contracts/trust-types";
import { useHolds } from "../product-control/Holds";
import { Confirm } from "./AccountSheets";
import { ICONS } from "./icons";
import { CopyName } from "./Note";
import { ago } from "./RoomWakeRows";
import { Amount } from "./Trust";

const MONTH = 30 * 24 * 3_600_000;
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";
const line = (token: HarnessTokenV1): string =>
  `Made ${ago(token.createdAt)}, ${token.lastUsedAt === null ? "not used yet" : `used ${ago(token.lastUsedAt)}`}${token.expiresAt === null ? "" : `, ends ${ago(token.expiresAt)}`}`;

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
  const [making, setMaking] = useState(false);
  const [label, setLabel] = useState("");
  const [made, setMade] = useState<string>();
  const [ending, setEnding] = useState<HarnessTokenV1>();
  const reread = useCallback(() => { void holds?.tokens(agentId).then(setRead, () => setRead(undefined)); }, [holds, agentId]);
  useEffect(reread, [reread]);
  if (holds === null || read === undefined) return null;
  const setting: TrustSettingV1 = { key: "token_lifetime", label: "Token lifetime", kind: "duration", value: null, levels: ["harness"], looser: "longer", min: 60_000, ...(read.cap === null ? {} : { max: read.cap, required: true }) };
  const make = (lifetime: TrustValueV1) => {
    if (label.trim() === "") { toast("Name the token first."); return; }
    void holds.changeTokens({ op: "make", agentId, name: label.trim(), lifetimeMs: typeof lifetime === "number" ? lifetime : null })
      .then((answer) => { setMade(answer.token); setMaking(false); setLabel(""); reread(); }, (error: unknown) => toast(said(error)));
  };
  const link = () => {
    void holds.changeTokens({ op: "link_command", agentId }).then(() => { toast("connect is in ~/.local/bin. Open a new shell to use it."); reread(); }, (error: unknown) => toast(said(error)));
  };
  const revoke = (token: HarnessTokenV1) => holds.changeTokens({ op: "revoke", agentId, tokenId: token.tokenId })
    .then(() => { setEnding(undefined); toast(`${token.name} is revoked`); reread(); }, (error: unknown) => toast(said(error)));
  return (
    <section aria-label={`${name} tokens`}>
      <h2>Tokens<span className="grow"></span>{made === undefined ? <button className="btn sm" type="button" data-find="token-make" aria-expanded={making} onClick={() => setMaking(!making)}>{making ? "Cancel" : <>{ICONS.key}Make token</>}</button> : null}</h2>
      <p className="line">A token lets the connect command, or {name} from a shell, use Connect's tools as {name}, with its Toolkit and Trust settings. In a shell: <span className="acct-mono">ENCLAVIS_CONNECT_TOKEN=token connect tools</span></p>
      {read.command === "linked" ? <p className="line">connect is in ~/.local/bin. If a shell cannot find it, add ~/.local/bin to PATH.</p> : null}
      {read.command === "not_linked" ? <p className="line"><button type="button" className="btn sm" onClick={link}>Put connect on PATH</button></p> : null}
      {made !== undefined ? (
        <div className="made" role="status">
          <p className="k-said">Copy the token now. Connect keeps only a fingerprint and cannot show it again.</p>
          <div className="note-acts"><CopyName name={made} label="Copy token" className="cta" /><button type="button" className="btn sm" onClick={() => setMade(undefined)}>Done</button></div>
        </div>
      ) : null}
      {making ? (
        <div className="made">
          <div className="field">
            <label htmlFor={`token-name-${agentId}`}>Name</label>
            <input id={`token-name-${agentId}`} placeholder="Such as Build server" value={label} maxLength={80} autoFocus spellCheck={false} autoComplete="off" onChange={(event) => setLabel(event.target.value)} />
          </div>
          <Amount setting={setting} value={read.cap === null ? MONTH : Math.min(read.cap, MONTH)} label="How long the token lasts" said={read.cap === null ? "Pick how long the token lasts." : "Trust caps how long this harness's tokens last."} act="Make token" onSave={make} />
        </div>
      ) : null}
      {read.tokens.length === 0 ? (making ? null : <p className="line">No tokens yet.</p>) : (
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
