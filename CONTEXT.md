# Enclavis Connect context

This repository is the public source authority for the local Enclavis Connect product.

- **Connection**: a typed local or hosted source owner. C0 has no configured connections.
- **Resource Address**: an authority-qualified identity containing authority, connection, generation, kind and operation. Display names are not identity.
- **Attachment**: an agent's future Connect-owned localhost configuration generation. C0 has no attachments.
- **Managed Fragment**: the exact configuration fragment Connect may own in a future approved agent transition. C0 does not mutate agent files.
- **Generation**: a monotonic owner or attachment version used to reject stale work.
- **Authority**: the owner of a resource. C0 exposes only the empty local authority.
- **Artifact**: an immutable content-addressed result or bundle. C0 produces no product artifacts beyond release/proof files.

C0 intentionally implements status and empty snapshots only. Connection lifecycle, catalogue invocation, agent mutation, credentials, OAuth and durable invocation recovery belong to later milestones.
