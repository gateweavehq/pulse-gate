interface ReceiptDatabase {
  prepare(sql: string): {
    bind(...values: (string | number)[]): {
      run(): Promise<{ success: boolean; meta: { changes: number } }>;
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
       AND issued_at <= ?1 AND expires_at > ?1 AND consumed_at IS NULL`,
  ).bind(nowMs, jti, audience, actionHash).run();
  return result.success && result.meta.changes === 1;
}
