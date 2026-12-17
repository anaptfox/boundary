---
title: "Reusable modules"
description: "Declare reusable interaction modules and bind typed, selected host surfaces."
---

# Reusable modules

`defineModule` groups stable interaction declarations and gives a library author
a reusable selection recipe. A module name becomes a local namespace in the
host API; it does not change interaction IDs or contract digests.

```ts
const records = defineModule({ read, save });
const assistantRecords = records.select({ direct: ["read"], request: ["save"] });

const host = createModuleHost({
  installationId: "records:app:v1",
  realizationVersion: "v1",
  modules: {
    records: records.install<{ principal: string }>({
      handlers: { read: async input => loadRecord(input) },
      requests: { save: saveRequestContribution },
    }),
  },
  callers: {
    assistant: {
      select: { records: assistantRecords },
      admit: ({ context }) => context.principal === "assistant",
    },
  },
});

const api = host.connect("assistant", authenticatedContext);
const read = await api.records.direct.read({ id: "r-1" });
const save = await api.records.request.save({ id: "r-1", title: "New title" });
```

Selections choose direct and request modes independently. A connection exposes
only the selected module methods and captures the authenticated context. Each
call still goes through Binding validation, admission, and installation
revocation checks. The direct and request methods return their checked
`DirectOutcome` and `RequestOutcome` values; a request proposal does not imply
that the requested effect was applied.

The `handlers` and `requests` records use module-local aliases. Request entries
are `ControlRequestContributionSource` values without an interaction field:
they carry a Control digest, a portable preview schema, and the host-owned
proposal function. `createModuleHost` adds the handle from its combined
compilation before installation.

`createModuleHost` rejects duplicate/unknown selections and unavailable selected
modes before returning a host. Call `host.revoke()` to revoke its caller
bindings and installation together. A library can be installed into separate
hosts; each host receives its own installation and controllers.
