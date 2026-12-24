import { describe, expect, it, beforeAll, spyOn } from 'bun:test';
import { Elysia } from 'elysia';
import { desc, eq } from 'drizzle-orm';
import { getTestJwtSecret } from '../tests/helpers/jwtTestHelper';
import { kycRoutes } from '../routes/kyc';
import { errorHandler } from '../middleware/errorHandler';
import { VALID_UUID } from '@akkuea/shared';
import { db } from '../db';
import { auditLog, kycDocuments, users } from '../db/schema';
import { kycRepository } from '../repositories/KYCRepository';
import { userRepository } from '../repositories/UserRepository';
import { NotificationService } from '../services/NotificationService';
import { auditService } from '../services/AuditService';
import jwt from 'jsonwebtoken';

const skipIfNoDatabase = !process.env.DATABASE_URL;
// Use a unique dummy address for KYC tests to avoid parallel test collisions with webhooks
const TEST_WALLET = 'GAKYCTESTWALLETXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
const NON_EXISTENT_USER_ID = crypto.randomUUID();
const NON_EXISTENT_DOC_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const JWT_SECRET = getTestJwtSecret();
const INTERNAL_KEY = process.env.INTERNAL_API_KEY || 'test-internal-api-key';
process.env.INTERNAL_API_KEY = INTERNAL_KEY;

function createApp() {
  return new Elysia().use(errorHandler).use(kycRoutes);
}

