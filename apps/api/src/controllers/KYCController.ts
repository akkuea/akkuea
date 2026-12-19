import type { KycDocument } from '@akkuea/shared';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import type { DbTransaction } from '../db/types';
import { kycDocuments, users } from '../db/schema/users';
import { ApiError } from '../errors/ApiError';
import { kycRepository } from '../repositories/KYCRepository';
import { userRepository } from '../repositories/UserRepository';
import { storageService, StorageService } from '../services/StorageService';
import { NotificationService } from '../services/NotificationService';
import { auditService } from '../services/AuditService';

const DOCUMENT_TYPE_MAP = {
  passport: 'passport' as const,
  id_card: 'national_id' as const,
  national_id: 'national_id' as const,
  proof_of_address: 'proof_of_address' as const,
  other: 'proof_of_address' as const, // map 'other' to proof_of_address
} satisfies Record<string, 'passport' | 'national_id' | 'proof_of_address'>;

type DocTypeApi = 'passport' | 'id_card' | 'proof_of_address' | 'other';

function toDbDocumentType(
  type: string,
):
  | 'passport'
  | 'national_id'
  | 'drivers_license'
  | 'proof_of_address'
  | 'bank_statement'
  | 'tax_document' {
  const mapped = DOCUMENT_TYPE_MAP[type as DocTypeApi];
  if (mapped) return mapped;
  if (['drivers_license', 'bank_statement', 'tax_document'].includes(type)) {
    return type as 'drivers_license' | 'bank_statement' | 'tax_document';
  }
  return 'proof_of_address';
}

function toKycDocumentForResponse(doc: {
  id: string;
  userId: string;
  type: string;
  fileName: string;
  fileUrl: string;
  status: string;
  rejectionReason: string | null;
  uploadedAt: Date;
  reviewedAt: Date | null;
}): KycDocument & { documentUrl: string } {
  return {
    id: doc.id,
    userId: doc.userId,
    type: doc.type as KycDocument['type'],
    fileName: doc.fileName,
    fileUrl: doc.fileUrl,
    status: doc.status as KycDocument['status'],
    rejectionReason: doc.rejectionReason ?? undefined,
    uploadedAt: doc.uploadedAt.toISOString(),
    reviewedAt: doc.reviewedAt?.toISOString(),
    documentUrl: `/kyc/file/${doc.id}`,
  };
}

export class KYCController {
  static async getKYCStatus(userId: string): Promise<{
    status: 'pending' | 'verified' | 'rejected' | 'expired';
    kycExpiresAt?: string;
    documents: (KycDocument & { documentUrl: string })[];
  }> {
    try {
      const user = await userRepository.findById(userId);
      if (!user) {
        throw ApiError.notFound('User not found');
      }

      const dbStatus = await kycRepository.getUserKycStatus(userId);
      const docs = await kycRepository.findByUserId(userId);

      // Surface 'expired' distinctly so clients can show a re-verification prompt
      const statusMap = {
        not_started: 'pending' as const,
        pending: 'pending' as const,
        approved: 'verified' as const,
        rejected: 'rejected' as const,
        expired: 'expired' as const,
      };
      const status = dbStatus ? statusMap[dbStatus] : 'pending';

      const documents = docs.map((d) => toKycDocumentForResponse(d));
      const kycExpiresAt = user.kycExpiresAt ? user.kycExpiresAt.toISOString() : undefined;
      return { status, kycExpiresAt, documents };
    } catch (e) {
      if (e instanceof ApiError) throw e;
      console.error('Failed to fetch KYC status', e);
      throw ApiError.internal('Failed to fetch KYC status');
    }
  }

