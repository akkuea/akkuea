import { Elysia } from 'elysia';
import { z } from 'zod';
import { KYCController } from '../controllers/KYCController';
import { ApiError } from '../errors/ApiError';
import { rateLimit, walletKeyGenerator, authPlugin } from '../middleware';
import { isInternalOperationsAuthorized } from '../utils/internalOperationsAuth';
import { safeEqual } from '../utils/safeEqual';

const MAX_VERIFY_NOTES_LENGTH = 1000;
const STELLAR_ADDRESS_REGEX = /^G[A-Z2-7]{55}$/;

export const verifyDocumentParamsSchema = z.object({
  documentId: z.guid('documentId must be a valid UUID'),
});

/**
 * Validation schema for POST /kyc/verify/:documentId.
 * - `verified` must be a strict boolean (never coerced from strings).
 * - `notes` is an optional trimmed string up to 1000 characters, and is
 *   required (non-empty) when `verified` is `false` so every rejection
 *   records a clear reason for the user and audit trail.
 * - `actorWallet` is an optional Stellar public key.
 */
export const verifyDocumentBodySchema = z
  .object({
    verified: z.boolean(),
    notes: z.string().trim().max(MAX_VERIFY_NOTES_LENGTH).optional(),
    actorWallet: z
      .string()
      .regex(STELLAR_ADDRESS_REGEX, 'actorWallet must be a valid Stellar public key')
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.verified && (!data.notes || data.notes.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['notes'],
        message: 'notes is required when rejecting a KYC document',
      });
    }
  });

const DOCUMENT_TYPES = [
  'passport',
  'id_card',
  'proof_of_address',
  'other',
  'national_id',
  'drivers_license',
  'bank_statement',
  'tax_document',
] as const;

function isApiErrorLike(e: unknown): e is { statusCode: number; code: string; message: string } {
  return (
    typeof e === 'object' &&
    e !== null &&
    'statusCode' in e &&
    'code' in e &&
    typeof (e as { statusCode: unknown }).statusCode === 'number' &&
    typeof (e as { code: unknown }).code === 'string'
  );
}

/** Accepts Elysia's set object; we only assign numeric status codes. */
type SetStatus = { status?: number | string };

function handleKycError(error: unknown, set: SetStatus) {
  if (error instanceof ApiError || isApiErrorLike(error)) {
    const err = error as { statusCode: number; code: string; message: string };
    set.status = err.statusCode;
    if (err.statusCode >= 500) {
      console.error('KYC request failed', error);
      return {
        success: false,
        error: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      };
    }
    return { success: false, error: err.code, message: err.message };
  }
  set.status = 500;
  console.error('KYC request failed', error);
  return {
    success: false,
    error: 'INTERNAL_ERROR',
    message: 'An unexpected error occurred',
  };
}

// User-scoped routes (require JWT + ownership)
const userScoped = new Elysia()
  .use(authPlugin)
  .get(
    '/status/:userId',
    async ({ params: { userId }, set, getAuthenticatedUser }) => {
      try {
        const { id } = await getAuthenticatedUser();
        if (id !== userId) throw new ApiError(403, 'FORBIDDEN', 'Access denied');
        return await KYCController.getKYCStatus(userId);
      } catch (error) {
        return handleKycError(error, set);
      }
    },
    {
      detail: {
        summary: 'Get KYC status',
        description: 'Retrieve the KYC verification status for a user',
        tags: ['KYC'],
      },
    },
  )
  .post(
    '/submit',
    async ({ body, set, getAuthenticatedUser }) => {
      try {
        const { id } = await getAuthenticatedUser();
        const payload = body as {
          userId: string;
          documents: {
            type: 'passport' | 'id_card' | 'proof_of_address' | 'other';
            documentUrl: string;
          }[];
        };
        if (payload.userId !== id) throw new ApiError(403, 'FORBIDDEN', 'Access denied');
        return await KYCController.submitKYC(payload);
      } catch (error) {
        return handleKycError(error, set);
      }
    },
    {
      beforeHandle: [rateLimit({ keyGenerator: walletKeyGenerator })],
      detail: {
        summary: 'Submit KYC',
        description: 'Submit KYC verification documents for a user',
        tags: ['KYC'],
      },
    },
  )
  .get(
    '/documents/:userId',
    async ({ params: { userId }, set, getAuthenticatedUser }) => {
      try {
        const { id } = await getAuthenticatedUser();
        if (id !== userId) throw new ApiError(403, 'FORBIDDEN', 'Access denied');
        return await KYCController.getUserDocuments(userId);
      } catch (error) {
        return handleKycError(error, set);
      }
    },
    {
      detail: {
        summary: 'Get user documents',
        description: 'Retrieve uploaded KYC documents for a user',
        tags: ['KYC'],
      },
    },
  );

