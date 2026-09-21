// build-daemon replaces this typed placeholder with the exact shared Vite
// asset tree before connectd is bundled. It is intentionally not a runtime path.
export type UiAsset = Readonly<{ body: string; contentType: string }>;
export const uiAssets: Readonly<Record<string, UiAsset>> = {};
