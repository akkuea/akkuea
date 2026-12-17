import type { RequestConfig as SharedRequestConfig } from "@akkuea/shared";

export type {
  ApiError,
  ApiPaginatedResponse as PaginatedResponse,
  ApiPaginationParams as PaginationParams,
  ApiResponse,
} from "@akkuea/shared";

export interface RequestConfig extends SharedRequestConfig {
  /**
   * Set to `true` on calls that require an authenticated API session.
   * After a 401 clears the token, only requests with `requiresAuth: true`
   * prompt the connected wallet to sign in again; public requests never
   * prompt or throw.
   */
  requiresAuth?: boolean;
}

export {
  ApiAuthenticationError as AuthenticationError,
  ApiNetworkError as NetworkError,
  ApiRequestError,
  ApiTimeoutError as TimeoutError,
} from "@akkuea/shared";
