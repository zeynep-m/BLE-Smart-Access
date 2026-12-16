# Admin dashboard

Browser-based administration interface. Document the selected toolchain, setup, build, and test commands here when implementation begins.

## Toolchain

- React with Vite and TypeScript.
- Development and tests require Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`
  because of the jsdom test dependency.

## Development commands

From this directory:

```sh
npm install
npm run dev
npm run build
npm test
npm run lint
```

## Administrator sign-in

Start the backend and use an active administrator account. In development, Vite
proxies `/api/v1` to `http://127.0.0.1:3000`; set `DASHBOARD_API_TARGET` before
starting Vite to use a different backend. The backend requires its auth
migration and credentials to be configured; see the backend documentation.

Login and logout use the real backend. The access token stays in memory. In
browsers with Web Locks and available local storage, the dashboard coordinates
refresh across tabs, refreshes before the access token expires, and can restore
the session after a reload or in another tab. A successful sign-in invalidates
the dashboard session in the other tabs; a rejected sign-in leaves it intact.
Local storage contains coordination state and session/user identifiers, not
access or refresh tokens.

Each dashboard refresh token lasts up to 12 hours, and refreshing issues a new
token. Closing the browser does not log out: on a shared computer, explicitly
log out when done.
An interrupted or failed refresh is not retried automatically, because the
server may already have consumed its single-use token; sign in again. Login,
refresh and logout requests time out after 15 seconds. Waiting for another tab
to release the session lock has its own 15-second timeout; a timed-out operation
is removed from the queue. If sign-in cannot be
confirmed, other tabs must sign in again because the cookie may have changed.
A failed or interrupted write may have succeeded and is never automatically
replayed.
Logout must succeed on the server before the UI signs out; if it fails, retry
while the session is valid. In browsers without Web Locks, reload or access
token expiry (currently 15 minutes) still requires signing in again. If storage
is unavailable, coordinated sign-in cannot be safely completed.

The backend sets a Secure, HttpOnly, SameSite=Strict refresh cookie. It requires
HTTPS (or localhost during development), and production hosting must proxy
`/api/v1` to the backend on the same origin. The dashboard does not use or
persist the refresh token. Dashboard login and refresh responses do not include
the refresh token in JSON; mobile clients continue to receive it in JSON.
HttpOnly limits JavaScript access to the cookie but does not prevent an XSS
attack from making authenticated requests.

## User management

The Users page uses the authenticated backend `/api/v1/users` routes. It supports
search by name or email, status filtering, pagination, creation, editing, and
deactivation. The backend assigns user IDs; department and email editing are
not supported. Creating a user requires an initial password. Role and status
changes revoke that user's active sessions. A failed or interrupted write may
have succeeded: close the dialog and refresh before retrying.
Edits submit only changed fields. User dialogs keep keyboard focus within the
active dialog and restore it when the dialog closes.

Door revocation sync is not yet integrated on `main`; disabling a user does not
guarantee that an offline door immediately receives the change.

## Door management

The Doors page searches and filters the backend door list across all pages.
Administrators can edit a door's name and location, or confirm deactivation.
Deactivation revokes the registered device and outstanding credentials on the
server, but may not immediately reach an offline door. Deactivate stays
available for an inactive door while its device is still active (a status change
alone does not revoke the device; the API reports this as `deviceActive`).
Once the door and its device are both off, the page offers Activate instead. A
revoked device cannot be registered again, so Activate asks for the ID of a newly
provisioned device (`ACD-0000` format) and sends `PATCH /doors/{id}` with
`status: active` and that `deviceId`. Provisioning the board itself (flashing the
door key) happens outside the dashboard.
Add door registers a door and its device (`POST /doors`) with name, location,
device ID, offline mode and signal threshold; new doors are fail-secure. The
response holds the door key once (the backend never stores it), so the dashboard
shows the door `bleId`, device ID, firmware `device_ref` (the number in the device
ID, so `ACD-0002` is 2) and door key in a dialog that closes only after the
administrator confirms the key was stored, with a button that copies a complete
`provision/door.csv`. The key stays in memory only while that dialog is open, and
the browser warns before a reload or closing the tab while it is shown. Browser
Back to another dashboard page is held on Doors during that time
(`src/navigationGuard.ts`). Offline
mode and the signal threshold are saved on the server; they reach the door only
once door sync is available.
If the response cannot be read, the outcome is reported as uncertain: refresh, and
deactivate and re-register a door whose key was lost. Device replacement for an
active door is not available in the dashboard. The Viewer
preview hides modification controls; backend authorization remains mandatory.
If a write cannot be confirmed, close the dialog and refresh before retrying.

