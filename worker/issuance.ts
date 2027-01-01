interface Statement {
  bind(...values: (string | number | null)[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<WriteResult>;
}
export interface WriteResult { success: boolean; meta: { changes: number } }

export interface PolicyDatabase {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<WriteResult[]>;
}
export interface PolicyApproval {
  challenge: VerifiedApproval["challenge"];
  approverId: string;
  proposal: Statement;
}

interface IssuanceDatabase {
  prepare(sql: string): {
    bind(...values: (string | number)[]): {
      first<T>(): Promise<T | null>;
    };
  };
}

export interface VerifiedApproval {
  challenge: { id: string; nonce: string; actionHash: string; audience: string;
    practice?: boolean;
    demo?: boolean;
    presence?: { method: "smartspectra" | "smartspectra-server"; challenge: string[]; verifiedAt: number } };
  credential: { id: string; publicKey: string; userHandle: string; counter: number };
  newCounter: number;
}

export const approvalReceiptLifetimeMs = 120_000;

/** Commit a guarded policy proposal or the exact snapshot verified by the passkey ceremony. */
export async function issueApprovalReceipt(
  db: IssuanceDatabase | PolicyDatabase,
  approval: VerifiedApproval | PolicyApproval,
  jti: string,
  nowMs: number,
): Promise<boolean> {
  if ("proposal" in approval) {
    const { proposal, challenge, approverId } = approval;
    if (!("batch" in db)) throw new Error("Policy issuance requires a transaction");
    // The deferred proposal FK allows the guarded insert to run first. A lost
    // race leaves both following SELECTs empty, and any error rolls back all three.
    const [, , receipt] = await db.batch([
      proposal,
      db.prepare(`INSERT INTO challenges
        (id, action_hash, summary, nonce, prompt, status, created_at, expires_at, approval_audience)
        SELECT challenge_id, action_hash, summary, ?, 'policy', 'approved', ?, ?, ?
        FROM staging_proposals WHERE challenge_id = ?`)
        .bind(challenge.nonce, nowMs, nowMs + approvalReceiptLifetimeMs, challenge.audience, challenge.id),
      db.prepare(`INSERT INTO approval_receipts
        (jti, challenge_id, audience, action_hash, issued_at, expires_at, approver_id)
        SELECT ?, id, approval_audience, action_hash, created_at, expires_at, ? FROM challenges WHERE id = ?`)
        .bind(jti, approverId, challenge.id),
    ]);
    return receipt.meta.changes === 1;
  }
  const { challenge, credential, newCounter } = approval;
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
