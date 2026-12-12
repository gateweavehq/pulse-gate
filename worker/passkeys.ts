import {
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type WebAuthnCredential,
} from "@simplewebauthn/server";
import { decodeClientDataJSON } from "@simplewebauthn/server/helpers";

interface ApprovalPasskeyContext {
  challenge: string;
  origin: string;
  rpID: string;
  userHandle: string;
  credential: WebAuthnCredential;
}

/** Only accept WebAuthn ceremonies performed in the relying party's own context. */
export function isTopLevelPasskeyResponse(clientDataJSON: string): boolean {
  try {
    const { crossOrigin, topOrigin } = decodeClientDataJSON(clientDataJSON);
    return (crossOrigin === undefined || crossOrigin === false) && topOrigin === undefined;
  } catch {
    return false;
  }
}

/** Verify an assertion against the challenge and credential selected by the server. */
export async function verifyApprovalPasskey(
  response: AuthenticationResponseJSON,
  context: ApprovalPasskeyContext,
): Promise<{ newCounter: number } | null> {
  try {
    if (response.id !== context.credential.id) return null;
    const { userHandle } = response.response;
    if (userHandle != null && userHandle !== context.userHandle) return null;

    const { crossOrigin, topOrigin } = decodeClientDataJSON(response.response.clientDataJSON);
    if ((crossOrigin !== undefined && crossOrigin !== false) || topOrigin !== undefined) return null;

    const result = await verifyAuthenticationResponse({
      response,
      credential: context.credential,
      expectedChallenge: context.challenge,
      expectedOrigin: context.origin,
      expectedRPID: context.rpID,
      requireUserVerification: true,
    });
    if (!result.verified || !result.authenticationInfo.userVerified) return null;
    return { newCounter: result.authenticationInfo.newCounter };
  } catch {
    return null;
  }
}