## Dashboard overview

The Dashboard page loads a point-in-time summary and the five most recent access
records. Refresh reloads both; the overview is not a live stream. Today's counts
use the browser's local calendar day and include both credential decisions and
door events. The two sources may represent the same attempt and a granted
decision does not establish that a door unlocked. Recovered events may use
receipt time when the access time is unknown. Active permissions have active
status and are within their validity dates; schedules and other access checks
are not evaluated. Active doors are not necessarily online.

## Permission management

The Access Permissions page lists non-revoked grants from `/api/v1/permissions`,
with UUID filters and pagination. The API does not expose grant status or
revoked history; validity dates and schedules are not proof that access will
be granted. Administrators can create a 24/7-within-validity grant using active
users and doors, or revoke a grant. Creation times use the browser's local time
zone and the confirmation also shows UTC. The server may reject conflicts.
Revocation invalidates outstanding credentials on the server; a door may not
receive the change until it syncs. A failed or interrupted write may have
succeeded: close the dialog and refresh before retrying.

## Access records

The Access Records page reads `/api/v1/access-logs` using the signed-in
administrator's token. Filters use user and door UUIDs, a local calendar date,
result and review status; records are paginated and cannot be edited. Door events
that were approved while the door was offline show "Needs review" (ADR-0003). In
their details, administrators can approve or flag them with an optional note
(up to 500 characters) through `POST /api/v1/access-logs/{logId}/review`. The
backend endpoint is tracked in #115; until it is merged, a review fails with an
error and nothing is saved. Date filters use the backend's
recorded time, which can be the receipt time for a recovered door event. Entries whose access time is
unknown are labelled with their receipt time rather than presented as exact.
Live access-log and risk changes trigger a reload of the current page. The
stream is opened before the list is loaded; after a disconnect it reconnects
with the current token and reloads the page to recover missed changes. While
disconnected, the page warns that records may be out of date. The stream
also times out and loads the current page if it does not become ready within
15 seconds. The stream closes when leaving the page or signing out, and
reconnects when the access token changes.

The dashboard opens the stream with a bearer token in the Authorization header,
not the URL. Use HTTPS and configure proxies and access logs not to record
authorization headers.

## Assistant

The floating Assistant panel sends each question to the authenticated backend
`POST /api/v1/assistant/query`; it never calls the CE service directly. The
backend must be configured to reach the analytics assistant, which must be
configured to read backend logs. See the [CE analytics documentation](../../services/analytics-assistant/README.md).
Questions are independent: each request omits a conversation ID, the CE service
does not remember conversation history, and a new question replaces the previous
answer. The panel shows the latest answer, returned rows and function names,
warns when the grounding check fails or is missing, and keeps that one answer
in memory only for the current signed-in session.
The grounding check only compares numbers against function results; it is not
a general guarantee of correctness. Time windows may use the latest recorded
event as their reference, and records can include both credential decisions
and door events.
The panel is non-modal, so it can remain open while the dashboard is used.
Closing it does not cancel an in-flight question; its result appears when the
panel is reopened. The launcher is shown only in the Administrator role
preview.

The optional Gemini router sends questions to an external provider. Avoid
including sensitive information in questions and review the service's
deployment and data-handling settings. The assistant is advisory and read-only;
it cannot control doors.

The role preview selector is not an authorization control; the backend
enforces administrator access.
