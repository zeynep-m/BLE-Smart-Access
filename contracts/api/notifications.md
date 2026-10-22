# Notification design

Status: preparation for SW-T9. Endpoint paths and wire formats remain subject to
the SW-T4 API contract.

## Purpose

Notifications provide users with short-lived awareness of access and system
events. They are not an authorization mechanism and must not contain credentials,
private keys, access tickets, or unnecessary location details.

## Notification record

Each notification should provide:

- A stable notification identifier
- The recipient user identifier
- A machine-readable notification type
- A display title
- A display message
- An optional related door identifier
- An optional related access-event identifier
- A read/unread state
- A creation timestamp
- An optional read timestamp

The final JSON property names, timestamp format, and identifier representation
belong to SW-T4.

## Initial notification types

| Type | Meaning |
| --- | --- |
| `access_granted` | An access attempt was granted |
| `access_denied` | An access attempt was denied |
| `device_warning` | A registered door device requires attention |
| `permission_changed` | A user's access grant changed |
| `system` | A general system notification |

The API contract may add types, but clients should handle unknown types without
exposing raw internal data.

## Required operations

SW-T4 should define authenticated operations for:

1. Listing notifications for the current user, with pagination and an optional
   unread filter.
2. Marking one notification as read.
3. Marking a selected set of notifications as read, if bulk updates are needed.

Notification creation is an internal backend operation triggered by authorized
domain events. Clients must not be able to create notifications for another
user.

## Authorization and privacy

- A user may read only notifications addressed to that user.
- Administrative access, if required, must be explicitly defined by SW-T4.
- Related identifiers are references only and must not grant access.
- Messages must use allowlisted templates or validated content.
- Notification responses must not expose credentials, signing material, raw
  BLE payloads, or private audit details.
- Marking a notification as read must be idempotent.

## Acceptance criteria

- SW-T4 defines the final routes, authentication rules, request/response
  schemas, errors, pagination, and timestamp format.
- The implementation supports listing and read-state updates.
- Tests cover recipient isolation, pagination/filtering, creation, and
  idempotent read updates.
- Notification content is synthetic in development and contains no secrets.