// Unauthenticated routes (require JWT but no ownership)
const jwtScoped = new Elysia()
  .use(authPlugin)
  .post(
    '/upload',
    async ({ body, request, set, getAuthenticatedUser }) => {
      try {
        const { id: authenticatedUserId } = await getAuthenticatedUser();
        const contentType = request.headers.get('content-type') ?? '';
        if (!contentType.includes('multipart/form-data')) {
          set.status = 400;
          return {
            success: false,
            error: 'BAD_REQUEST',
            message: 'Content-Type must be multipart/form-data',
          };
        }

        const formData = body as Record<string, unknown>;
        const file = formData.file;
        const requestedUserId = formData.userId;
        const documentType = formData.documentType;

        if (
          requestedUserId !== undefined &&
          (typeof requestedUserId !== 'string' || requestedUserId !== authenticatedUserId)
        ) {
          throw new ApiError(403, 'FORBIDDEN', 'Access denied');
        }
        if (!documentType || typeof documentType !== 'string') {
          set.status = 400;
          return { success: false, error: 'BAD_REQUEST', message: 'documentType is required' };
        }
        if (!DOCUMENT_TYPES.includes(documentType as (typeof DOCUMENT_TYPES)[number])) {
          set.status = 400;
          return {
            success: false,
            error: 'BAD_REQUEST',
            message:
              'documentType must be one of: passport, id_card, proof_of_address, other, national_id, drivers_license, bank_statement, tax_document',
          };
        }

        if (!file || !(file instanceof File)) {
          set.status = 400;
          return { success: false, error: 'BAD_REQUEST', message: 'file is required' };
        }

        const fileItem = file as File;
        const result = await KYCController.uploadDocument(authenticatedUserId, documentType, {
          name: fileItem.name,
          type: fileItem.type,
          size: fileItem.size,
          arrayBuffer: () => fileItem.arrayBuffer(),
        });

        set.status = 200;
        return { documentId: result.documentId, submissionId: result.submissionId };
      } catch (error) {
        return handleKycError(error, set);
      }
    },
    {
      beforeHandle: [rateLimit({ keyGenerator: walletKeyGenerator })],
      detail: {
        summary: 'Upload KYC document',
        description: 'Upload a KYC document file (multipart/form-data)',
        tags: ['KYC'],
      },
    },
  )
  .get(
    '/file/:documentId',
    async ({ params: { documentId }, set, getAuthenticatedUser, headers }) => {
      try {
        const operatorAuthorized = isInternalOperationsAuthorized(
          headers as Record<string, string | undefined>,
        );
        if (!operatorAuthorized) {
          const { id } = await getAuthenticatedUser();
          const ownerId = await KYCController.getDocumentOwnerId(documentId);
          if (ownerId !== id) throw new ApiError(403, 'FORBIDDEN', 'Access denied');
        }
        const { buffer, contentType, fileName } = await KYCController.getDocumentFile(documentId);
        set.headers['Content-Type'] = contentType;
        set.headers['Content-Disposition'] = `inline; filename="${fileName}"`;
        return new Response(new Uint8Array(buffer), {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Content-Disposition': `inline; filename="${fileName}"`,
          },
        });
      } catch (error) {
        const body = handleKycError(error, set);
        return new Response(JSON.stringify(body), {
          status: typeof set.status === 'number' ? set.status : 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    },
    {
      detail: {
        summary: 'Get document file',
        description: 'Retrieve a KYC document file by its document ID',
        tags: ['KYC'],
      },
    },
  );
// Internal-only routes (require INTERNAL_API_KEY header and reject user JWTs)
const internalScoped = new Elysia().post(
  '/verify/:documentId',
  async ({ params: { documentId }, body, set, headers }) => {
    try {
      // Reject requests bearing a user JWT
      if (headers['authorization']) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Internal key required');
      }

      const key = headers['x-internal-api-key'];
      const expected = process.env.INTERNAL_API_KEY;
      const isOpsAuthorized = isInternalOperationsAuthorized(
        headers as Record<string, string | undefined>,
      );
      const isApiKeyAuthorized = safeEqual(key, expected);

      if (!expected && !process.env.OPERATIONS_BACKEND_CREDENTIAL) {
        console.error(
          'Neither INTERNAL_API_KEY nor OPERATIONS_BACKEND_CREDENTIAL is configured for /kyc/verify',
        );
        throw new ApiError(500, 'INTERNAL_SERVER_ERROR', 'Internal key configuration missing');
      }
      if (!isApiKeyAuthorized && !isOpsAuthorized) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Internal key required');
      }

      const parsedParams = verifyDocumentParamsSchema.safeParse({ documentId });
      if (!parsedParams.success) {
        throw ApiError.badRequest(
          parsedParams.error.issues[0]?.message ?? 'Invalid documentId parameter',
        );
      }

      const parsedBody = verifyDocumentBodySchema.safeParse(body);
      if (!parsedBody.success) {
        throw ApiError.badRequest(
          parsedBody.error.issues[0]?.message ?? 'Invalid verification payload',
        );
      }

      const verifyBody = parsedBody.data;
      return await KYCController.verifyDocument(
        parsedParams.data.documentId,
        { verified: verifyBody.verified, notes: verifyBody.notes },
        verifyBody.actorWallet,
      );
    } catch (error) {
      return handleKycError(error, set);
    }
  },
  {
    detail: {
      summary: 'Verify a document',
      description: 'Verify or reject a KYC document (internal API key required)',
      tags: ['KYC'],
    },
  },
);

export const kycRoutes = new Elysia({ prefix: '/kyc' })
  .use(userScoped)
  .use(jwtScoped)
  .use(internalScoped);
