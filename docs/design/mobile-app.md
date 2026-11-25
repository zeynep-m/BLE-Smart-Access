# Mobile app UI specification

## Status

Approved design direction for planning and implementation. Optional, future, and backend-dependent behavior is identified below.

## Purpose

The mobile app gives a signed-in user one primary job: open an authorized door. Secondary jobs are reviewing assigned access and reviewing personal access history.

## Core principles

- One main job per screen.
- Home is primarily an unlock screen.
- Action results remain visible until the person dismisses them or until the specified timeout.
- Every status uses color, an icon, and a word.
- Mobile door IDs use the same names and identifiers as the admin dashboard.

## Navigation

### Authenticated navigation

Use a bottom tab bar with four tabs:

1. Home
2. My Access
3. History
4. Profile

### Help

- Help is available from Profile.
- Every denied or error state provides a `Get help` link.

### Pre-authentication navigation

Before login, the app exposes only:

- Welcome
- Login
- One-time permission setup

## Screens

### Welcome and login

Welcome and login use:

- Project logo
- Email field
- Password field with Show/Hide control
- One primary Log in button
- Optional Face ID/fingerprint toggle for future logins

Rules:

- Show inline validation for invalid or empty email values.
- Keep entered email after a failed login.
- A deactivated account receives a clear account-deactivated message.
- Failed credentials use plain language and do not expose private account details.

### First-launch permission setup

Use two or three short setup steps:

1. Bluetooth
2. Location, only if the operating system requires location for BLE scanning
3. Optional biometric setup or confirmation, if it belongs to the selected launch scope

Each step contains:

- One icon
- One sentence explaining why the permission is needed
- One primary action

If a permission is declined:

- Do not block the rest of the app.
- Show a calm explanation on Home.
- Provide a button that opens system settings.

### Home

#### Header

- Greeting
- Bluetooth status chip

#### Primary unlock control

- Large circular unlock button
- Nearest assigned door name below or beside the control
- Door ID below the name
- Target diameter: approximately 200 px
- Screen-reader label example:
  - `Hold to open Main entrance, door D-104`

#### Nearby and recent doors

Below the primary control, show a horizontal or stacked row of other nearby or recent doors.

The dashboard and mobile app use the same door IDs.

#### Expiring banner

If access is expiring soon, show an amber banner when the app opens.

The first version does not include push notifications.

#### Help link

Place a small `How it works` link near the bottom of Home.

### Unlock flow

The unlock control must use the following states.

#### Searching

- Slow pulse animation
- Text: `Looking for your door…`
- No action is required while searching

#### In range

- Ring is complete
- Text: `Hold to open`
- Press and hold for approximately 0.5 seconds
- Short press must not trigger unlocking

#### Confirming

- This state is shown only for doors marked sensitive.
- Use the standard system Face ID or fingerprint prompt.
- Do not replace the platform authentication prompt with a custom credential prompt.

#### Opening

- Spinning or static ring depending on reduced-motion preference
- Text: `Opening…`
- Show a visible Cancel button

#### Granted

- Green ring and check icon
- Text: `Door opened`
- Status includes icon and word
- The result remains visible until tapped away or dismissed
- Timeout: approximately five seconds, if the person does not tap it away

#### Denied

- Red ring and icon
- Short general reason
- Clear next action
- Provide:
  - `See details`, opening History
  - `Get help`, opening Help or a denial help route

The general reason must not reveal exact security details on the unlock screen. Examples:

- `You don't have access to this door right now`
- `This permission is no longer active`
- `We could not verify this door`

The exact denial reason belongs in History after login.

### My Access

Show a card list of the user's assigned doors.

Each card contains:

- Door name
- Door ID
- Location
- Valid-from date and time
- Valid-until date and time
- Status badge:
  - Active
  - Expiring soon
  - Expired
  - Revoked

Permissions are read-only.

Selecting a card opens details with:

- Full schedule
- Door information
- Status and expiry information
- `Contact administrator`

The Contact administrator action must show real contact information:

- Administrator name, or
- Email, or
- Phone number

Use a real route or confirmation action. Do not use a placeholder contact address.

