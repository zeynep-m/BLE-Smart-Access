# Admin dashboard

Browser-based administration interface. Document the selected toolchain, setup, build, and test commands here when implementation begins.

## Toolchain

- React with Vite and TypeScript.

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

Login and logout use the real backend. The access token stays in memory; a page
reload or the access token's expiry (currently 15 minutes) requires signing in
again. The dashboard does not refresh sessions. Logout must succeed on the
server before the UI signs out; if it fails, retry while the session is valid.
If the page is reloaded or the token expires without a successful logout, the
server-side refresh session may remain valid until its expiry.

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

Access records and role preview remain demo data. The preview selector is not
an authorization control; the backend enforces administrator access.
