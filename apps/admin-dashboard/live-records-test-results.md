# Live access records test results

Date: 2026-12-06

## Automated and mocked checks

- `npm test`: 36 dashboard tests passed after integrating the permissions
  changes, including fragmented stream frames,
  bearer-header authentication, session termination, reconnects and timeouts.
- `npm run build` and `npm run lint`: passed.
- Mocked browser test: initial page load, update-triggered reload, resync,
  reconnection and session-ended sign-out worked. The stream request used an
  Authorization header rather than a token in the URL.

## Real backend

- **2026-12-13 manual rehearsal:** the tester reported that a new access event
  appeared without refreshing Access Records and that the dashboard caught up
  after disconnecting and reconnecting. The test environment and exact
  disconnect method were not recorded.
- A tester reported that live updates connected over the local network and
  connected again after leaving and returning to Access Records.
- After integrating permissions, the tester reported that a safe test
  access-log event appeared automatically without refreshing.
- The tester took the browser offline, had another test event generated, and
  reported that the dashboard reconnected and displayed the missed record
  after returning online.
- The records list loaded. The dashboard warned and loaded the list when the
  stream did not become ready through the temporary Cloudflare tunnel.
- A teammate reported that the backend emitted `ready` directly on localhost;
  through the tunnel, headers arrived but `ready` did not arrive within 15
  seconds. The tunnel path was therefore not validated for live updates.
- The local-network test used HTTP and a throwaway account. HTTP does not
  protect credentials or tokens in transit.

## Not tested

- Delivery of a real risk-update event to the dashboard.
- Recovery from an actual network outage (the recovery test used the
  browser's offline setting).
- Door authentication, unlocking or the end-to-end hardware pipeline.
