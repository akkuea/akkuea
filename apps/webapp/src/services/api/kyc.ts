import { apiClient } from "./client";

export type KycDocumentType =
  | "passport"
  | "national_id"
  | "drivers_license"
  | "proof_of_address"
  | "bank_statement"
  | "tax_document"
  | "other";

export interface UploadKycDocumentResponse {
  documentId: string;
  submissionId: string;
}

/**
 * KYC API service
 */
export const kycApi = {
  /**
   * Upload a KYC document as multipart/form-data.
   *
   * The shared API client leaves FormData bodies untouched so the runtime sets
   * the multipart boundary, and attaches the session bearer token.
   */
  async uploadDocument(
    file: File,
    documentType: KycDocumentType,
  ): Promise<UploadKycDocumentResponse> {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("documentType", documentType);

    const response = await apiClient.post<UploadKycDocumentResponse>(
      "/kyc/upload",
      formData,
      { requiresAuth: true },
    );
    return response.data;
  },
};
