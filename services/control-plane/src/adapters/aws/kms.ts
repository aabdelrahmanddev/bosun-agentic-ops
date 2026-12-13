import { type KMSClient, SignCommand } from '@aws-sdk/client-kms';
import { PlatformError, SIGNING_ALGORITHM } from '@bosun/contracts';
import type { Signer } from '@bosun/core';

/**
 * Signs with an asymmetric KMS key of the cell (ECC_NIST_P256, `ECDSA_SHA_256`): approval tokens and bundle
 * manifests. The task role holds `kms:Sign` on both keys; the private key never leaves KMS.
 */
export class KmsSigner implements Signer {
  readonly keyId: string;
  readonly #client: KMSClient;

  constructor(client: KMSClient, keyArn: string) {
    this.#client = client;
    this.keyId = keyArn;
  }

  async sign(message: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
    const output = await this.#client.send(
      new SignCommand({
        KeyId: this.keyId,
        Message: message,
        MessageType: 'RAW',
        SigningAlgorithm: SIGNING_ALGORITHM,
      }),
      signal === undefined ? {} : { abortSignal: signal },
    );
    if (output.Signature === undefined) throw new PlatformError('internal', 'KMS returned no signature.');
    return output.Signature;
  }
}
