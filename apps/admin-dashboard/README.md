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

Users, permissions, access records, role switching, and their actions are demo
data only and are not connected to the backend.
