/* A folder path said short: the home folder as ~, and when the path is longer
   than its line, the cut falls in the middle, so the folder's own name stays
   whole at the end. Every home on a Mac is a named folder under Users, and
   Shared is no one's. */
export const homeForm = (path: string): string => /^\/Users\/(?!Shared(\/|$))[^/]+/.test(path) ? path.replace(/^\/Users\/[^/]+/, "~") : path;

export function FolderPath({ path, className }: { path: string; className?: string }) {
  const short = homeForm(path);
  const cut = short.lastIndexOf("/");
  return (
    <span className={className ? `mid-cut ${className}` : "mid-cut"} title={short}>
      {cut > 0 ? <span className="mid-head">{short.slice(0, cut + 1)}</span> : null}
      <span className="mid-tail">{cut > 0 ? short.slice(cut + 1) : short}</span>
    </span>
  );
}