  /**
   * Upload a single KYC document (multipart). Replaces existing document of same type for the user (REQ duplicate upload).
   */
  static async uploadDocument(
    userId: string,
    documentType: string,
    file: { name: string; type: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> },
    storage: StorageService = storageService,
  ): Promise<{ documentId: string; submissionId: string }> {
    try {
      const user = await userRepository.findById(userId);
      if (!user) {
        throw ApiError.notFound('User not found');
      }

      // Size first: cheap check and correct error for oversized uploads before
      // spending CPU on magic-byte inspection of multi-megabyte payloads.
      const sizeCheck = StorageService.isAllowedFileSize(file.size);
      if (!sizeCheck.allowed) {
        throw ApiError.badRequest(sizeCheck.error!);
      }

      const buffer = Buffer.from(await file.arrayBuffer());

      const typeCheck = await StorageService.isAllowedFileType(file.name, file.type, buffer);
      if (!typeCheck.allowed) {
        throw ApiError.badRequest(typeCheck.error!);
      }

      const ext = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')) : '.pdf';
      const dbDocType = toDbDocumentType(documentType);

      const existing = await kycRepository.findByUserIdAndType(userId, dbDocType);
      let documentId: string;

      if (existing) {
        await storage.deleteByRelativePath(existing.fileUrl);
        const stored = await storage.store(buffer, userId, ext, existing.id);
        await kycRepository.update(existing.id, {
          fileName: stored.storedFileName,
          fileUrl: stored.relativePath,
          status: 'pending',
          rejectionReason: null,
          reviewedAt: null,
        });
        documentId = existing.id;
      } else {
        const stored = await storage.store(buffer, userId, ext);
        const doc = await kycRepository.create({
          userId,
          type: dbDocType,
          fileName: stored.storedFileName,
          fileUrl: stored.relativePath,
          status: 'pending',
        });
        documentId = doc.id;
      }

      await kycRepository.updateUserKycStatus(userId, 'pending');

      return {
        documentId,
        submissionId: userId,
      };
    } catch (e) {
      if (e instanceof ApiError) throw e;
      console.error('Failed to upload KYC document', e);
      throw ApiError.internal('Failed to upload document');
    }
  }

  static async submitKYC(_data: {
    userId: string;
    documents: {
      type: 'passport' | 'id_card' | 'proof_of_address' | 'other';
      documentUrl: string;
    }[];
  }): Promise<{ submissionId: string }> {
    const user = await userRepository.findById(_data.userId);
    if (!user) {
      throw ApiError.notFound('User not found');
    }
    const docs = await kycRepository.findByUserId(_data.userId);
    const submissionId = _data.userId;
    if (docs.length > 0) {
      await kycRepository.updateUserKycStatus(_data.userId, 'pending');
    }
    return { submissionId };
  }

