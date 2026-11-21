# Admin dashboard UI specification

## Status

Approved design direction for planning and implementation. Optional and future additions are identified below and may not be included unless added to the project scope.

## Purpose

The admin dashboard is a calm, exact operational tool for administrators and viewers. It prioritizes readable tables, clear decisions, validation, and visible system feedback.

## Core principles

- Clarity first; avoid unnecessary decoration or density.
- Confirmation is required before destructive actions.
- Success, invalid input, loading, empty, and failure states are always visible.
- The dashboard shares its visual language and door identifiers with the mobile app.
- Viewer access is enforced by the backend and also reflected in the interface.

## Layout

- The app uses a fixed left sidebar.
- Content is arranged on a 12-column grid and designed for a 1440 px-wide desktop frame.
- The content area appears to the right of the sidebar.
- The sidebar is always visible after authentication.

### Sidebar

The sidebar contains:

- Dashboard
- Users
- Doors
- Access Permissions
- Access Records
- Help
- Signed-in name
- Signed-in role
- Logout

The active item is visually distinct. Logout is always available in the authenticated area.

### Top bar

The top bar contains:

- Breadcrumb
- Page title
- Role chip: `Administrator` or `Viewer`

## Screen inventory

The required scope is SCR01-SCR09.

### SCR01 — Login

- Centered sign-in card with the project logo.
- Email field.
- Password field with a Show/Hide password control.
- One primary Log in action.
- Inline validation for invalid or empty email values.
- On failed login, show `Incorrect email or password` and retain the entered email.
- Connection failures use an on-screen error and Retry behavior.
- Disable the primary action and show a loading state while the request is running.

### SCR02 — Dashboard

The dashboard contains:

- Three summary cards:
  - Active users
  - Active doors
  - Active permissions
- One gradient hero card:
  - Today's access events
  - Granted count
  - Denied count
- Recent activity table:
  - Time
  - User
  - Door
  - Result
- Shortcuts:
  - Add user
  - Add door
  - Assign access
  - View access records

Shortcuts that change data are hidden for Viewer users.

The Active permissions card includes an `14 expiring in 7 days` note that links to Access Permissions with the Expiring filter active.

Optional/future enhancement: confirm whether the instructor approves this expiring-permissions shortcut.

### SCR03 — Users

- Search by name, user ID, or email.
- Status filter: All, Active, Inactive.
- Add user action hidden from Viewer users.
- Table columns:
  - Name
  - User ID
  - Email
  - Status
  - Actions
- Actions:
  - Edit
  - Deactivate
- Deactivated users remain in the list with `Inactive` status.

Future enhancement: sortable columns and pagination.

### SCR04 — User form

Fields:

- User ID
- Full name
- Email
- Department
- Status

Rules:

- Mark required fields explicitly.
- Validate before saving.
- Reject duplicate user IDs with an inline error.
- Preserve entered values after validation or server errors.
- Display Save and Cancel actions at the bottom.
- If the form has unsaved changes, Cancel asks `Discard changes?`.

### SCR05 — Doors

- Search by door ID, name, or location.
- Status filter: All, Active, Inactive.
- Add door action hidden from Viewer users.
- Table columns:
  - Door ID
  - Name
  - Location
  - Status
  - Actions
- Deactivate requires confirmation.

### SCR06 — Door form

Fields:

- Door ID
- Name
- Location
- Status

Rules:

- Duplicate door IDs show an inline error.
- Validate required fields before saving.
- Preserve entered values after errors.
- Save and Cancel behavior matches the user form.

### SCR07 — Access Permissions

- Filters:
  - User
  - Door
  - Status: Active, Expiring, Expired, Revoked
- Assign access action hidden from Viewer users.
- Table columns:
  - User
  - Door
  - Valid from
  - Valid until
  - Status
  - Actions
- Dates use the monospace font and show the minute.
- Expired and revoked rows are muted and cannot be revoked again.
- Revoke opens a confirmation dialog.

Optional/future enhancement: after revocation succeeds, show a short success toast with Undo for approximately eight seconds.

### SCR08 — Permission form

- User picker containing active users only.
- Door picker containing active doors only.
- Start date and time.
- End date and time.
- Plain-language confirmation summary, for example:
  - `Mina Aydın can open D-104 from 20 November 2026, 09:00 until 20 November 2026, 17:00.`
