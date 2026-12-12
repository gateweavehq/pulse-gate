# Attack demo cases (each must fail when its guard is removed)
1. 1-cent tamper: approve pay 1.00, submit pay 1.01 same token -> refused (hash differs).
2. Replay: same token twice -> second refused (single-use jti store).
3. Expiry: token after exp -> refused (fake clock in tests).
4. No pulse: still image / looped video -> no approval; show openly that
   virtual cameras can inject, hence passkey + PulseGate layering.
