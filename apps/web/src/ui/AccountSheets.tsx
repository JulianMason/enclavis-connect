import { type FormEvent, type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EnclavisRoomWakeSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import { ago, lastPart, plural, proposalTitle, type RoomWakeProposal } from "./RoomWakeRows";
import { Face } from "./Cluster";
import { WarnNote } from "./Note";
import { Sheet } from "./Sheet";
import { useOnce } from "./use-once";
import { THIS_MAC } from "../data/platform";

type Project = EnclavisRoomWakeSnapshotV1["projects"][number];
type Link = EnclavisRoomWakeSnapshotV1["links"][number];
const SEARCH_FROM = 8;

/** Gives the primary button the keyboard once the sheet has taken it, so Enter confirms. */
const usePrimary = <T extends HTMLElement>(ready = true) => {
  const primary = useRef<T>(null);
  useEffect(() => {
    if (!ready) return;
    const frame = requestAnimationFrame(() => primary.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [ready]);
  return primary;
};

/** Asks once before something is taken away. Enter confirms, Escape keeps it. */
/** The keep button closes the sheet unless onKeep says what it does instead. It opens on the page body, so no panel it is asked from holds it under the header. */
export function Confirm({ title, say, act, keep = "Keep it", onConfirm, onClose, onKeep, children }: { title: string; say: string; act: string; keep?: string; onConfirm: () => unknown; onClose: () => void; onKeep?: () => void; children?: ReactNode }) {
  const primary = usePrimary<HTMLButtonElement>();
  const { working, once } = useOnce();
  return createPortal(
    <Sheet label={title} onClose={onClose}>
      <div className="panel acct-confirm">
        <div className="body-top"><h3>{title}</h3></div>
        <p className="acct-say">{say}</p>
        {children}
        <div className="note-acts">
          <button type="button" className="cta hot" ref={primary} disabled={working} onClick={() => once(onConfirm)}>{act}</button>
          <button type="button" className="pill" disabled={working} onClick={onKeep ?? onClose}>{keep}</button>
        </div>
      </div>
    </Sheet>,
    document.body,
  );
}

/** Links a Project to a folder: pick the Project, then the folder. */
export function FolderSheet({ projects, links, loading, desktop, start, onPick, onLink, onClose }: {
  projects: readonly Project[];
  links: readonly Link[];
  loading: boolean;
  desktop: boolean;
  start?: Project;
  onPick: () => Promise<string | null>;
  onLink: (project: Project, folder: string) => Promise<string | undefined>;
  onClose: () => void;
}) {
  const [project, setProject] = useState<Project | undefined>(start);
  const [hunt, setHunt] = useState("");
  const [path, setPath] = useState("");
  const { working: busy, once } = useOnce();
  const [refused, setRefused] = useState<string | null>(null);
  const primary = usePrimary<HTMLButtonElement | HTMLInputElement>(project !== undefined);
  const shown = useMemo(() => {
    const words = hunt.trim().toLowerCase();
    return [...projects].sort((a, b) => a.name.localeCompare(b.name)).filter((item) => item.name.toLowerCase().includes(words));
  }, [projects, hunt]);
  const linkOf = (item: Project) => links.find((link) => link.projectId === item.projectId);

  const link = async (folder: string) => {
    if (project === undefined) return;
    setRefused(null);
    const said = await onLink(project, folder);
    if (said !== undefined) setRefused(said);
  };
  const pick = async () => {
    setRefused(null);
    try { const folder = await onPick(); if (folder !== null) await link(folder); }
    catch (error) { setRefused(error instanceof Error ? error.message : "The folder picker did not open. Try again. If it happens again, quit and reopen Connect."); }
  };
  const typed = (event: FormEvent) => { event.preventDefault(); const folder = path.trim(); if (folder) once(() => link(folder)); };
  const back = project !== undefined && start === undefined ? () => { setProject(undefined); setRefused(null); } : undefined;
  const current = project ? linkOf(project) : undefined;

  return (
    <Sheet label={project ? `Choose a folder for ${project.name}` : "Add Project folder"} onBack={back} onClose={onClose}>
      <div className="panel acct-sheet">
        {project === undefined ? <>
          <div className="body-top"><h3>Add Project folder</h3></div>
          <p className="ask">Which Project should your harnesses work on from {THIS_MAC}?</p>
          {projects.length > SEARCH_FROM ? (
            <div className="hunt"><input type="search" placeholder="Find a Project" aria-label="Find a Project" value={hunt} onChange={(event) => setHunt(event.target.value)} autoFocus /></div>
          ) : null}
          <div className="scroll">
            {shown.length > 0 ? (
              <ul className="rows acct-pick">
                {shown.map((item) => {
                  const linked = linkOf(item);
                  return (
                    <li key={item.projectId} className="go">
                      <button type="button" className="go-btn" onClick={() => setProject(item)}>
                        <span className="row-face">
                          <Face item={{ icon: "packages" }} />
                          <span className="row-say"><h4>{item.name}</h4>{linked ? <p title={linked.folder}>Linked to {lastPart(linked.folder)}</p> : null}</span>
                        </span>
                        <span className="note">{linked ? "Change folder" : "Choose folder"}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="acct-say" role="status">
                {loading ? "Loading your Projects." : hunt ? "No Project has that name." : "Your Enclavis account has no Projects you can open yet. Ask a teammate to add you to one in Enclavis."}
              </p>
            )}
          </div>
        </> : <>
          <div className="body-top"><h3>Choose a folder for {project.name}</h3></div>
          <p className="ask">Pick the folder on {THIS_MAC} that holds {project.name}. It must be inside a git repository with at least one commit.</p>
          {current ? <p className="acct-say" title={current.folder}>Linked to {lastPart(current.folder)} now. The new folder replaces it.</p> : null}
          {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
          {desktop ? (
            <button type="button" className="cta" ref={primary as RefObject<HTMLButtonElement>} disabled={busy} onClick={() => once(pick)}>
              {busy ? "Linking" : refused ? "Choose another folder" : "Choose a folder"}
            </button>
          ) : (
            <form onSubmit={typed}>
              <div className="field">
                <label htmlFor="acct-path">Full path of the folder</label>
                <input id="acct-path" ref={primary as RefObject<HTMLInputElement>} value={path} onChange={(event) => setPath(event.target.value)} placeholder="/Users/you/Code/website" autoComplete="off" spellCheck={false} />
              </div>
              <button type="submit" className="cta" disabled={busy || !path.trim()}>{busy ? "Linking" : "Link folder"}</button>
            </form>
          )}
        </>}
      </div>
    </Sheet>
  );
}

type Line = { readonly kind: "add" | "del" | "same" | "hunk"; readonly text: string };
type FileDiff = { readonly name: string; readonly lines: readonly Line[]; readonly added: number; readonly removed: number };
const SKIP = /^(index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity |rename |\\ No newline)/;

/** Splits a unified git diff into files, keeping only what a reader needs. */
export const readDiff = (diff: string): FileDiff[] => {
  const files: { name: string; lines: Line[]; added: number; removed: number }[] = [];
  for (const raw of diff.split("\n")) {
    const head = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
    if (head) { files.push({ name: head[2]!, lines: [], added: 0, removed: 0 }); continue; }
    const file = files.at(-1);
    if (file === undefined || SKIP.test(raw)) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) file.lines.push({ kind: "hunk", text: `From line ${hunk[1]}` });
    else if (raw.startsWith("Binary files")) file.lines.push({ kind: "hunk", text: "A binary file. Its contents are not shown." });
    else if (raw.startsWith("+")) { file.lines.push({ kind: "add", text: raw.slice(1) }); file.added += 1; }
    else if (raw.startsWith("-")) { file.lines.push({ kind: "del", text: raw.slice(1) }); file.removed += 1; }
    else if (raw.startsWith(" ")) file.lines.push({ kind: "same", text: raw.slice(1) });
  }
  return files;
};
const MARK: Record<Line["kind"], string> = { add: "+", del: "-", same: " ", hunk: "" };

/** One proposal: the files it touches and the change itself, with the two decisions. */
export function ChangesSheet({ proposal, agent, project, busy, refused, onAccept, onDiscard, onClose }: {
  proposal: RoomWakeProposal;
  agent: string;
  project: string;
  busy: boolean;
  refused: string | null;
  onAccept?: () => void;
  onDiscard?: (opener: HTMLElement) => void;
  onClose: () => void;
}) {
  const files = useMemo(() => readDiff(proposal.diff), [proposal.diff]);
  const primary = usePrimary<HTMLButtonElement>(onAccept !== undefined);
  const body = useRef<HTMLDivElement>(null);
  const jump = (index: number) => body.current?.querySelector<HTMLElement>(`[data-file="${index}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });

  return (
    <Sheet label={`Changes to ${project}`} onClose={onClose}>
      <div className="panel acct-sheet acct-changes">
        <div className="body-top"><h3>Changes to {project}</h3></div>
        <p className="ask">{proposalTitle(proposal, agent, project)}, {ago(proposal.createdAt)}. Accept adds the change to your folder as a new branch. Nothing is merged or pushed.</p>
        {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
        <div className="scroll" ref={body}>
          <ul className="rows acct-files">
            {(files.length > 0 ? files.map((file) => file.name) : proposal.files).map((name, index) => {
              const file = files[index];
              return (
                <li key={name}>
                  <button type="button" className="acct-file" onClick={() => jump(index)} disabled={file === undefined}>
                    <span className="acct-mono">{name}</span>
                    {file ? <span className="note">{[file.added ? `${plural(file.added, "line")} added` : "", file.removed ? `${plural(file.removed, "line")} removed` : ""].filter(Boolean).join(", ")}</span> : null}
                  </button>
                </li>
              );
            })}
          </ul>
          {files.length === 0 ? <p className="acct-say">The change is too large to show here. Accept it to read it in your own tools.</p> : files.map((file, index) => (
            <section key={file.name} className="acct-diff" data-file={index} aria-label={file.name}>
              <h4 className="acct-mono">{file.name}</h4>
              <pre>{file.lines.map((line, at) => (
                <span key={at} className={`acct-line is-${line.kind}`}><span className="acct-sign">{MARK[line.kind]}</span>{line.text || " "}{"\n"}</span>
              ))}</pre>
            </section>
          ))}
        </div>
        {onAccept || onDiscard ? (
          <div className="acct-foot"><div className="note-acts">
            {onAccept ? <button type="button" className="cta" ref={primary} disabled={busy} onClick={onAccept}>{busy ? "Working" : "Accept"}</button> : null}
            {onDiscard ? <button type="button" className="pill" disabled={busy} onClick={(event) => onDiscard(event.currentTarget)}>Discard</button> : null}
          </div></div>
        ) : null}
      </div>
    </Sheet>
  );
}
