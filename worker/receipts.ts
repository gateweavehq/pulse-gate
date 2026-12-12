interface ReceiptDatabase {
  prepare(sql: string): {
    bind(...values: (string | number)[]): {
      first<T>(): Promise<T | null>;
    };
  };
}

interface ReceiptIdentity {
  jti: string;
  audience: string;
  actionHash: string;
}

/** Consume a verified receipt using the authenticated executor's identity and action digest. */
export async function consumeApprovalReceipt(
  db: ReceiptDatabase,
  { jti, audience, actionHash }: ReceiptIdentity,
  nowMs: number,
): Promise<boolean> {
  const result = await db.prepare(
    `UPDATE approval_receipts
     SET consumed_at = ?1
     WHERE jti = ?2 AND audience = ?3 AND action_hash = ?4
       AND issued_at <= ?1 AND expires_at > ?1 AND consumed_at IS NULL
     RETURNING jti`,
  ).bind(nowMs, jti, audience, actionHash).first<{ jti: string }>();
  // Success is the returned row, not meta.changes: D1 counts rows written by triggers there.
  return result?.jti === jti;
}
