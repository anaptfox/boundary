---
title: "Checked remote sessions"
description: "Discover a remote Binding and invoke its selected interactions over the HTTP Handoff protocol."
---

# Checked remote sessions

`createRemoteSession` provides a checked client for the version 1 HTTP Handoff
protocol. Create one session for one connection and selected audience. The
caller supplies its expected installation identity, discovery cache age, and
Fetch options:

```ts
import { createRemoteSession } from "@foxworth/boundary/http";

const session = createRemoteSession({
  baseUrl: "https://host.example/boundary",
  expectedInstallationId: "installation:expected",
  maxAgeMs: 30_000,
  fetch: authenticatedFetch,
  headers: { authorization: `Bearer ${token}` },
  signal: connectionLifetime.signal,
});

const manifest = await session.inspect();
const outcome = await session.invoke(
  { interactionId: "notes.append", mode: "direct", expectedContractDigest: localDigest },
  { text: "Remember this" },
);
```

Discovery responses are validated and concurrent discovery calls share one
request. Cached data is used until `maxAgeMs` expires. `inspect({ refresh:
true })` sends `If-None-Match`; a `304` is accepted only when matching validated
data is already cached. The first discovered installation must match
`expectedInstallationId`. Discovering another installation permanently marks
the session stale. With `maxAgeMs: 0`, each dispatch revalidates first; a race
between discovery and POST remains possible, so the server must check pins at
dispatch too.

Before POST, the session checks that the selected interaction and mode are
exposed, checks a supplied expected contract digest, and validates input
against both pinned schemas. A caller may omit its expected digest for dynamic
selection; the session still uses the checked manifest's selected pins. A
validated Handoff outcome is returned unchanged, including denial and remote
fault results. A validated `RemoteProtocolRejection` remains a separate error.

`RemoteSessionError.failure` distinguishes a local refusal (`dispatched: false`,
`certainty: "not-started"`) from an unavailable response after POST (`dispatched:
true`, `certainty: "unknown"`). The latter includes the identity pins without
input, headers, or transport error details. It means the write may have taken
effect. The client does not retry or reconnect automatically. Aborting a waiter
detaches only that waiter from shared discovery. Aborting or closing after POST
detaches the invocation with unknown certainty. `close()` is idempotent, stops
new work, and discards late discovery results.

The session does not own application request keys, durable receipt lookup,
recovery, owner lifecycle, agent catalogs, or run/input watches. Those remain
the host application's responsibilities.
