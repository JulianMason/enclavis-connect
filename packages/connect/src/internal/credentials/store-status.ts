export interface CredentialStoreStatus {
  readonly mode: "os-credential-store";
  readonly available: boolean;
  readonly secretMaterialRead: false;
}

export const inspectCredentialStore = (): CredentialStoreStatus => ({
  mode: "os-credential-store",
  available: process.platform === "darwin",
  secretMaterialRead: false,
});
