import { describe, expect, it } from 'bun:test';
import {
  KYC_REQUIRED_SLOTS,
  KYC_SLOT_NAMES,
  isRequiredDocumentType,
  slotForDocumentType,
} from '../config/kycRequirements';
import {
  computeKycStatus,
  currentDocumentsBySlot,
  missingKycSlots,
  type KycStatusDocument,
} from '../services/kycStatus';

function doc(
  type: string,
  status: 'pending' | 'approved' | 'rejected',
  uploadedAtMs = 1_000,
): KycStatusDocument {
  return {
    type,
    status,
    uploadedAt: new Date(uploadedAtMs),
  };
}

describe('kycRequirements', () => {
  it('defines identity and proof_of_address as required slots', () => {
    expect(KYC_SLOT_NAMES).toEqual(['identity', 'proof_of_address']);
    expect(KYC_REQUIRED_SLOTS.identity).toEqual(['passport', 'national_id', 'drivers_license']);
    expect(KYC_REQUIRED_SLOTS.proof_of_address).toEqual(['proof_of_address']);
  });

  it('classifies required and supporting document types', () => {
    expect(slotForDocumentType('passport')).toBe('identity');
    expect(slotForDocumentType('national_id')).toBe('identity');
    expect(slotForDocumentType('drivers_license')).toBe('identity');
    expect(slotForDocumentType('proof_of_address')).toBe('proof_of_address');

    expect(isRequiredDocumentType('passport')).toBe(true);
    expect(isRequiredDocumentType('national_id')).toBe(true);
    expect(isRequiredDocumentType('drivers_license')).toBe(true);
    expect(isRequiredDocumentType('proof_of_address')).toBe(true);

    expect(slotForDocumentType('bank_statement')).toBeNull();
    expect(slotForDocumentType('tax_document')).toBeNull();
    expect(slotForDocumentType('other')).toBeNull();
    expect(slotForDocumentType('unknown_type')).toBeNull();

    expect(isRequiredDocumentType('bank_statement')).toBe(false);
    expect(isRequiredDocumentType('tax_document')).toBe(false);
    expect(isRequiredDocumentType('other')).toBe(false);
  });
});

describe('missingKycSlots and currentDocumentsBySlot', () => {
  it('lists both required slots when no documents or only supporting documents exist', () => {
    expect(missingKycSlots([])).toEqual(['identity', 'proof_of_address']);
    expect(
      missingKycSlots([
        doc('bank_statement', 'approved'),
        doc('tax_document', 'approved'),
        doc('other', 'approved'),
      ]),
    ).toEqual(['identity', 'proof_of_address']);
  });

  it('lists only the missing slot when one required slot is present', () => {
    expect(missingKycSlots([doc('passport', 'pending')])).toEqual(['proof_of_address']);
    expect(missingKycSlots([doc('national_id', 'approved')])).toEqual(['proof_of_address']);
    expect(missingKycSlots([doc('drivers_license', 'approved')])).toEqual(['proof_of_address']);
    expect(missingKycSlots([doc('proof_of_address', 'pending')])).toEqual(['identity']);
  });

  it('returns an empty list when both required slots are present', () => {
    expect(
      missingKycSlots([doc('passport', 'pending'), doc('proof_of_address', 'approved')]),
    ).toEqual([]);
  });

  it('picks the newest document in each required slot', () => {
    const older = doc('passport', 'approved', 1_000);
    const newer = doc('national_id', 'pending', 2_000);
    const bySlot = currentDocumentsBySlot([older, newer]);
    expect(bySlot.identity).toBe(newer);
    expect(bySlot.proof_of_address).toBeUndefined();
  });
});