### History

Show the user's own access attempts grouped by day.

Each row contains:

- Door name
- Door ID
- Time to the second
- Granted or Denied badge

Filters:

- All
- Granted
- Denied

The exact reason for each denial is shown in History after login.

Rows are read-only and should not expose another user's activity.

### Profile and settings

Profile contains:

- Name
- User ID
- Email

Settings include:

- Biometric confirmation toggle
- Haptics toggle
- Reduce animations toggle
- `Open automatically when I'm near` toggle, default off
- Help
- Contact administrator
- Logout

Sensitive biometric policy remains part of the security rules:

- Optional for general doors
- Required for doors marked sensitive by the admin

### Help

Help contains:

- Short `How it works` sequence:
  1. Turn on Bluetooth
  2. Go to the door
  3. Hold to open
- Common problems and fixes
- Administrator contact information

## Special states

### Bluetooth off or permission denied

Show a calm card with one primary action:

- Bluetooth off: `Open Bluetooth settings`
- Permission denied: `Open app settings`

### Out of range

- Dim the unlock button.
- Show `Move closer to the door`.

### No internet

Show:

- `Connection needed to verify your access`
- Retry button

### No doors assigned

Show:

- `No doors assigned yet. Contact your administrator.`

### Expiring soon

Show an amber banner on Home.

The first version has no push notifications.

### Revoked or expired

- Dim the affected door.
- The denial message names the next step.
- Expired and revoked entries remain visible in My Access with their status.

## Security and privacy

- Unlock attempts are authorization decisions made by the backend and applicable policy service.
- Denied messages stay general on-screen.
- Exact denial reasons are available in History after login.
- Optional biometric confirmation applies only when enabled and applicable.
- Sensitive doors require biometric confirmation even if the general setting is disabled.
- Automatic sign-out occurs after inactivity.
- Access rules are always checked by the backend.
- The app must not show credentials or raw BLE payloads.

## Visual design

### Palette

- Base: `#0E0B16`
- Surface: `#181423`
- Primary gradient endpoints:
  - Violet: `#7C3AED`
  - Teal/cyan: `#0E7490`
- Primary text: `#E5E7EB`
- Secondary text and hints: `#9CA3AF` or lighter
- Violet text and links: `#A78BFA`
- Cyan ring/glow/icon: `#22D3EE`
- Granted/green: `#34D399`
- Denied/red: `#F87171`
- Warning/amber: `#FBBF24`
- Expired/revoked: gray

Cyan is not used behind text. Lime is not used.

### Gradient placement

Use the gradient only on the main unlock button.

Verify the primary button text contrast with an accessibility contrast checker. The goal is at least 5.4:1 where possible.

### Status treatment

Never use color alone.

Granted, denied, opening, expired, and revoked states must include:

- A distinctive icon or ring
- A clear word
- Any essential next action

### Typography

- Secondary text and hints are `#9CA3AF` or lighter.
- Door IDs and exact timestamps use monospace text.
- Text must scale with the system font size.
- Unlock-button labels may wrap instead of clipping.

## Accessibility

- Reduced motion:
  - Replace pulse animations with a static ring.
  - Replace spinners with a static ring and text label.
- Minimum touch targets: 48 px.
- Main unlock button: approximately 200 px.
- Screen-reader labels describe the door and action.
- Text scales with the system font size.
- Haptics and sound are optional.
- Status never relies on color alone.

## Heuristic-aligned behavior

- Control and freedom: Cancel during opening and dismissible results.
- Error prevention: press-and-hold and sensitive-door biometrics.
- Help and documentation: Help and real administrator contact routes.
- Error recovery: every denial names a next step.
- Accessibility: reduced motion, contrast, targets, labels, and text scaling.

## Implementation boundaries

The first implementation may use synthetic account, door, and access data.

Backend or policy integration is required for:

- Authentication
- Automatic inactivity sign-out
- Door assignment
- Permission validity and revocation
- Credential issuance and verification
- Denial reasons and History visibility
- Sensitive-door biometric policy
- Offline behavior

The first version does not require push notifications.