  static async verifyDocument(
    documentId: string,
    data: { verified: boolean; notes?: string },
    actorWallet?: string,
  ): Promise<{ success: boolean }> {
    try {
      const outcome = await db.transaction(async (tx: DbTransaction) => {
        const docRows = await tx
          .select()
          .from(kycDocuments)
          .where(eq(kycDocuments.id, documentId))
          .for('update')
          .limit(1);
        const doc = docRows[0];
        if (!doc) {
          throw ApiError.notFound('Document not found');
        }
        if (doc.status !== 'pending') {
          throw ApiError.conflict(
            `Document has already been ${doc.status} and cannot be reviewed again`,
          );
        }

        const userRows = await tx
          .select({ kycStatus: users.kycStatus })
          .from(users)
          .where(eq(users.id, doc.userId))
          .for('update')
          .limit(1);
        const userBeforeStatus = userRows[0]?.kycStatus;

        const beforeDoc = {
          status: doc.status,
          rejectionReason: doc.rejectionReason,
          reviewedAt: doc.reviewedAt,
        };
        const status: 'approved' | 'rejected' = data.verified ? 'approved' : 'rejected';
        const reviewedAt = new Date();
        const rejectionReason = status === 'rejected' ? (data.notes ?? null) : null;

        const updatedDocs = await tx
          .update(kycDocuments)
          .set({
            status,
            rejectionReason,
            reviewedAt,
          })
          .where(and(eq(kycDocuments.id, documentId), eq(kycDocuments.status, 'pending')))
          .returning();

        if (updatedDocs.length === 0) {
          throw ApiError.conflict('Document has already been reviewed');
        }

        const allDocs = await tx
          .select()
          .from(kycDocuments)
          .where(eq(kycDocuments.userId, doc.userId));
        const anyRejected = allDocs.some((d) => d.status === 'rejected');
        const allApproved = allDocs.length > 0 && allDocs.every((d) => d.status === 'approved');

        let userAfterStatus: 'rejected' | 'approved' | undefined;
        let notificationType: 'approved' | 'rejected' | null = null;

        if (anyRejected) {
          userAfterStatus = 'rejected';
          notificationType = 'rejected';
          await tx
            .update(users)
            .set({
              kycStatus: 'rejected',
              updatedAt: new Date(),
            })
            .where(eq(users.id, doc.userId));
        } else if (allApproved) {
          userAfterStatus = 'approved';
          notificationType = 'approved';
          // KYC approval is valid for 1 year from today
          const expiresAt = new Date();
          expiresAt.setFullYear(expiresAt.getFullYear() + 1);
          await tx
            .update(users)
            .set({
              kycStatus: 'approved',
              kycExpiresAt: expiresAt,
              kycReminderSentFor: null,
              updatedAt: new Date(),
            })
            .where(eq(users.id, doc.userId));
        }

        const afterDoc = {
          status,
          rejectionReason,
          reviewedAt,
        };

        const actor = actorWallet || 'system';
        const actionName = data.verified ? 'kyc.approve' : 'kyc.reject';

        await auditService.logAction(
          {
            actor,
            action: actionName,
            entityType: 'kyc_document',
            entityId: documentId,
            beforeValue: beforeDoc as unknown as Record<string, unknown>,
            afterValue: afterDoc as unknown as Record<string, unknown>,
            metadata: {
              userId: doc.userId,
              notes: data.notes ?? null,
              ...(userBeforeStatus && userAfterStatus
                ? { userKycStatusBefore: userBeforeStatus, userKycStatusAfter: userAfterStatus }
                : {}),
            },
          },
          tx,
        );

        return { userId: doc.userId, notificationType };
      });

      // Send notifications only after the transaction has committed
      const notificationService = new NotificationService();
      if (outcome.notificationType === 'rejected') {
        await notificationService.notifyVerificationRejected(
          outcome.userId,
          data.notes ||
            'Your verification documents were rejected. Please resubmit with correct information.',
          'IN_APP',
        );
      } else if (outcome.notificationType === 'approved') {
        await notificationService.notifyVerificationApproved(outcome.userId, 'IN_APP');
      }

      return { success: true };
    } catch (e) {
      if (e instanceof ApiError) throw e;
      console.error('Failed to verify KYC document', e);
      throw ApiError.internal('Failed to verify document');
    }
  }

  static async getUserDocuments(
    userId: string,
  ): Promise<(KycDocument & { documentUrl: string })[]> {
    try {
      const user = await userRepository.findById(userId);
      if (!user) {
        throw ApiError.notFound('User not found');
      }
      const docs = await kycRepository.findByUserId(userId);
      return docs.map((d) => toKycDocumentForResponse(d));
    } catch (e) {
      if (e instanceof ApiError) throw e;
      console.error('Failed to fetch user KYC documents', e);
      throw ApiError.internal('Failed to fetch user documents');
    }
  }

  /**
   * Serve document file by ID (REQ-009 URL for frontend).
   */
  static async getDocumentFile(
    documentId: string,
  ): Promise<{ buffer: Buffer; contentType: string; fileName: string }> {
    try {
      const doc = await kycRepository.findById(documentId);
      if (!doc) {
        throw ApiError.notFound('Document not found');
      }

      const buffer = await storageService.readByRelativePath(doc.fileUrl);
      const ext = doc.fileName.slice(doc.fileName.lastIndexOf('.')).toLowerCase();
      const contentType =
        ext === '.pdf' ? 'application/pdf' : ext === '.png' ? 'image/png' : 'image/jpeg';

      return { buffer, contentType, fileName: doc.fileName };
    } catch (e) {
      if (e instanceof ApiError) throw e;
      console.error('Failed to get KYC document file', e);
      throw ApiError.internal('Failed to get document file');
    }
  }

  static async getDocumentOwnerId(documentId: string): Promise<string> {
    const doc = await kycRepository.findById(documentId);
    if (!doc) throw ApiError.notFound('Document not found');
    return doc.userId;
  }
}
