import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { base64url, errors, jwtVerify, SignJWT } from "jose";
import { approvalReceiptLifetimeMs, issueApprovalReceipt, type PolicyDatabase, type PolicyApproval, type VerifiedApproval } from "./issuance.js";
import { verifyApprovalPasskey } from "./passkeys.js";
import { consumeApprovalReceipt } from "./receipts.js";

type ApprovalDatabase = Parameters<typeof issueApprovalReceipt>[0] & Parameters<typeof consumeApprovalReceipt>[0];
type ApprovalSnapshot = Omit<VerifiedApproval, "newCounter">;

interface ApprovalTokenConfig {
  issuer: string;
  keyId: string;
}

const algorithm = "Ed25519";
const tokenType = "pulsegate-approval+jwt";

/** The handler must load the snapshot for the authenticated approver from server state. */
export async function approveWithPasskey(
  db: ApprovalDatabase,
  response: AuthenticationResponseJSON,
  snapshot: ApprovalSnapshot,
  config: ApprovalTokenConfig & { origin: string; rpID: string; privateKey: CryptoKey },
  clock = Date.now,
): Promise<string | null> {
  const { challenge, credential } = snapshot;
  const verified = await verifyApprovalPasskey(response, {
    challenge: challenge.nonce,
    origin: config.origin,
    rpID: config.rpID,
    userHandle: credential.userHandle,
    credential: { ...credential, publicKey: Uint8Array.from(base64url.decode(credential.publicKey)) },
  });
  if (!verified) return null;

  const jti = crypto.randomUUID();
  const nowMs = clock();
  const committed = await issueApprovalReceipt(db, { ...snapshot, ...verified }, jti, nowMs);
  if (!committed) return null;

  return signReceipt(challenge, jti, nowMs, config);
}

export async function approveByPolicy(db: PolicyDatabase, ruleId: string,
  approval: Omit<PolicyApproval, "proposal">, proposal: (token: string) => PolicyApproval["proposal"],
  config: ApprovalTokenConfig & { privateKey: CryptoKey }, nowMs: number) {
  const jti = crypto.randomUUID();
  const token = await signReceipt(approval.challenge, jti, nowMs, config, ruleId);
  return issueApprovalReceipt(db, { ...approval, proposal: proposal(token) }, jti, nowMs);
}

function signReceipt(challenge: VerifiedApproval["challenge"], jti: string, nowMs: number,
  config: ApprovalTokenConfig & { privateKey: CryptoKey }, policy?: string) {
  return new SignJWT({ act: challenge.actionHash, nonce: challenge.nonce, ...(policy && { policy }),
    ...(challenge.practice && { practice: true }),
    ...(challenge.demo && { demo: true }),
    ...(challenge.presence && { presence: challenge.presence }) })
    .setProtectedHeader({ alg: algorithm, typ: tokenType, kid: config.keyId })
    .setIssuer(config.issuer)
    .setAudience(challenge.audience)
    .setJti(jti)
    .setIssuedAt(Math.floor(nowMs / 1000))
    .setExpirationTime(Math.floor((nowMs + approvalReceiptLifetimeMs) / 1000))
    .sign(config.privateKey);
}

/** Expected identity and digest come from the authenticated executor and its validated action. */
export async function redeemSignedApproval(
  db: ApprovalDatabase,
  token: string,
  expected: { audience: string; actionHash: string; requirePresence?: boolean; practice?: boolean; demo?: boolean },
  config: ApprovalTokenConfig & { publicKey: CryptoKey },
  clock = Date.now,
  onExpired?: () => void,
): Promise<boolean> {
  let jti: string;
  let expiresAt: number;
  try {
    const { payload, protectedHeader } = await jwtVerify(token, config.publicKey, {
      issuer: config.issuer,
      audience: expected.audience,
      algorithms: [algorithm],
      typ: tokenType,
      maxTokenAge: approvalReceiptLifetimeMs / 1000,
      currentDate: new Date(clock()),
      requiredClaims: ["act", "nonce", "jti", "exp"],
    });
    if (
      (payload.practice === true) !== !!expected.practice
      || (payload.demo === true) !== !!expected.demo
      || (expected.requirePresence && !payload.presence)
      || protectedHeader.kid !== config.keyId || payload.aud !== expected.audience
      || payload.act !== expected.actionHash || typeof payload.nonce !== "string" || !payload.nonce
      || typeof payload.jti !== "string" || !payload.jti || typeof payload.exp !== "number"
    ) return false;
    jti = payload.jti;
    expiresAt = payload.exp * 1000;
  } catch (error) {
    if (error instanceof errors.JWTExpired && error.claim === "exp") onExpired?.();
    return false;
  }

  const nowMs = clock();
  if (nowMs >= expiresAt) {
    onExpired?.();
    return false;
  }
  return consumeApprovalReceipt(db, { ...expected, jti }, nowMs);
}
