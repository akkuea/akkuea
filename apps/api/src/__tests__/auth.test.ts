import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import { Elysia } from 'elysia';
import { authRoutes } from '../routes/auth';
import { Keypair } from '@stellar/stellar-sdk';
import { jwt } from '@elysiajs/jwt';
import { spyOn } from 'bun:test';
import { userRepository } from '../repositories/UserRepository';
import { errorHandler } from '../middleware/errorHandler';
import {
  challengeStore,
  formatSignInMessage,
  hashSep53Message,
  sweepExpiredChallenges,
} from '../controllers/AuthController';

function signSep53(keypair: Keypair, message: string): string {
  const signatureBuffer = keypair.sign(hashSep53Message(message));
  return Buffer.from(signatureBuffer).toString('base64');
}

describe('Auth Routes Integration Tests', () => {
  const app = new Elysia()
    .use(errorHandler)
    .use(
      jwt({
        name: 'jwt',
        secret: 'test-secret',
      }),
    )
    .use(authRoutes);

  let keypair: Keypair;
  let stellarAddress: string;
  let getOrCreateByWalletSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    keypair = Keypair.random();
    stellarAddress = keypair.publicKey();
    // Clear any leftover challenges between tests
    challengeStore.clear();
    getOrCreateByWalletSpy = spyOn(userRepository, 'getOrCreateByWallet').mockImplementation(
      async (address) =>
        ({
          id: '11111111-1111-1111-1111-111111111111',
          walletAddress: address,
          displayName: 'Mock User',
          createdAt: new Date(),
          updatedAt: new Date(),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as any,
    );
  });

  afterEach(() => {
    getOrCreateByWalletSpy.mockRestore();
  });

  it('POST /auth/challenge should return a nonce and app-scoped sign-in message', async () => {
    const response = await app.handle(
      new Request('http://localhost/auth/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress }),
      }),
    );

    const data = (await response.json()) as {
      nonce: string;
      message: string;
      expiresAt: number;
    };
    expect(response.status).toBe(200);
    expect(data.nonce).toBeDefined();
    expect(typeof data.nonce).toBe('string');
    expect(data.message).toBe(formatSignInMessage(data.nonce));
    expect(data.message).toContain('Akkuea');
    expect(data.message).toContain('sign-in');
    expect(data.message).toContain(data.nonce);
    expect(data.expiresAt).toBeDefined();
  });

  it('POST /auth/session should return JWT for valid SEP-53 signature of the issued message', async () => {
    const challengeRes = await app.handle(
      new Request('http://localhost/auth/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress }),
      }),
    );
    const { message } = (await challengeRes.json()) as {
      nonce: string;
      message: string;
    };

    const signature = signSep53(keypair, message);

    const sessionRes = await app.handle(
      new Request('http://localhost/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress, signature }),
      }),
    );

    expect(sessionRes.status).toBe(200);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sessionData = (await sessionRes.json()) as { token: string; user: any };
    expect(sessionData.token).toBeDefined();
    expect(sessionData.user.walletAddress).toBe(stellarAddress);
  });

  it('POST /auth/session should reject a signature produced by another key', async () => {
    const challengeRes = await app.handle(
      new Request('http://localhost/auth/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress }),
      }),
    );
    const { message } = (await challengeRes.json()) as {
      nonce: string;
      message: string;
    };

    const badKeypair = Keypair.random();
    const badSignature = signSep53(badKeypair, message);

    const sessionRes = await app.handle(
      new Request('http://localhost/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress, signature: badSignature }),
      }),
    );

    expect(sessionRes.status).toBe(401);
  });

  it('POST /auth/session should reject a SEP-53 signature of a different message', async () => {
    await app.handle(
      new Request('http://localhost/auth/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress }),
      }),
    );

    const wrongMessageSignature = signSep53(keypair, 'Akkuea sign-in: wrong-nonce');

    const sessionRes = await app.handle(
      new Request('http://localhost/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress, signature: wrongMessageSignature }),
      }),
    );

    expect(sessionRes.status).toBe(401);
  });

  it('POST /auth/session should reject raw-bytes signatures that do not use SEP-53', async () => {
    const challengeRes = await app.handle(
      new Request('http://localhost/auth/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress }),
      }),
    );
    const { nonce, message } = (await challengeRes.json()) as {
      nonce: string;
      message: string;
    };

    for (const rawPayload of [nonce, message]) {
      const rawSignature = Buffer.from(keypair.sign(Buffer.from(rawPayload))).toString('base64');
      const sessionRes = await app.handle(
        new Request('http://localhost/auth/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ stellarAddress, signature: rawSignature }),
        }),
      );
      expect(sessionRes.status).toBe(401);
    }
  });

  it('POST /auth/session should reject request without a challenge', async () => {
    const signature = signSep53(keypair, formatSignInMessage('fake-nonce'));

    const sessionRes = await app.handle(
      new Request('http://localhost/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress, signature }),
      }),
    );

    expect(sessionRes.status).toBe(401);
  });

  it('POST /auth/session should reject expired challenge', async () => {
    const challengeRes = await app.handle(
      new Request('http://localhost/auth/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress }),
      }),
    );
    const { nonce, message } = (await challengeRes.json()) as {
      nonce: string;
      message: string;
    };

    challengeStore.set(stellarAddress, { nonce, message, expiresAt: Date.now() - 1000 });

    const signature = signSep53(keypair, message);

    const sessionRes = await app.handle(
      new Request('http://localhost/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress, signature }),
      }),
    );

    expect(sessionRes.status).toBe(401);
    const body = (await sessionRes.json()) as { error: string };
    expect(body.error).toBe('CHALLENGE_EXPIRED');
  });

  it('POST /auth/session should reject reuse of a consumed challenge', async () => {
    const challengeRes = await app.handle(
      new Request('http://localhost/auth/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress }),
      }),
    );
    const { message } = (await challengeRes.json()) as {
      nonce: string;
      message: string;
    };

    const signature = signSep53(keypair, message);

    const firstRes = await app.handle(
      new Request('http://localhost/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress, signature }),
      }),
    );
    expect(firstRes.status).toBe(200);

    const secondRes = await app.handle(
      new Request('http://localhost/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress, signature }),
      }),
    );

    expect(secondRes.status).toBe(401);
    const body = (await secondRes.json()) as { error: string };
    expect(body.error).toBe('CHALLENGE_NOT_FOUND');
  });

  it('POST /auth/challenge should reject invalid Stellar address format', async () => {
    const sessionRes = await app.handle(
      new Request('http://localhost/auth/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress: 'INVALID_ADDRESS' }),
      }),
    );

    expect(sessionRes.status).toBe(400);
  });

  it('POST /auth/session should reject a signature longer than a base64 Ed25519 signature', async () => {
    const oversizedSignature = 'A'.repeat(200);

    const sessionRes = await app.handle(
      new Request('http://localhost/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress, signature: oversizedSignature }),
      }),
    );

    expect(sessionRes.status).toBe(400);
  });

  it('challenge store shrinks after expiry via sweepExpiredChallenges (fake clock)', () => {
    const fakeNow = Date.now();
    challengeStore.set('EXPIRED_ADDRESS', {
      nonce: 'expired-nonce',
      message: formatSignInMessage('expired-nonce'),
      expiresAt: fakeNow - 1000,
    });
    challengeStore.set('VALID_ADDRESS', {
      nonce: 'valid-nonce',
      message: formatSignInMessage('valid-nonce'),
      expiresAt: fakeNow + 1000,
    });
    expect(challengeStore.size).toBe(2);

    const removed = sweepExpiredChallenges(fakeNow);

    expect(removed).toBe(1);
    expect(challengeStore.size).toBe(1);
    expect(challengeStore.has('EXPIRED_ADDRESS')).toBe(false);
    expect(challengeStore.has('VALID_ADDRESS')).toBe(true);
  });

  it('POST /auth/challenge should reject a new address once the outstanding challenge cap is reached', async () => {
    const now = Date.now();
    for (let i = 0; i < 10_000; i++) {
      challengeStore.set(`synthetic-address-${i}`, {
        nonce: 'synthetic',
        message: formatSignInMessage('synthetic'),
        expiresAt: now + 60_000,
      });
    }

    const response = await app.handle(
      new Request('http://localhost/auth/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stellarAddress }),
      }),
    );

    expect(response.status).toBe(429);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('TOO_MANY_CHALLENGES');
  });
});
