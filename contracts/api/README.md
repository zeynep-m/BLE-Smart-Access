# API contract

HTTP API routes and JSON schemas belong here.

- **Canonical contract:** [`openapi.yaml`](openapi.yaml) (OpenAPI 3.1, v0.3.2-draft, SW-T4, owner: Yiğit)
- **Notification design:** [`notifications.md`](notifications.md) (SW-T9). The routes it asks for are in
  `openapi.yaml` under `/me/notifications`, marked provisional (`x-provisional: true`) until the SW-T9
  migration adds storage. They are not part of the SW-T4 acceptance scope.
- **Mapping to the SW-T3 schema** (status values, `bleId`, door/device): see "Mapping to SW-T3" in
  `info.description` of `openapi.yaml`.

Status: draft for joint review in AD-T3. Items marked `[OPEN]` depend on another task
(SW-T3 schema, SW-T5 BLE format, SW-T6 tokens, CE-T3 reason codes, CE-T4 offline cache) and are
confirmed there.

Conventions (details in `info.description` of `openapi.yaml`): base path `/api/v1` (plain HTTP on
`http://localhost:3000`, HTTPS on shared servers), camelCase
JSON, RFC 3339 UTC timestamps, cursor pagination `{ data, page }`, one `Error` shape for all errors.

To view it: open `openapi.yaml` in PyCharm (OpenAPI preview) or paste it into https://editor.swagger.io.

CE contracts: [security service internal API](ce-security-internal.md), [analytics service internal API](ce-analytics-internal.md).
