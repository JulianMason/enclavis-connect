import type { Box, Layout } from "./geometry";
import type { Health, Stage, World } from "../data/types";
import type { Who } from "../data/enclavis";
import type { EnclavisAccountSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import type { UsageSnapshotV1 } from "../../../../packages/connect/src/contracts/usage-types";
import type { UsageQuery } from "./ProductionUsage";
import type { ToolCallReader } from "./Activity";
import type { BuiltToolControl } from "./BuiltTools";
import type { TrustControl } from "./Trust";
import type { PackageCatalogueItem } from "./PackageList";
import type { AccountNote } from "./Account";
import type { RoomWakeCommit } from "./account-live";
import type { ModelSwitch } from "./ModelList";
import type { ProductIntent } from "../product-control";
import type { Self } from "../data/connect";

/** What the Connect window is given by the app around it. */
export interface ConnectProps {
  shadow: string;
  run: number;
  ready: boolean;
  stage: Stage;
  layout: Layout;
  box: Box;
  still: boolean;
  onHealth: (health: Health) => void;
  onStart: () => void;
  projectionWorld?: World;
  readOnly?: boolean;
  accountWho?: Who | null;
  accountSnapshot?: EnclavisAccountSnapshotV1;
  usageSnapshot?: UsageSnapshotV1;
  onUsageQuery?: UsageQuery;
  onUsageExport?: (name: string, body: string, mediaType: "text/csv" | "application/json") => Promise<"saved" | "cancelled">;
  onToolCalls?: ToolCallReader;
  builtTools?: BuiltToolControl;
  trust?: TrustControl;
  packageSources?: readonly PackageCatalogueItem[];
  packageSourceFailure?: string | null;
  accountNote?: AccountNote | null;
  onSignInAction?: () => void;
  onCancelAction?: () => void;
  onSignOutAction?: () => void;
  onRoomWakeAction?: RoomWakeCommit;
  /** Turns models on or off for agents, at once, then reads Connect again. */
  onModelSwitch?: (changes: ModelSwitch[]) => Promise<void>;
  /** Reads everything from the daemon again. */
  onRefresh?: () => Promise<void>;
  onProductIntent?: (intent: ProductIntent) => void;
  desktop?: boolean;
  productionSelf?: Self;
  onDiagnosticsExport?: () => void;
  /** Changes each time the bar's Needs attention is pressed. */
  seek?: number;
  /** Told whether a page that shows Skill copies, Skills or Packages, is open. */
  onWatch?: (page: "skills" | "packages" | null) => void;
}
