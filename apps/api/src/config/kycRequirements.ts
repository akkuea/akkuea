/**
 * The documents a user must have approved before their KYC status becomes
 * `approved`. This is the single place that defines the requirement.
 *
 * Two slots are required:
 *   - identity: any one of passport, national_id or drivers_license
 *   - proof_of_address: a proof_of_address document
 *
 * A bank_statement does NOT count as proof of address. Operators review it as
 * a supporting document only, so the proof of address slot always holds a
 * document the user explicitly submitted as one. tax_document and other are
 * likewise supporting documents that never satisfy a required slot.
 */
export type KycDocumentType =
  | 'passport'
  | 'national_id'
  | 'drivers_license'
  | 'proof_of_address'
  | 'bank_statement'
  | 'tax_document'
  | 'other';

export type KycRequiredSlot = 'identity' | 'proof_of_address';

export const KYC_REQUIRED_SLOTS: Record<KycRequiredSlot, readonly KycDocumentType[]> = {
  identity: ['passport', 'national_id', 'drivers_license'],
  proof_of_address: ['proof_of_address'],
};

export const KYC_SLOT_NAMES = Object.keys(KYC_REQUIRED_SLOTS) as KycRequiredSlot[];

export function slotForDocumentType(type: string): KycRequiredSlot | null {
  for (const slot of KYC_SLOT_NAMES) {
    if ((KYC_REQUIRED_SLOTS[slot] as readonly string[]).includes(type)) return slot;
  }
  return null;
}

export function isRequiredDocumentType(type: string): boolean {
  return slotForDocumentType(type) !== null;
}
