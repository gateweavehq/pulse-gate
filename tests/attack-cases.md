# Attack demo cases (each must fail when its guard is removed)
1. 1-cent tamper: approve pay 1.00, submit pay 1.01 same token -> refused (hash differs).
2. Replay: same token twice -> second refused (single-use jti store).
3. Expiry: token after exp -> refused (fake clock in tests).
4. No pulse: still image / looped video -> no approval; show openly that
   virtual cameras can inject, hence passkey + PulseGate layering.
5. Submit the same presence nonce twice concurrently. Only one write succeeds.
   A nonce aged 120,001 ms is refused even with a fresh completion time.
6. Move the result to a second proposal with the same digest, or submit it
   with another approver's companion key. Both fail.
7. Skip the check or sign a challenge omitting the record ID and hash.
   Neither attempt creates a receipt. Expiry during signing also blocks issuance.
8. Submit low attention, then retry the spent nonce as ok. Both fail and
   the proposal stays pending. A 1.5 s face gap pauses the companion for 10 s.
9. Match a rule while explicitly requiring presence or sending €100.
   Both requests stay pending. €99.99 can qualify under the same rule.