describe('computeKycStatus', () => {
  it('preserves not_started and expired when no documents exist', () => {
    expect(
      computeKycStatus({
        documents: [],
        currentStatus: 'not_started',
        requiredDocumentReviewed: false,
      }),
    ).toBe('not_started');

    expect(
      computeKycStatus({
        documents: [],
        currentStatus: 'expired',
        requiredDocumentReviewed: false,
      }),
    ).toBe('expired');
  });

  it('keeps user pending when only supporting documents are approved', () => {
    expect(
      computeKycStatus({
        documents: [doc('bank_statement', 'approved')],
        currentStatus: 'pending',
        requiredDocumentReviewed: false,
      }),
    ).toBe('pending');

    expect(
      computeKycStatus({
        documents: [doc('other', 'approved'), doc('tax_document', 'approved')],
        currentStatus: 'pending',
        requiredDocumentReviewed: false,
      }),
    ).toBe('pending');
  });

  it('keeps user pending when only one required slot is approved', () => {
    expect(
      computeKycStatus({
        documents: [doc('passport', 'approved')],
        currentStatus: 'pending',
        requiredDocumentReviewed: true,
      }),
    ).toBe('pending');

    expect(
      computeKycStatus({
        documents: [doc('proof_of_address', 'approved')],
        currentStatus: 'pending',
        requiredDocumentReviewed: true,
      }),
    ).toBe('pending');
  });

  it('grants approval only when both required slots are approved and a required doc was reviewed', () => {
    for (const idType of ['passport', 'national_id', 'drivers_license'] as const) {
      expect(
        computeKycStatus({
          documents: [doc(idType, 'approved'), doc('proof_of_address', 'approved')],
          currentStatus: 'pending',
          requiredDocumentReviewed: true,
        }),
      ).toBe('approved');
    }
  });

  it('keeps an approved user approved when uploading or reviewing a supporting document', () => {
    expect(
      computeKycStatus({
        documents: [
          doc('passport', 'approved', 1_000),
          doc('proof_of_address', 'approved', 1_000),
          doc('other', 'pending', 2_000),
        ],
        currentStatus: 'approved',
        requiredDocumentReviewed: false,
      }),
    ).toBe('approved');

    expect(
      computeKycStatus({
        documents: [
          doc('passport', 'approved', 1_000),
          doc('proof_of_address', 'approved', 1_000),
          doc('bank_statement', 'rejected', 2_000),
        ],
        currentStatus: 'approved',
        requiredDocumentReviewed: false,
      }),
    ).toBe('approved');
  });

  it('moves an approved user to pending when a required document is replaced', () => {
    expect(
      computeKycStatus({
        documents: [doc('passport', 'pending', 2_000), doc('proof_of_address', 'approved', 1_000)],
        currentStatus: 'approved',
        requiredDocumentReviewed: false,
      }),
    ).toBe('pending');

    expect(
      computeKycStatus({
        documents: [
          doc('passport', 'approved', 1_000),
          doc('national_id', 'pending', 2_000),
          doc('proof_of_address', 'approved', 1_000),
        ],
        currentStatus: 'approved',
        requiredDocumentReviewed: false,
      }),
    ).toBe('pending');
  });

  it('marks user rejected if any required slot latest document is rejected', () => {
    expect(
      computeKycStatus({
        documents: [doc('passport', 'rejected', 1_000), doc('proof_of_address', 'approved', 1_000)],
        currentStatus: 'pending',
        requiredDocumentReviewed: true,
      }),
    ).toBe('rejected');

    // Uploading a supporting doc does not clear rejection
    expect(
      computeKycStatus({
        documents: [
          doc('passport', 'rejected', 1_000),
          doc('proof_of_address', 'approved', 1_000),
          doc('other', 'pending', 2_000),
        ],
        currentStatus: 'rejected',
        requiredDocumentReviewed: false,
      }),
    ).toBe('rejected');

    // Replacing the rejected required doc moves the user back to pending
    expect(
      computeKycStatus({
        documents: [doc('passport', 'pending', 3_000), doc('proof_of_address', 'approved', 1_000)],
        currentStatus: 'rejected',
        requiredDocumentReviewed: false,
      }),
    ).toBe('pending');
  });

  it('never turns expired back into approved without a new review of a required document', () => {
    const approvedDocs = [
      doc('passport', 'approved', 1_000),
      doc('proof_of_address', 'approved', 1_000),
    ];

    // Uploading a supporting doc or calling submitKYC keeps expired
    expect(
      computeKycStatus({
        documents: [...approvedDocs, doc('other', 'pending', 2_000)],
        currentStatus: 'expired',
        requiredDocumentReviewed: false,
      }),
    ).toBe('expired');

    expect(
      computeKycStatus({
        documents: approvedDocs,
        currentStatus: 'expired',
        requiredDocumentReviewed: false,
      }),
    ).toBe('expired');

    // Replacing a required doc moves expired to pending
    expect(
      computeKycStatus({
        documents: [doc('passport', 'pending', 3_000), doc('proof_of_address', 'approved', 1_000)],
        currentStatus: 'expired',
        requiredDocumentReviewed: false,
      }),
    ).toBe('pending');

    // Operator approving a required doc re-approves
    expect(
      computeKycStatus({
        documents: [doc('passport', 'approved', 3_000), doc('proof_of_address', 'approved', 1_000)],
        currentStatus: 'expired',
        requiredDocumentReviewed: true,
      }),
    ).toBe('approved');
  });
});
