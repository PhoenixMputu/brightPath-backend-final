import { Injectable } from '@nestjs/common';
import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';

/**
 * argon2id with the library defaults (64 MiB, 3 iterations, 4 lanes), above
 * the OWASP minimum. The parameters are stored in each hash, so they can be
 * raised later without breaking existing passwords.
 */
@Injectable()
export class PasswordService {
  /** Hash of a random value nobody knows, computed once on first use. */
  private dummyHash?: Promise<string>;

  hash(password: string): Promise<string> {
    return argon2.hash(password, { type: argon2.argon2id });
  }

  verify(hash: string, password: string): Promise<boolean> {
    return argon2.verify(hash, password);
  }

  /**
   * Does the work of a real `verify` and always returns false. Used when the
   * account does not exist, so the response time does not reveal it.
   */
  async verifyNothing(password: string): Promise<false> {
    this.dummyHash ??= this.hash(randomUUID());
    await argon2.verify(await this.dummyHash, password);
    return false;
  }
}
