import { createPublicKey, sign } from 'node:crypto'
import {
  canonicalRelease,
  validateReleaseManifest,
  type ReleaseManifest,
  type SignedRelease
} from '../../packages/shared/signed-release-verify'

export {
  canonicalRelease,
  validateReleaseManifest,
  verifySignedRelease,
  type ReleaseFile,
  type ReleaseManifest,
  type ReleaseTarget,
  type SignedRelease
} from '../../packages/shared/signed-release-verify'

export function signRelease(
  payload: ReleaseManifest,
  keyId: string,
  privateKey: string | Buffer
): SignedRelease {
  validateReleaseManifest(payload)
  if (!/^[a-f0-9]{24}$/.test(keyId) || createPublicKey(privateKey).asymmetricKeyType !== 'ed25519') {
    throw new Error('更新签名密钥无效')
  }
  return {
    keyId,
    payload,
    signature: sign(null, Buffer.from(canonicalRelease(payload)), privateKey).toString('base64')
  }
}
