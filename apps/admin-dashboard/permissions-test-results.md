# Dashboard permissions test results

Date: 2026-12-06

## Automated and mocked checks

- `npm test`: 21 dashboard tests passed.
- `npm run build` and `npm run lint`: passed.
- The permissions interface was checked in a browser with mocked responses.

## Real backend

The tester reported that the permissions list and user filter worked. A
short-lived permission was assigned to dedicated test resources and then
revoked successfully.

## Not tested

- Whether the door received or enforced the permission or revocation.
- Door authentication, unlocking or the end-to-end hardware pipeline.
