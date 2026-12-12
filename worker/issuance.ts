interface IssuanceDatabase {
  prepare(sql: string): {
    bind(...values: (string | number)[]): {
      first<T>(): Promise<T | null>;
    };
  };
}

export interface VerifiedApproval {
  challenge: { id: string; nonce: string; actionHash: string; audience: string };
  credential: { id: string; publicKey: string; userHandle: string; counter: number };
  newCounter: number;
}

export const approvalReceiptLifetimeMs = 120_000;

/** Commit the same challenge and credential snapshot used by the verifier. */
export async function issueApprovalReceipt(
  db: IssuanceDatabase,
  { challenge, credential, newCounter }: VerifiedApproval,
  jti: string,
  nowMs: number,
): Promise<boolean> {
  const receipt = await db.prepare(
    `INSERT INTO approval_receipts
       (jti, challenge_id, audience, action_hash, issued_at, expires_at, credential_id, verified_counter)
     SELECT ?1, c.id, c.approval_audience, c.action_hash, ?2, ?3, p.id, ?4
     FROM challenges c JOIN approval_passkeys p ON p.id = c.approval_credential_id
     WHERE c.id = ?5 AND c.status = 'pending' AND c.created_at <= ?2 AND c.expires_at > ?2
       AND c.nonce = ?6 AND c.action_hash = ?7 AND c.approval_audience = ?8
       AND p.id = ?9 AND p.public_key = ?10 AND p.user_handle = ?11
       AND p.counter = ?12 AND p.revoked_at IS NULL
       AND (?4 > p.counter OR (?4 = 0 AND p.counter = 0))
     ON CONFLICT DO NOTHING
     RETURNING jti`,
  ).bind(
    jti, nowMs, nowMs + approvalReceiptLifetimeMs, newCounter,
    challenge.id, challenge.nonce, challenge.actionHash, challenge.audience,
    credential.id, credential.publicKey, credential.userHandle, credential.counter,
  ).first<{ jti: string }>();
  return receipt?.jti === jti;
}