- Validation:
  - End time must be later than start time.
  - Overlapping active permission for the same user and door is rejected.
- The plain-language summary is confirmed before saving.

### SCR09 — Access Records

- Filters:
  - User
  - Door
  - Date range
  - Result: All, Granted, Denied
- Apply and Reset actions.
- Results table ordered newest first:
  - Timestamp
  - User
  - Door
  - Result
- Selecting a row opens a read-only detail panel.
- Records cannot be manually edited.

Optional/future enhancement: Export filtered results, subject to BRD scope and data-handling approval.

## Role behavior

### Administrator

Administrators can:

- View dashboard, users, doors, permissions, and records.
- Create and edit users and doors.
- Assign and revoke permissions.
- Deactivate users and doors.

### Viewer

Viewers can:

- View the dashboard.
- View users.
- View doors.
- View permissions.
- View access records.

All actions that change data must be hidden from Viewer users, not merely disabled. Backend authorization remains mandatory.

## Required states

### Loading

- Show placeholder rows or skeleton cards.
- Do not leave the page blank.

### Empty

- Show a clear sentence and one next action.
- Example: `No access records match your filters` with `Reset filters`.

### Error

- Explain what failed.
- Say whether entered values were retained.
- Provide Retry where an operation can be repeated.

### Success

- Use a short toast.
- Examples:
  - `User saved`
  - `Permission saved`
  - `User deactivated`

### Session expiry

- Return to Login.
- Show a session-expired message.
- Preserve unsaved data only when permitted by browser/session security rules.

### Confirmations

Use confirmation dialogs for:

- Revoking access
- Deactivating a user
- Deactivating a door
- Discarding unsaved changes

## Visual design

### Palette

- Base: `#0E0B16`
- Surface: `#181423`
- Border: `#2A2438`
- Primary body text: `#E5E7EB`
- Secondary text: `#9CA3AF`
- Violet text and links: `#A78BFA`
- Cyan glow/icon: `#22D3EE`
- Status colors: green, red, amber, and gray

A status must always include a word or icon in addition to color.

### Gradient

Use the primary gradient in only four places:

1. Logo / wordmark
2. Primary buttons
3. Active sidebar item
4. Dashboard hero card

The gradient is never placed behind tables or forms.

Primary-gradient endpoints:

- Violet: `#7C3AED`
- Teal/cyan: `#0E7490`
- Text: white

The proposed gradient contrast should be verified with an accessibility contrast checker. Cyan `#22D3EE` is reserved for glow and icons, not as primary text or gradient text.

### Typography and density

- Minimum body text: 14 px.
- Desktop layout: 1440 px design width.
- Door IDs and timestamps use monospace text.
- Tables remain compact enough to scan but retain clear row separation.
- Use one primary action per screen.

## Accessibility

- Full keyboard operation.
- Visible focus rings.
- Logical tab order.
- Esc closes dialogs.
- Every filter and form field has a visible label or accessible label.
- Table headers use semantic table markup.
- Interactive targets are at least 40 px where possible.
- Status never relies on color alone.
- Reduced-motion support is required for transitions.

## Heuristic-aligned behavior

- System status visibility: loading, success, failure, and empty states are explicit.
- Control and freedom: Cancel, Reset filters, and Undo support recovery.
- Consistency: shared table, filter, form, dialog, and message patterns.
- Error prevention: unique-ID checks, date validation, overlap validation, and confirmation summaries.
- Recognition over recall: user and door pickers show names alongside IDs.
- Flexibility: sorting and filtering support frequent tasks.
- Minimalism: no competing primary actions or unnecessary gradients.
- Help: Help is available in the sidebar, and field hints explain formats such as door IDs.

## Implementation boundaries

The first implementation can use synthetic data and mocks. The backend remains the authority for:

- Authentication
- Role enforcement
- Unique user and door IDs
- Permission overlap and validity
- Revocation
- Access records
- Viewer read-only behavior

The following additions are suggestions rather than required scope until approved:

- Undo after revoke
- Export filtered access records
- Sortable user/door tables
- Pagination
- Expiring-permissions dashboard shortcut
- Unsaved-change confirmation
- Session-expiry unsaved-data behavior
