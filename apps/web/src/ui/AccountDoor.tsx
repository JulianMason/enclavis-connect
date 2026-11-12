import { hostedIn, nextMood, WHO, type AccountMood, type Who } from "../data/enclavis";
import { signOutFlow } from "../flows/enclavis";
import type { Flow } from "../flows/types";
import type { SectionKey, World } from "../data/types";
import { Account } from "./Account";
import type { RoomWakeCommit } from "./account-live";
import type { EnclavisAccountSnapshotV1 } from "../../../../packages/connect/src/contracts/types";

/* The account page, wired to the window.
 *
 * The page itself only draws what it is told. What signing in and signing out
 * actually do to the window is here, in one place, so there is one way into
 * an account and one way out of one. */
export function AccountDoor({ mood, world, setMood, setWorld, start, onThing, who, account, note, onSignInAction, onSignOutAction, onRoomWakeAction, onRefresh }: {
  mood: AccountMood;
  world: World;
  setMood: (mood: AccountMood) => void;
  setWorld: (change: (world: World) => World) => void;
  start: (flow: Flow) => void;
  onThing: (key: SectionKey, name: string) => void;
  who?: Who | null;
  account?: EnclavisAccountSnapshotV1;
  note?: string | null;
  onSignInAction?: () => void;
  onSignOutAction?: () => void;
  onRoomWakeAction?: RoomWakeCommit;
  onRefresh?: () => Promise<void>;
}) {
  return (
    <Account
      mood={mood} who={who === undefined ? WHO : who} account={account} note={note} world={world}
      /* Pressing Sign in hands off to the browser. Pressing it again while
         waiting hands off again, which is all the button can honestly do when
         a browser swallowed the first one. Coming back from the browser is
         what ends the wait, and only then do the hosted rows arrive. */
      onSignIn={() => {
        if (onSignInAction) { onSignInAction(); return; }
        const next = nextMood(mood);
        setMood(next);
        if (next === "in") setWorld((w) => hostedIn(w, true));
      }}
      onCancel={() => setMood("cancelled")}
      /* Signing out is a screen before it is a change, so the button opens
         the screen. What it costs is worked out from the world it is about
         to take things out of. */
      onSignOut={() => onSignOutAction ? onSignOutAction() : start(signOutFlow(world))}
      onThing={onThing}
      onRoomWake={onRoomWakeAction}
      onRefresh={onRefresh}
    />
  );
}
