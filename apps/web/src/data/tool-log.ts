import type { Call, ToolCall } from "./types";
import { serviceIn } from "./usage";

/** What each connection can actually be asked to do. These are the names the
 *  model uses on the wire, so they are the names shown back. Reading comes
 *  before writing in every kit, because that is the order the work happens in. */
const KIT: Record<string, string[]> = {
  Filesystem: ["read_file", "search_files", "list_directory", "write_file", "move_file"],
  GitHub: ["get_file_contents", "search_code", "get_diff", "list_issues", "create_issue", "create_pull_request"],
  Linear: ["list_issues", "search_issues", "update_issue", "add_comment", "create_issue"],
  Notion: ["search", "get_page", "append_block", "create_page"],
  Jira: ["search_issues", "get_issue", "transition_issue", "create_issue"],
  PostgreSQL: ["query", "list_tables", "describe_table"],
  "Google Drive": ["search", "get_file", "list_files"],
};

/** What an agent can do on its own, with no connection in the way. Connect
 *  reads these names off the model stream, so it can say what was called but
 *  cannot stand between the agent and the doing of it. */
const OWN: Record<string, string[]> = {
  "Claude Code": ["Read", "Edit", "Bash", "Grep", "Glob"],
  Pi: ["read", "patch", "shell", "find"],
  Codex: ["shell", "apply_patch", "view_image"],
  Hermes: ["read", "write", "run", "search"],
  OpenCode: ["read", "edit", "bash", "grep"],
  "Kimi Code": ["read_file", "edit_file", "run_command"],
  "Grok Build": ["read", "write", "exec"],
};

const hash = (n: number): number => (Math.floor(n) % 2147483647) * 48271 % 2147483647;

/** Nobody reaches for the five tools evenly. A hand goes to the near one first,
 *  so the shortest of three reaches wins and the list falls away as a real one
 *  does. The kits are written in the order a hand would find them. */
const reach = (h: number, len: number): number =>
  Math.min(h % len, (h >> 6) % len, (h >> 13) % len);

/** One turn calls a tool more than once, so a tool call is its own line in the
 *  log. The name and the count are drawn from the moment the call happened, the
 *  same way a failure reason is, so the seed stream never moves. What a tool
 *  answers is read back as input on the next turn, and that is the number that
 *  quietly fills a context window. */
export const toolCalls = (list: Call[], own: boolean): ToolCall[] => {
  const out: ToolCall[] = [];
  for (const c of list) {
    if (c.conn) {
      /* Which operations exist is a fact about the service; which account they
         ran against is a fact about the Connection. Both are kept: the kit is
         found by service, and the door stays the exact Connection. */
      const kit = KIT[serviceIn(c.conn)] ?? [];
      let h = hash(c.at);
      const n = 1 + (h % 3);
      for (let i = 0; i < n && kit.length; i++) {
        h = hash(h);
        out.push({
          ...c,
          name: kit[reach(h, kit.length)] as string,
          door: c.conn,
          read: Math.round((c.cached + 4000) / (n * 5) + (h % 1200)),
        });
      }
    }
    const mine = own ? OWN[c.agent] ?? [] : [];
    let g = hash(c.at + 7);
    const n = 2 + (g % 4);
    for (let i = 0; i < mine.length && i < n; i++) {
      g = hash(g);
      out.push({
        ...c,
        name: mine[reach(g, mine.length)] as string,
        own: true,
        read: Math.round((c.cached + 2000) / (n * 3) + (g % 900)),
      });
    }
  }
  return out;
};

/** A tool belongs either to the connection it came through or to the agent that
 *  carries it. Either way something owns it and lends it a mark. */
export const ownerOf = (t: ToolCall): string => (t.own ? t.agent : t.door ?? t.agent);

/* Why a call failed. The reason is drawn from the moment it happened, so it is
   the same reason every time and the seed stream never moves. A call that
   reached for nothing cannot have been let down by a tool. */
const WHY = [
  "Rate limited", "Rate limited", "Rate limited", "Rate limited",
  "Timed out", "Timed out", "Timed out",
  "Tool error", "Tool error",
  "Context too long",
];

export const whyOf = (c: Call): string => {
  const w = WHY[Math.floor(c.at / 1000) % WHY.length] as string;
  return w === "Tool error" && !c.conn ? "Rate limited" : w;
};
