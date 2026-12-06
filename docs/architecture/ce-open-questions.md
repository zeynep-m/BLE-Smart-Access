# CE open questions

Decisions the CE code does not make alone. Each has an owner and a current default, so nothing is blocked while it is decided.

| ID | Question | Owner | Current default |
|---|---|---|---|
| OQ-1 | **Second door within 60 s.** The one-credential rule refuses a second credential while the first is live, so opening door A and then door B within a minute fails. Options: free the slot when the door reports use; a new request supersedes the old one (with a rate limit); one credential for the doors in BLE range. | Umut | strict rule (tested) |
| OQ-2 | **Hands-free door selection.** With several doors in range and no tap, which door gets a credential, and when? Requesting at the door puts the network round trip in the access path. | Umut, Süleyman, SW | app requests for the door the user selects |
| OQ-3 | ~~Identifier types~~ **resolved**: u32 `bleId` in an 80-byte credential, per the merged contract (ADR-0002). | Umut, SW | — |
| OQ-4 | **Time of records queued across a power cut.** Handled with `time_source = server_receipt`; options to improve: persist a server time anchor per boot, or the optional RTC module from the report. | Sıla | receipt time + `time_source` |
| OQ-5 | **iOS background BLE.** Background scanning is restricted; doors may need an iBeacon frame. | SW, Süleyman | foreground app |
| OQ-6 | **Door key provisioning.** How the per-door key reaches the ESP32-C3 (USB tool at installation?) and NVS / Flash Encryption settings. | Süleyman, EEE | manual, not yet defined |
| OQ-7 | **BLE MTU** (SW-T5 now requires MTU exchange and long writes; to be measured on hardware). 80-byte credential (107 characters base64url), about 190-byte JSON request: ATT MTU negotiation or long write on the ESP32-C3. | EEE, SW | — |
| OQ-8 | ~~Authenticating the door on the revocation-list GET~~ **resolved with SW (SW-T35)**: the door sends `X-CE-Tag` (label `ce-revreq/v1` over bleId and nonce); the backend passes it as `request_tag` to the sign call, which refuses a wrong tag. | Sıla, SW | — |
| OQ-9 | **RSSI threshold.** First board measurements (6 Dec, laptop client, [results](ce-door-measurements.md)): mean −42.4 dBm at 0.5 m, −63.0 / -62.0 at 1 m (two runs), −65.0 at 2 m, −69.8 at 3 m, with 2.6–6.0 dB standard deviation from 1 m on. RSSI separates "at the door" from "a metre or more away" but not 1 m from 3 m. Still to do: calibrate with a phone (in hand / pocket / bag) at the installed door position (CE-T12, future work). | Süleyman, EEE | firmware −100 dBm (not enforced) until calibrated; backend door default −70 dBm |
| OQ-10 | **"Online verification" reading.** We authorize online at issuance and verify locally at the door (ADR-0003). If assessors mean a live backend check at the moment of entry, the design changes. Confirm with the advisor at AD-T1. | whole team | ADR-0003 |
| OQ-11 | **Internal service authentication.** Shared `X-Internal-Token` now; mTLS or a private Docker network for deployment? | SW, Umut | token + internal network |
| OQ-12 | **Fail-safe vs fail-secure (AD-T2).** Affects the relay wiring and what the door does at power loss; the CE logic is unaffected. | all, advisor | report table says fail-secure |
| OQ-13 | ~~Unsigned log-upload ack~~ **fixed**: found by the [MitM tests](ce-mitm-tests.md). The CE verify call returns `ack_tag` (label `ce-logack/v1`, bound to the batch), the backend passes it to the door as `X-CE-Tag`, and the door deletes records only for a valid tag and an `ackUpTo` within the batch it sent. Backend part: SW-T35 (#38). | CE, SW | — |