describe.skipIf(skipIfNoDatabase)('KYC Routes', () => {
  let testUserId = VALID_UUID;
  let testToken = '';

  /**
   * The upload route is rate-limited per wallet and every router in the process
   * shares one limiter, so each upload test signs in as its own wallet. That
   * keeps one test's requests from spending another test's budget (the
   * rate-limit test below needs a wallet of its own).
   */
  function uploadToken(): string {
    const wallet = `G${crypto.randomUUID().replace(/-/g, '').toUpperCase().padEnd(55, '0')}`;
    return jwt.sign({ id: testUserId, walletAddress: wallet }, JWT_SECRET);
  }

  beforeAll(async () => {
    if (!skipIfNoDatabase) {
      const user = await userRepository.getOrCreateByWallet(TEST_WALLET);
      testUserId = user.id;
      testToken = jwt.sign({ id: testUserId, walletAddress: TEST_WALLET }, JWT_SECRET);
    }
  });
  describe('GET /kyc/status/:userId', () => {
    it.skipIf(skipIfNoDatabase)('returns 404 for non-existent user (authorized)', async () => {
      const app = createApp();
      const matchingToken = jwt.sign(
        { id: NON_EXISTENT_USER_ID, walletAddress: 'GOTHER' },
        JWT_SECRET,
      );
      const response = await app.handle(
        new Request(`http://localhost/kyc/status/${NON_EXISTENT_USER_ID}`, {
          headers: { Authorization: `Bearer ${matchingToken}` },
        }),
      );
      expect(response.status).toBe(404);
      const body = (await response.json()) as {
        success?: boolean;
        error?: string;
        message?: string;
      };
      expect(body.error).toBe('NOT_FOUND');
      expect(body.message).toContain('User not found');
    });

    it.skipIf(skipIfNoDatabase)('returns 401 when no token is provided', async () => {
      const app = createApp();
      const response = await app.handle(new Request(`http://localhost/kyc/status/${testUserId}`));
      expect(response.status).toBe(401);
    });

    it.skipIf(skipIfNoDatabase)('returns 403 for a valid token for a different user', async () => {
      const app = createApp();
      const otherToken = jwt.sign(
        { id: NON_EXISTENT_USER_ID, walletAddress: 'GOTHER' },
        JWT_SECRET,
      );
      const response = await app.handle(
        new Request(`http://localhost/kyc/status/${testUserId}`, {
          headers: { Authorization: `Bearer ${otherToken}` },
        }),
      );
      expect(response.status).toBe(403);
    });

    it.skipIf(skipIfNoDatabase)('returns status and documents for existing user', async () => {
      const app = createApp();
      const response = await app.handle(
        new Request(`http://localhost/kyc/status/${testUserId}`, {
          headers: { Authorization: `Bearer ${testToken}` },
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        status: string;
        documents: unknown[];
      };
      expect(['pending', 'verified', 'rejected']).toContain(body.status);
      expect(Array.isArray(body.documents)).toBe(true);
    });
  });

  describe('POST /kyc/upload', () => {
    it('returns 400 when Content-Type is not multipart', async () => {
      const app = createApp();
      const response = await app.handle(
        new Request('http://localhost/kyc/upload', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${uploadToken()}`,
          },
          body: JSON.stringify({}),
        }),
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { message?: string };
      expect(body.message).toContain('multipart');
    });

    it('returns 400 when file is missing', async () => {
      const app = createApp();
      const formData = new FormData();
      formData.set('userId', testUserId);
      formData.set('documentType', 'passport');
      const response = await app.handle(
        new Request('http://localhost/kyc/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${uploadToken()}` },
          body: formData,
        }),
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { message?: string };
      expect(body.message).toContain('file');
    });

    it.skipIf(skipIfNoDatabase)('returns 400 for invalid file type (.exe)', async () => {
      const app = createApp();
      const formData = new FormData();
      formData.set('userId', testUserId);
      formData.set('documentType', 'passport');
      formData.set('file', new File(['fake'], 'virus.exe', { type: 'application/x-msdownload' }));
      const response = await app.handle(
        new Request('http://localhost/kyc/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${uploadToken()}` },
          body: formData,
        }),
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { message?: string };
      expect(body.message?.toLowerCase()).toMatch(/invalid file type|only pdf|jpg|png/);
    });

    it('returns 400 for a renamed EXE with a .pdf extension (magic-byte check)', async () => {
      // The file has a valid .pdf extension and MIME type but EXE magic bytes.
      // Without magic-byte validation this would have slipped through.
      const app = createApp();
      const formData = new FormData();
      formData.set('userId', testUserId);
      formData.set('documentType', 'passport');
      // MZ header - Windows PE executable
      const exeMagic = new Uint8Array([
        0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0xff, 0xff, 0x00,
        0x00,
      ]);
      formData.set('file', new File([exeMagic], 'passport.pdf', { type: 'application/pdf' }));
      const response = await app.handle(
        new Request('http://localhost/kyc/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${uploadToken()}` },
          body: formData,
        }),
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { message?: string };
      expect(body.message?.toLowerCase()).toMatch(/invalid file type|only pdf|jpg|png/);
    });

    it('returns 400 for a renamed ZIP with a .jpg extension (magic-byte check)', async () => {
      const app = createApp();
      const formData = new FormData();
      formData.set('userId', testUserId);
      formData.set('documentType', 'passport');
      // PK header - ZIP archive
      const zipMagic = new Uint8Array([
        0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00,
      ]);
      formData.set('file', new File([zipMagic], 'photo.jpg', { type: 'image/jpeg' }));
      const response = await app.handle(
        new Request('http://localhost/kyc/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${uploadToken()}` },
          body: formData,
        }),
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { message?: string };
      expect(body.message?.toLowerCase()).toMatch(/invalid file type|only pdf|jpg|png/);
    });

    it.skipIf(skipIfNoDatabase)('returns 400 for oversized file (over 10MB)', async () => {
      const app = createApp();
      const formData = new FormData();
      formData.set('userId', testUserId);
      formData.set('documentType', 'passport');
      const bigSize = 11 * 1024 * 1024;
      const bigBlob = new Blob([new Uint8Array(bigSize)]);
      formData.set('file', new File([bigBlob], 'large.pdf', { type: 'application/pdf' }));
      const response = await app.handle(
        new Request('http://localhost/kyc/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${uploadToken()}` },
          body: formData,
        }),
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { message?: string };
      expect(body.message?.toLowerCase()).toMatch(/size|10mb|limit/);
    });

    it.skipIf(skipIfNoDatabase)('returns 200 with documentId for valid PDF upload', async () => {
      const app = createApp();
      const formData = new FormData();
      formData.set('userId', testUserId);
      formData.set('documentType', 'passport');
      const pdfContent = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // %PDF
      formData.set('file', new File([pdfContent], 'id.pdf', { type: 'application/pdf' }));
      const response = await app.handle(
        new Request('http://localhost/kyc/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${uploadToken()}` },
          body: formData,
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { documentId?: string; submissionId?: string };
      expect(body.documentId).toBeDefined();
      expect(body.submissionId).toBeDefined();
    });
  });

  describe('GET /kyc/documents/:userId', () => {
    it.skipIf(skipIfNoDatabase)('returns 401 when no token is provided', async () => {
      const app = createApp();
      const response = await app.handle(
        new Request(`http://localhost/kyc/documents/${testUserId}`),
      );
      expect(response.status).toBe(401);
    });

    it.skipIf(skipIfNoDatabase)('returns 403 for a valid token for a different user', async () => {
      const app = createApp();
      const otherToken = jwt.sign(
        { id: NON_EXISTENT_USER_ID, walletAddress: 'GOTHER' },
        JWT_SECRET,
      );
      const response = await app.handle(
        new Request(`http://localhost/kyc/documents/${testUserId}`, {
          headers: { Authorization: `Bearer ${otherToken}` },
        }),
      );
      expect(response.status).toBe(403);
    });

    it.skipIf(skipIfNoDatabase)(
      'returns 404 for non-existent user when the token matches the requested userId',
      async () => {
        const app = createApp();
        const matchingToken = jwt.sign(
          { id: NON_EXISTENT_USER_ID, walletAddress: 'GOTHER' },
          JWT_SECRET,
        );
        const response = await app.handle(
          new Request(`http://localhost/kyc/documents/${NON_EXISTENT_USER_ID}`, {
            headers: { Authorization: `Bearer ${matchingToken}` },
          }),
        );
        expect(response.status).toBe(404);
        const body = (await response.json()) as { error?: string };
        expect(body.error).toBe('NOT_FOUND');
      },
    );
  });

  describe('POST /kyc/verify/:documentId', () => {
    it.skipIf(skipIfNoDatabase)('returns 404 for non-existent document', async () => {
      const app = createApp();
      const response = await app.handle(
        new Request(`http://localhost/kyc/verify/${NON_EXISTENT_DOC_ID}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_KEY },
          body: JSON.stringify({ verified: true }),
        }),
      );
      expect(response.status).toBe(404);
      const body = (await response.json()) as { error?: string };
      expect(body.error).toBe('NOT_FOUND');
    });

    it.skipIf(skipIfNoDatabase)('admin can approve document', async () => {
      const app = createApp();

      // 1. Upload a document first
      const formData = new FormData();
      formData.set('userId', testUserId);
      formData.set('documentType', 'passport');
      const pdfContent = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
      formData.set('file', new File([pdfContent], 'id.pdf', { type: 'application/pdf' }));

      const uploadRes = await app.handle(
        new Request('http://localhost/kyc/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${uploadToken()}` },
          body: formData,
        }),
      );
      if (uploadRes.status !== 200) {
        console.error('KYC UPLOAD FAIL:', uploadRes.status, await uploadRes.json());
      }
      expect(uploadRes.status).toBe(200);
      const uploadBody = (await uploadRes.json()) as { documentId: string };
      const documentId = uploadBody.documentId;

      // 2. Now verify it
      const response = await app.handle(
        new Request(`http://localhost/kyc/verify/${documentId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_KEY },
          body: JSON.stringify({ verified: true }),
        }),
      );
      if (response.status !== 200) {
        console.error('KYC VERIFY FAIL:', response.status, await response.json());
      }
      expect(response.status).toBe(200);
      const body = (await response.json()) as { success?: boolean };
      expect(body.success).toBe(true);
    });

    it.skipIf(skipIfNoDatabase)('admin can reject with reason', async () => {
      const app = createApp();

      // 1. Upload a document first
      const formData = new FormData();
      formData.set('userId', testUserId);
      formData.set('documentType', 'id_card');
      const pdfContent = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
      formData.set('file', new File([pdfContent], 'id.pdf', { type: 'application/pdf' }));

      const uploadRes = await app.handle(
        new Request('http://localhost/kyc/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${uploadToken()}` },
          body: formData,
        }),
      );
      expect(uploadRes.status).toBe(200);
      const uploadBody = (await uploadRes.json()) as { documentId: string };
      const documentId = uploadBody.documentId;

      // 2. Now reject it
      const response = await app.handle(
        new Request(`http://localhost/kyc/verify/${documentId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_KEY },
          body: JSON.stringify({ verified: false, notes: 'Document expired' }),
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { success?: boolean };
      expect(body.success).toBe(true);
    });

    it.skipIf(skipIfNoDatabase)(
      'rejects string booleans and missing verified with 400 and leaves document unchanged',
      async () => {
        const app = createApp();
        const wallet = `G${crypto.randomUUID().replace(/-/g, '').toUpperCase().padEnd(55, 'A')}`;
        const user = await userRepository.getOrCreateByWallet(wallet);
        await kycRepository.create({
          userId: user.id,
          type: 'proof_of_address',
          fileName: 'poa.pdf',
          fileUrl: `${user.id}/poa.pdf`,
          status: 'approved',
        });
        const doc = await kycRepository.create({
          userId: user.id,
          type: 'passport',
          fileName: 'passport.pdf',
          fileUrl: `${user.id}/passport.pdf`,
          status: 'pending',
        });

        const invalidPayloads = [
          { verified: 'false' },
          { verified: 'true' },
          {},
          { verified: false },
          { verified: false, notes: '   ' },
          { verified: true, notes: 'a'.repeat(1001) },
          { verified: true, actorWallet: 'not-a-stellar-address' },
        ];

        for (const payload of invalidPayloads) {
          const response = await app.handle(
            new Request(`http://localhost/kyc/verify/${doc.id}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-internal-api-key': INTERNAL_KEY,
              },
              body: JSON.stringify(payload),
            }),
          );
          expect(response.status).toBe(400);
        }

        const unchanged = await kycRepository.findById(doc.id);
        expect(unchanged?.status).toBe('pending');
        expect(unchanged?.reviewedAt).toBeNull();
      },
    );

    it.skipIf(skipIfNoDatabase)(
      'returns 409 when re-reviewing an already approved document without moving kycExpiresAt or sending a notification',
      async () => {
        const app = createApp();
        const wallet = `G${crypto.randomUUID().replace(/-/g, '').toUpperCase().padEnd(55, 'B')}`;
        const user = await userRepository.getOrCreateByWallet(wallet);
        await kycRepository.create({
          userId: user.id,
          type: 'proof_of_address',
          fileName: 'poa.pdf',
          fileUrl: `${user.id}/poa.pdf`,
          status: 'approved',
        });
        const doc = await kycRepository.create({
          userId: user.id,
          type: 'passport',
          fileName: 'passport.pdf',
          fileUrl: `${user.id}/passport.pdf`,
          status: 'pending',
        });

        const approvedNotifySpy = spyOn(
          NotificationService.prototype,
          'notifyVerificationApproved',
        ).mockResolvedValue({} as never);

        try {
          const first = await app.handle(
            new Request(`http://localhost/kyc/verify/${doc.id}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-internal-api-key': INTERNAL_KEY,
              },
              body: JSON.stringify({ verified: true }),
            }),
          );
          expect(first.status).toBe(200);
          expect(approvedNotifySpy).toHaveBeenCalledTimes(1);

          const userAfterFirst = await userRepository.findById(user.id);
          const originalExpiry = userAfterFirst?.kycExpiresAt?.getTime();
          expect(originalExpiry).toBeDefined();

          // Attempt to re-approve the already approved document
          const second = await app.handle(
            new Request(`http://localhost/kyc/verify/${doc.id}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-internal-api-key': INTERNAL_KEY,
              },
              body: JSON.stringify({ verified: true }),
            }),
          );
          expect(second.status).toBe(409);

          const userAfterSecond = await userRepository.findById(user.id);
          expect(userAfterSecond?.kycExpiresAt?.getTime()).toBe(originalExpiry);
          expect(approvedNotifySpy).toHaveBeenCalledTimes(1);
        } finally {
          approvedNotifySpy.mockRestore();
        }
      },
    );

    it.skipIf(skipIfNoDatabase)(
      'returns 409 when re-reviewing an already rejected document and sends no notification',
      async () => {
        const app = createApp();
        const wallet = `G${crypto.randomUUID().replace(/-/g, '').toUpperCase().padEnd(55, 'C')}`;
        const user = await userRepository.getOrCreateByWallet(wallet);
        const doc = await kycRepository.create({
          userId: user.id,
          type: 'national_id',
          fileName: 'id.pdf',
          fileUrl: `${user.id}/id.pdf`,
          status: 'pending',
        });

        const rejectedNotifySpy = spyOn(
          NotificationService.prototype,
          'notifyVerificationRejected',
        ).mockResolvedValue({} as never);

        try {
          const first = await app.handle(
            new Request(`http://localhost/kyc/verify/${doc.id}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-internal-api-key': INTERNAL_KEY,
              },
              body: JSON.stringify({ verified: false, notes: 'Blurry image' }),
            }),
          );
          expect(first.status).toBe(200);
          expect(rejectedNotifySpy).toHaveBeenCalledTimes(1);

          const second = await app.handle(
            new Request(`http://localhost/kyc/verify/${doc.id}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-internal-api-key': INTERNAL_KEY,
              },
              body: JSON.stringify({ verified: true }),
            }),
          );
          expect(second.status).toBe(409);
          expect(rejectedNotifySpy).toHaveBeenCalledTimes(1);
        } finally {
          rejectedNotifySpy.mockRestore();
        }
      },
    );

    it.skipIf(skipIfNoDatabase)(
      'records the real prior user KYC status (expired) in audit metadata',
      async () => {
        const app = createApp();
        const wallet = `G${crypto.randomUUID().replace(/-/g, '').toUpperCase().padEnd(55, 'D')}`;
        const user = await userRepository.getOrCreateByWallet(wallet);
        await db
          .update(users)
          .set({ kycStatus: 'expired', kycExpiresAt: new Date(Date.now() - 86_400_000) })
          .where(eq(users.id, user.id));

        await kycRepository.create({
          userId: user.id,
          type: 'proof_of_address',
          fileName: 'poa.pdf',
          fileUrl: `${user.id}/poa.pdf`,
          status: 'approved',
        });
        const doc = await kycRepository.create({
          userId: user.id,
          type: 'passport',
          fileName: 'renewed-passport.pdf',
          fileUrl: `${user.id}/renewed-passport.pdf`,
          status: 'pending',
        });

        const response = await app.handle(
          new Request(`http://localhost/kyc/verify/${doc.id}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-internal-api-key': INTERNAL_KEY,
            },
            body: JSON.stringify({ verified: true }),
          }),
        );
        expect(response.status).toBe(200);

        const logs = await db
          .select()
          .from(auditLog)
          .where(eq(auditLog.entityId, doc.id))
          .orderBy(desc(auditLog.createdAt))
          .limit(1);

        expect(logs.length).toBe(1);
        const metadata = logs[0]?.metadata as Record<string, unknown> | null;
        expect(metadata?.userKycStatusBefore).toBe('expired');
        expect(metadata?.userKycStatusAfter).toBe('approved');
      },
    );

    it.skipIf(skipIfNoDatabase)(
      'rolls back document and user updates when audit logging fails inside the transaction',
      async () => {
        const app = createApp();
        const wallet = `G${crypto.randomUUID().replace(/-/g, '').toUpperCase().padEnd(55, 'E')}`;
        const user = await userRepository.getOrCreateByWallet(wallet);
        await db.update(users).set({ kycStatus: 'expired' }).where(eq(users.id, user.id));

        const doc = await kycRepository.create({
          userId: user.id,
          type: 'passport',
          fileName: 'atomic-test.pdf',
          fileUrl: `${user.id}/atomic-test.pdf`,
          status: 'pending',
        });

        const auditSpy = spyOn(auditService, 'logAction').mockRejectedValueOnce(
          new Error('simulated audit write failure'),
        );
        const notifySpy = spyOn(
          NotificationService.prototype,
          'notifyVerificationApproved',
        ).mockResolvedValue({} as never);

        try {
          const response = await app.handle(
            new Request(`http://localhost/kyc/verify/${doc.id}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-internal-api-key': INTERNAL_KEY,
              },
              body: JSON.stringify({ verified: true }),
            }),
          );
          expect(response.status).toBe(500);

          const [docAfter] = await db
            .select()
            .from(kycDocuments)
            .where(eq(kycDocuments.id, doc.id));
          const [userAfter] = await db.select().from(users).where(eq(users.id, user.id));
          expect(docAfter?.status).toBe('pending');
          expect(userAfter?.kycStatus).toBe('expired');
          expect(notifySpy).not.toHaveBeenCalled();
        } finally {
          auditSpy.mockRestore();
          notifySpy.mockRestore();
        }
      },
    );
  });

  describe('GET /kyc/file/:documentId', () => {
    it.skipIf(skipIfNoDatabase)('returns 404 for non-existent document', async () => {
      const app = createApp();
      const response = await app.handle(
        new Request(`http://localhost/kyc/file/${NON_EXISTENT_DOC_ID}`, {
          headers: { Authorization: `Bearer ${testToken}` },
        }),
      );
      expect(response.status).toBe(404);
    });
  });

  describe('Rate limiting', () => {
    it('returns 429 after exceeding upload rate limit', async () => {
      const app = createApp();
      const formData = new FormData();
      formData.set('userId', testUserId);
      formData.set('documentType', 'passport');
      formData.set('file', new File(['x'], 'x.pdf', { type: 'application/pdf' }));

      let lastStatus = 0;
      for (let i = 0; i < 15; i++) {
        const response = await app.handle(
          new Request('http://localhost/kyc/upload', {
            method: 'POST',
            headers: { Authorization: `Bearer ${testToken}` },
            body: formData,
          }),
        );
        lastStatus = response.status;
        if (response.status === 429) break;
      }
      expect(lastStatus).toBe(429);
    });
  });

  describe('Required KYC document rules', () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

    async function createFreshUser() {
      const wallet = `G${crypto.randomUUID().replace(/-/g, '').toUpperCase().padEnd(55, '9')}`;
      const user = await userRepository.getOrCreateByWallet(wallet);
      const token = jwt.sign({ id: user.id, walletAddress: wallet }, JWT_SECRET);
      return { user, token, wallet };
    }

    async function uploadDoc(
      app: ReturnType<typeof createApp>,
      userId: string,
      documentType: string,
    ): Promise<string> {
      const wallet = `G${crypto.randomUUID().replace(/-/g, '').toUpperCase().padEnd(55, '8')}`;
      const token = jwt.sign({ id: userId, walletAddress: wallet }, JWT_SECRET);
      const formData = new FormData();
      formData.set('userId', userId);
      formData.set('documentType', documentType);
      formData.set(
        'file',
        new File([pdfBytes], `${documentType}.pdf`, { type: 'application/pdf' }),
      );
      const res = await app.handle(
        new Request('http://localhost/kyc/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: formData,
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { documentId: string };
      return body.documentId;
    }

    async function verifyDoc(
      app: ReturnType<typeof createApp>,
      documentId: string,
      verified: boolean,
      notes?: string,
    ) {
      const res = await app.handle(
        new Request(`http://localhost/kyc/verify/${documentId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_KEY },
          body: JSON.stringify(notes ? { verified, notes } : { verified }),
        }),
      );
      expect(res.status).toBe(200);
    }

    it.skipIf(skipIfNoDatabase)(
      'keeps user pending when only bank_statement or other is approved and reports missingSlots',
      async () => {
        const app = createApp();
        const { user, token } = await createFreshUser();

        const bankId = await uploadDoc(app, user.id, 'bank_statement');
        await verifyDoc(app, bankId, true);

        const otherId = await uploadDoc(app, user.id, 'other');
        await verifyDoc(app, otherId, true);

        const dbUser = await userRepository.findById(user.id);
        expect(dbUser?.kycStatus).toBe('pending');
        expect(dbUser?.kycExpiresAt).toBeNull();

        const statusRes = await app.handle(
          new Request(`http://localhost/kyc/status/${user.id}`, {
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
        expect(statusRes.status).toBe(200);
        const statusBody = (await statusRes.json()) as {
          status: string;
          missingSlots: string[];
        };
        expect(statusBody.status).toBe('pending');
        expect(statusBody.missingSlots).toEqual(['identity', 'proof_of_address']);
      },
    );

    it.skipIf(skipIfNoDatabase)(
      'approves user with 1-year expiry when identity and proof_of_address are approved, and other never replaces proof_of_address',
      async () => {
        const app = createApp();
        const { user, token } = await createFreshUser();

        const passportId = await uploadDoc(app, user.id, 'passport');
        await verifyDoc(app, passportId, true);

        // Still missing proof_of_address
        let statusRes = await app.handle(
          new Request(`http://localhost/kyc/status/${user.id}`, {
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
        let statusBody = (await statusRes.json()) as {
          status: string;
          missingSlots: string[];
          documents: { id: string; type: string }[];
        };
        expect(statusBody.status).toBe('pending');
        expect(statusBody.missingSlots).toEqual(['proof_of_address']);

        const poaId = await uploadDoc(app, user.id, 'proof_of_address');
        await verifyDoc(app, poaId, true);

        const approvedUser = await userRepository.findById(user.id);
        expect(approvedUser?.kycStatus).toBe('approved');
        expect(approvedUser?.kycExpiresAt).not.toBeNull();
        const oneYearMs = 365 * 24 * 60 * 60 * 1000;
        const deltaMs = approvedUser!.kycExpiresAt!.getTime() - Date.now();
        expect(deltaMs).toBeGreaterThan(oneYearMs - 2 * 86_400_000);
        expect(deltaMs).toBeLessThan(oneYearMs + 2 * 86_400_000);

        // Uploading `other` keeps user approved and does not replace proof_of_address
        const originalExpiry = approvedUser!.kycExpiresAt!.getTime();
        const otherId = await uploadDoc(app, user.id, 'other');
        expect(otherId).not.toBe(poaId);

        const afterOther = await userRepository.findById(user.id);
        expect(afterOther?.kycStatus).toBe('approved');
        expect(afterOther?.kycExpiresAt?.getTime()).toBe(originalExpiry);

        const docs = await kycRepository.findByUserId(user.id);
        expect(docs.map((d) => d.type).sort()).toEqual(['other', 'passport', 'proof_of_address']);

        statusRes = await app.handle(
          new Request(`http://localhost/kyc/status/${user.id}`, {
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
        statusBody = (await statusRes.json()) as {
          status: string;
          missingSlots: string[];
          documents: { id: string; type: string }[];
        };
        expect(statusBody.status).toBe('verified');
        expect(statusBody.missingSlots).toEqual([]);

        // Replacing passport moves user back to pending and clears kycExpiresAt
        const replacedPassportId = await uploadDoc(app, user.id, 'passport');
        expect(replacedPassportId).toBe(passportId);

        const afterReplace = await userRepository.findById(user.id);
        expect(afterReplace?.kycStatus).toBe('pending');
        expect(afterReplace?.kycExpiresAt).toBeNull();
      },
    );

    it.skipIf(skipIfNoDatabase)(
      'does not re-approve an expired user on supporting upload or submitKYC until a required document is reviewed',
      async () => {
        const app = createApp();
        const { user, token } = await createFreshUser();

        const passportId = await uploadDoc(app, user.id, 'passport');
        const poaId = await uploadDoc(app, user.id, 'proof_of_address');
        await verifyDoc(app, passportId, true);
        await verifyDoc(app, poaId, true);

        const pastExpiry = new Date(Date.now() - 86_400_000);
        await db
          .update(users)
          .set({ kycStatus: 'expired', kycExpiresAt: pastExpiry })
          .where(eq(users.id, user.id));

        // Uploading a supporting document must not re-approve
        const otherId = await uploadDoc(app, user.id, 'other');
        let dbUser = await userRepository.findById(user.id);
        expect(dbUser?.kycStatus).toBe('expired');

        // Approving that supporting document must not re-approve
        await verifyDoc(app, otherId, true);
        dbUser = await userRepository.findById(user.id);
        expect(dbUser?.kycStatus).toBe('expired');

        // Calling submitKYC must not re-approve
        const submitRes = await app.handle(
          new Request('http://localhost/kyc/submit', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ userId: user.id, documents: [] }),
          }),
        );
        expect(submitRes.status).toBe(200);
        dbUser = await userRepository.findById(user.id);
        expect(dbUser?.kycStatus).toBe('expired');

        // Replacing passport moves expired -> pending, and approving grants a fresh 1-year expiry
        const renewedPassportId = await uploadDoc(app, user.id, 'passport');
        dbUser = await userRepository.findById(user.id);
        expect(dbUser?.kycStatus).toBe('pending');

        await verifyDoc(app, renewedPassportId, true);
        dbUser = await userRepository.findById(user.id);
        expect(dbUser?.kycStatus).toBe('approved');
        expect(dbUser!.kycExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 300 * 86_400_000);
      },
    );

    it.skipIf(skipIfNoDatabase)(
      'enforces one current document per user and type at the database level',
      async () => {
        const { user } = await createFreshUser();
        await kycRepository.create({
          userId: user.id,
          type: 'passport',
          fileName: 'p1.pdf',
          fileUrl: `${user.id}/p1.pdf`,
          status: 'pending',
        });

        await expect(
          kycRepository.create({
            userId: user.id,
            type: 'passport',
            fileName: 'p2.pdf',
            fileUrl: `${user.id}/p2.pdf`,
            status: 'pending',
          }),
        ).rejects.toThrow();
      },
    );
  });
});

describe('KYC Verify Endpoint Auth Rules (Unit Tests)', () => {
  it('returns 401 when called with no authentication headers at all', async () => {
    const app = createApp();
    const response = await app.handle(
      new Request(`http://localhost/kyc/verify/${NON_EXISTENT_DOC_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ verified: true }),
      }),
    );
    expect(response.status).toBe(401);
  });

  it('returns 401 when called with an invalid internal API key', async () => {
    const app = createApp();
    const response = await app.handle(
      new Request(`http://localhost/kyc/verify/${NON_EXISTENT_DOC_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-api-key': 'invalid-key' },
        body: JSON.stringify({ verified: true }),
      }),
    );
    expect(response.status).toBe(401);
  });

  it('returns 401 when called with a user JWT', async () => {
    const app = createApp();
    const token = jwt.sign({ id: NON_EXISTENT_USER_ID, walletAddress: TEST_WALLET }, JWT_SECRET);
    const response = await app.handle(
      new Request(`http://localhost/kyc/verify/${NON_EXISTENT_DOC_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ verified: true }),
      }),
    );
    expect(response.status).toBe(401);
  });

  it('returns 400 when documentId is not a valid UUID', async () => {
    const app = createApp();
    const response = await app.handle(
      new Request('http://localhost/kyc/verify/not-a-uuid', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_KEY },
        body: JSON.stringify({ verified: true }),
      }),
    );
    expect(response.status).toBe(400);
  });

  it('returns 400 for non-boolean verified values or rejection without notes', async () => {
    const app = createApp();
    for (const payload of [
      { verified: 'false' },
      { verified: 'true' },
      {},
      { verified: false },
      { verified: false, notes: '   ' },
    ]) {
      const response = await app.handle(
        new Request(`http://localhost/kyc/verify/${NON_EXISTENT_DOC_ID}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_KEY },
          body: JSON.stringify(payload),
        }),
      );
      expect(response.status).toBe(400);
    }
  });

  it.skipIf(skipIfNoDatabase)('accepts internal API key', async () => {
    const app = createApp();
    const response = await app.handle(
      new Request(`http://localhost/kyc/verify/${NON_EXISTENT_DOC_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-api-key': INTERNAL_KEY },
        body: JSON.stringify({ verified: true }),
      }),
    );
    // With a missing document this should still reach auth then return 404
    expect([200, 404]).toContain(response.status);
  });

  it.skipIf(skipIfNoDatabase)(
    'accepts OPERATIONS_BACKEND_CREDENTIAL via x-internal-api-key',
    async () => {
      const origCred = process.env.OPERATIONS_BACKEND_CREDENTIAL;
      process.env.OPERATIONS_BACKEND_CREDENTIAL = 'test-ops-credential-123';
      try {
        const app = createApp();
        const response = await app.handle(
          new Request(`http://localhost/kyc/verify/${NON_EXISTENT_DOC_ID}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-internal-api-key': 'test-ops-credential-123',
            },
            body: JSON.stringify({ verified: true }),
          }),
        );
        expect([200, 404]).toContain(response.status);
      } finally {
        process.env.OPERATIONS_BACKEND_CREDENTIAL = origCred;
      }
    },
  );
});
