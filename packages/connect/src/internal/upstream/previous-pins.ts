/**
 * Program digests of earlier pins, by upstream and platform. A connection set
 * up with one of them moves to the current pin in place. scripts/update-pins.mjs
 * adds the old digests at each update, and its digest swap skips this file.
 */
export const PREVIOUS_PROGRAM_SHA256S: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  "OpenCode Browse": {
    "darwin-arm64": [
      "dea35f814bdec319860efdfe02e6ca687a069fbdbb212c3ccef1a129c95db8a0"
    ],
    "darwin-x64": [
      "a0ac691e91dd145ff5dbd1021a5bdf3800f4071d154efd569e9b9072a88c2d10"
    ],
    "linux-x64": [
      "1b0e53d9a000a50b100eb8e64637ef961975a39bf09c13ee38279747fab64e05"
    ],
    "linux-arm64": [
      "5c65df325e77def21e6a803202196973d385b97708f84155cd0c2d338e0c0882"
    ]
  },
  "Deadbolt": {
    "darwin-arm64": [
      "b2ca2a87752423622d6aa5b120fe0f3da5b4d0893589d3a5c9ea45c2b1d66a47"
    ],
    "darwin-x64": [
      "52f0b702e41e2937eced38366f177ecdc34173ba2c66d8adfcedb2b25a41e9ba"
    ],
    "linux-x64": [
      "0d87e9ed523e97c1d3b6a9153376ca63878ca2b31c75e8be5e5ee31a5d775b75"
    ],
    "linux-arm64": [
      "b1a7afae447872be4ead52391f5fb1d515d9e1051f11acb536c57e03dc9f359a"
    ]
  }
};

/** The earlier program digests of one upstream on this computer. */
export const previousPrograms = (upstream: string): readonly string[] => PREVIOUS_PROGRAM_SHA256S[upstream]?.[`${process.platform}-${process.arch}`] ?? [];
