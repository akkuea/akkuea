import {
  KYC_SLOT_NAMES,
  slotForDocumentType,
  type KycRequiredSlot,
} from '../config/kycRequirements';

export type UserKycStatus = 'not_started' | 'pending' | 'approved' | 'rejected' | 'expired';

export interface KycStatusDocument {
  type: string;
  status: 'pending' | 'approved' | 'rejected';
  uploadedAt: Date;
}

export interface ComputeKycStatusInput {
  documents: KycStatusDocument[];
  currentStatus: UserKycStatus;
  /**
   * True only when an operator has just reviewed (approved or rejected) a
   * document that fills a required slot. Only such a review may grant
   * approval to a user who is not already approved.
   */
  requiredDocumentReviewed: boolean;
}

/** The newest document in each required slot. Missing slots are absent. */
export function currentDocumentsBySlot(
  documents: KycStatusDocument[],
): Partial<Record<KycRequiredSlot, KycStatusDocument>> {
  const result: Partial<Record<KycRequiredSlot, KycStatusDocument>> = {};
  for (const doc of documents) {
    const slot = slotForDocumentType(doc.type);
    if (!slot) continue;
    const existing = result[slot];
    if (!existing || doc.uploadedAt.getTime() >= existing.uploadedAt.getTime()) {
      result[slot] = doc;
    }
  }
  return result;
}

export function missingKycSlots(documents: KycStatusDocument[]): KycRequiredSlot[] {
  const bySlot = currentDocumentsBySlot(documents);
  return KYC_SLOT_NAMES.filter((slot) => !bySlot[slot]);
}

/**
 * Derive the user KYC status from their documents.
 *
 *   - rejected: a required slot's current document is rejected
 *   - approved: every required slot has an approved current document
 *   - pending: anything else
 *
 * Approval is a decision of a human reviewer, so it is never granted by an
 * upload or a submit. A user who is not already approved only becomes approved
 * when a required document was just reviewed. In particular an `expired` user
 * whose old documents are still approved stays `expired` until an operator
 * reviews a required document again.
 */
export function computeKycStatus(input: ComputeKycStatusInput): UserKycStatus {
  const { documents, currentStatus, requiredDocumentReviewed } = input;
  if (documents.length === 0) {
    if (currentStatus === 'not_started' || currentStatus === 'expired') {
      return currentStatus;
    }
    return 'pending';
  }

  const bySlot = currentDocumentsBySlot(documents);
  const slotDocs = KYC_SLOT_NAMES.map((slot) => bySlot[slot]);

  let derived: UserKycStatus;
  if (slotDocs.some((d) => d?.status === 'rejected')) {
    derived = 'rejected';
  } else if (slotDocs.every((d) => d?.status === 'approved')) {
    derived = 'approved';
  } else {
    derived = 'pending';
  }

  if (derived === 'approved' && !requiredDocumentReviewed && currentStatus !== 'approved') {
    return currentStatus === 'expired' ? 'expired' : 'pending';
  }
  return derived;
}
