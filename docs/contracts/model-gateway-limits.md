# GET /v1/limits on the model door

A harness that reaches its plan only through Connect, such as the Enclavis runner's Codex, reads the plan's
limits here. The answer holds what Connect last recorded for each plan: from the plan's own answer headers
(`x-codex-*`, `anthropic-ratelimit-unified-*`), or from a plan use read.

- **Where**: the loopback model door, next to `GET /v1/models`.
- **Who**: the same key the caller sends for model calls: an attached harness's pass, a project grant, or a
  model delegation. A delegation reaches it as it reaches `/v1/models`. A harness tool token is refused.
- **No key, or a key Connect never issued**: `401`.
- **What it lists**: each plan connection that serves at least one model this caller may call. A project grant
  sees the plans of that project's models; a delegation sees the plans of the models it names. Key
  connections are not listed.
- **Never in it**: a secret, an endpoint or other address, an account id or email.

## ProviderLimitsV1

```ts
interface ProviderLimitsV1 {
  schema: "ProviderLimitsV1";
  connections: {
    connectionId: string;
    provider: string;           // "OpenAI Codex", "Claude", ...
    product: string;            // the plan's product name
    plan?: string;              // the plan tier the provider reported, when it did
    readAt?: string;            // ISO time of the last reading; absent when none yet
    source?: "read" | "answer"; // a plan use read, or a model answer's headers
    windows: ProviderLimitWindowV1[];
  }[];
}
```

`ProviderLimitWindowV1` is the one `invocations.usage` reports: `measure`, `usedShare` (0 to 1), and
`windowMinutes`, `resetAt`, `name`, `limitId` when known.

## Example

```json
{
  "schema": "ProviderLimitsV1",
  "connections": [
    {
      "connectionId": "1a08599d-8bfc-457c-aeb6-c8b1fcaf77ac",
      "provider": "OpenAI Codex",
      "product": "ChatGPT",
      "readAt": "2026-12-21T12:31:23.197Z",
      "source": "answer",
      "windows": [
        { "measure": "plan", "usedShare": 0.44, "windowMinutes": 300, "resetAt": "2026-12-21T13:31:23.197Z" },
        { "measure": "plan", "usedShare": 0.12, "windowMinutes": 10080, "resetAt": "2026-12-22T12:31:23.197Z" }
      ]
    }
  ]
}
```

UAL journey: `ual/journeys/codex-limits.mjs`.
