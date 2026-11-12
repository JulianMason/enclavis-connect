/** One model a connection lists. `enabled` is the owner's switch: off means Connect neither offers nor sends it. */
export interface ConnectionModelDetailV1 {
  readonly operationKey: string;
  readonly label: string;
  readonly description: string;
  readonly provenance: "canonical_catalogue";
  readonly enabled: boolean;
}
