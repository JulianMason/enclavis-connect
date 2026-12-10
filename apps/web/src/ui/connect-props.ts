import type { Health, Stage, World } from "../data/types";
import type { Who } from "../data/enclavis";
import type { EnclavisAccountSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import type { ProviderLimitV1, UsageSnapshotV1 } from "../../../../packages/connect/src/contracts/usage-types";
import type { UsageQuery } from "./usage/report";
import type { UsageShare } from "../product-control/types";
import type { ToolCallReader } from "./Activity";
import type { BuiltToolControl } from "./BuiltTools";
import type { TrustControl } from "./Trust";
import type { MemoryControl } from "./Brain";
import type { LoginsControl } from "./Logins";
import type { PackageCatalogueItem } from "./PackageList";
import type { AccountNote } from "./Account";
import type { RoomWakeCommit } from "./account-live";
import type { ModelSwitch } from "./ModelList";
import type { ProductIntent } from "../product-control";
import type { Self } from "../data/connect";

/** What the Connect window is given by the app around it. */
export interface ConnectProps {
  shadow: string;
  stage: Stage;
  still: boolean;
  onHealth: (health: Health) => void;
  onStart: () => void;
  projectionWorld?: World;
  readOnly?: boolean;
  accountWho?: Who | null;
  accountSnapshot?: EnclavisAccountSnapshotV1;
  usageSnapshot?: UsageSnapshotV1;
  onUsageQuery?: UsageQuery;
  /** Asks providers that offer a read for plan use now, at most once in a while each. */
  onPlanLimits?: () => Promise<readonly ProviderLimitV1[]>;
  onUsageExport?: (name: string, body: string, mediaType: "text/csv" | "application/json") => Promise<"saved">;
  onUsageShare?: (share: UsageShare) => Promise<void>;
  onToolCalls?: ToolCallReader;
  builtTools?: BuiltToolControl;
  trust?: TrustControl;
  memory?: MemoryControl;
  logins?: LoginsControl;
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
  /** Told whether a page that shows Skill copies, Skills or Packages, is open. */
  onWatch?: (page: "skills" | "packages" | null) => void;
}
