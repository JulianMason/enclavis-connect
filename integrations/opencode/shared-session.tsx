import { Plugin } from "@opencode/plugin/tui";
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { installed, ownerLink, readShared } from "./shared-source.ts";

// Install as tui.tsx beside server.ts. After Connect's confirmed
// sessions link, put its exact mapping in ~/.enclavis-opencode.json (0600):
// {"project":"/absolute/project","sessionID":"ses_...","conversationId":"<32 hex digits>"}
// Connect checks native membership on each read. Never accept project options.

type Preview = { source: string; text: string };

function previews(page: Awaited<ReturnType<typeof readShared>>, previous: Preview[]) {
  const rows = previous.slice();
  for (const event of page.events) {
    if (event.agent === "opencode") continue;
    const agent = event.agent === "claude-code" ? "Claude Code" : "Codex";
    const text = event.text.replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ").trim();
    if (!text) continue;
    const chars = Array.from(text.slice(0, 324));
    rows.push({ source: `${agent} · ${event.role}`, text: chars.slice(0, 160).join("") + (chars.length > 160 ? "…" : "") });
    if (rows.length > 2) rows.shift();
  }
  return { rows, after: page.revision };
}

export default Plugin.define({
  id: "enclavis.shared-session",
  setup(context) {
    return context.ui.slot({
      append: "sidebar.content",
      render: (slot) => {
        const [rows, show] = createSignal<Preview[]>([]);
        const [status, setStatus] = createSignal("");
        createEffect(() => {
          show([]);
          setStatus("");
          const route = context.ui.router.current();
          const project = context.location?.directory;
          if (route.type !== "session" || !route.sessionID || route.sessionID !== slot.sessionID || !project?.startsWith("/")
            || context.location?.workspaceID) return;
          const sessionID = route.sessionID;
          const controller = new AbortController();
          const { signal } = controller;
          let timer: ReturnType<typeof setTimeout>;
          let feed = { rows: [] as Preview[], after: 0 };
          let id: string | undefined;
          onCleanup(() => { clearTimeout(timer); controller.abort(); });

          async function refresh(directory: string) {
            try {
              const link = ownerLink(installed.home, directory, sessionID);
              if (link?.conversationId !== id) {
                feed = { rows: [], after: 0 };
                show([]);
                setStatus("");
                id = link?.conversationId;
              }
              if (!link) return;
              if (!feed.after) setStatus("Checking shared messages…");
              const page = await readShared(installed, link, feed.after, signal);
              if (signal.aborted) return;
              feed = previews(page, feed.rows);
              show(feed.rows);
              setStatus(feed.rows.length ? "" : "No messages from other agents yet.");
            } catch {
              if (signal.aborted) return;
              feed = { rows: [], after: 0 };
              show([]);
              setStatus("Shared messages unavailable. Retrying…");
            } finally {
              if (!signal.aborted) timer = setTimeout(() => void refresh(directory), 5000);
            }
          }
          void refresh(project);
        });

        return <Show when={status() || rows().length}>
          <box flexDirection="column">
            <text fg={context.theme.text.base}>Connect · Read only</text>
            <Show when={status()}><text>{status()}</text></Show>
            <For each={rows()}>{row => <box flexDirection="column">
              <text fg={context.theme.text.base}>{row.source}</text>
              <text>{row.text}</text>
            </box>}</For>
          </box>
        </Show>;
      },
    });
  },
});
