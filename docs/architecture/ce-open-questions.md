# CE open questions

Decisions the CE code does not make alone. Each has an owner and a current default, so nothing is blocked while it is decided.

| ID | Question | Owner | Current default |
|---|---|---|---|
| OQ-1 | **Second door within 60 s.** The one-credential rule refuses a second credential while the first is live, so opening door A and then door B within a minute fails. Options: free the slot when the door reports use; a new request supersedes the old one (with a rate limit); one credential for the doors in BLE range. | Umut | strict rule (tested) |
| OQ-2 | **Hands-free door selection.** With several doors in range and no tap, which door gets a credential, and when? Requesting at the door puts the network round trip in the access path. | Umut, Süleyman, SW | app requests for the door the user selects |
| OQ-3 | ~~Identifier types~~ **resolved by ADR-0002**: UUIDs in a 104-byte credential. | Umut, SW | — |
| OQ-4 | **Time of records queued across a power cut.** Handled with `time_source = server_receipt`; options to improve: persist a server time anchor per boot, or the optional RTC module from the report. | Sıla | receipt time + `time_source` |
| OQ-5 | **iOS background BLE.** Background scanning is restricted; doors may need an iBeacon frame. | SW, Süleyman | foreground app |
| OQ-6 | **Door key provisioning.** How the per-door key reaches the ESP32-C3 (USB tool at installation?) and NVS / Flash Encryption settings. | Süleyman, EEE | manual, not yet defined |
| OQ-7 | **BLE MTU.** 104-byte credential, about 230-byte JSON request: ATT MTU negotiation or long write on the ESP32-C3. | EEE, SW | — |
| OQ-8 | **Authenticating the door on the revocation-list GET.** The list is signed and bound to the door's fresh nonce (cannot be forged or replayed), but anyone can still read which user ids are on it. Option: the door MACs `"GET <path> <nonce>"`. | Sıla, SW | unauthenticated read |
| OQ-9 | **RSSI threshold.** −70 dBm is a placeholder; calibrate on the assembled door, phone in hand / pocket / bag (CE-T12). | Süleyman, EEE | −70 dBm |
| OQ-10 | **"Online verification" reading.** We authorize online at issuance and verify locally at the door (ADR-0003). If assessors mean a live backend check at the moment of entry, the design changes. Confirm with the advisor at AD-T1. | whole team | ADR-0003 |
| OQ-11 | **Internal service authentication.** Shared `X-Internal-Token` now; mTLS or a private Docker network for deployment? | SW, Umut | token + internal network |
| OQ-12 | **Fail-safe vs fail-secure (AD-T2).** Affects the relay wiring and what the door does at power loss; the CE logic is unaffected. | all, advisor | report table says fail-secure |
| OQ-13 | **Unsigned log-upload ack.** An attacker on the door's Wi-Fi can drop an upload and answer `ack_up_to`, and the door deletes records nobody stored ([MitM tests](ce-mitm-tests.md)). Options: CE signs the ack with the door key, bound to the batch, and the door ignores an unsigned ack or one beyond the highest sequence it sent; or HTTPS with a pinned certificate on the door. | CE, SW | unsigned (known gap, `xfail` test) |
