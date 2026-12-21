import {
  ApiResponse,
  ApiRequestError,
  AuthenticationError,
  NetworkError,
  TimeoutError,
  RequestConfig,
} from "./types";

const DEFAULT_TIMEOUT = 30000; // 30 seconds
const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_DELAY = 1000; // 1 second

// Matches MAX_IDEMPOTENCY_KEY_LENGTH in apps/api/src/middleware/idempotency.ts.
const MAX_IDEMPOTENCY_KEY_LENGTH = 198;

function generateIdempotencyKey(): string {
  const key =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return key.slice(0, MAX_IDEMPOTENCY_KEY_LENGTH);
}

/**
 * Base API client configuration
 */
interface ApiClientConfig {
  baseUrl: string;
  defaultHeaders?: Record<string, string>;
  getAuthToken?: () => string | null;
  beforeRequest?: (path: string, config: RequestConfig) => Promise<void>;
  onUnauthorized?: () => void;
}

/**
 * Create a configured API client instance
 */
export function createApiClient(config: ApiClientConfig) {
  const {
    baseUrl,
    defaultHeaders = {},
    getAuthToken,
    beforeRequest,
    onUnauthorized,
  } = config;

  /**
   * Build request headers
   */
  function buildHeaders(
    customHeaders?: Record<string, string>,
    isFormData = false,
  ): Headers {
    const headers = new Headers({
      ...(isFormData ? {} : { "Content-Type": "application/json" }),
      ...defaultHeaders,
      ...customHeaders,
    });

    if (isFormData) {
      // Let the runtime set multipart/form-data with the correct boundary.
      headers.delete("Content-Type");
    }

    const token = getAuthToken?.();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }

    return headers;
  }

  /**
   * Fetch with timeout
   */
  async function fetchWithTimeout(
    url: string,
    options: RequestInit,
    timeout: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
      });
      return response;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new TimeoutError(
          `Request to ${url} timed out after ${timeout}ms`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Sleep utility for retry delay
   */
  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Check if error is retryable
   */
  function isRetryable(status: number): boolean {
    return status >= 500 || status === 429;
  }

  /**
   * Parse error response
   */
  async function parseErrorResponse(
    response: Response,
  ): Promise<ApiRequestError> {
    // Check if response has a body
    const contentType = response.headers.get("content-type");
    const hasJsonBody = contentType && contentType.includes("application/json");

    // Check if body exists and is not empty
    const contentLength = response.headers.get("content-length");
    const hasBody = contentLength !== "0" && hasJsonBody;

    if (hasBody) {
      try {
        const body = await response.json();
        return new ApiRequestError(
          response.status,
          body.code || body.error || "UNKNOWN_ERROR",
          body.message || response.statusText,
          body.details,
        );
      } catch {
        // If JSON parsing fails, fall through to default error
      }
    }

    // For responses without body, return error with status text
    return new ApiRequestError(
      response.status,
      "UNKNOWN_ERROR",
      response.statusText || "Unknown error occurred",
    );
  }

  /**
   * Make HTTP request with retry logic
   */
  async function request<T>(
    method: string,
    path: string,
    body?: unknown,
    config: RequestConfig = {},
  ): Promise<ApiResponse<T>> {
    const {
      headers: customHeaders,
      timeout = DEFAULT_TIMEOUT,
      retries = DEFAULT_RETRIES,
      retryDelay = DEFAULT_RETRY_DELAY,
    } = config;

    if (beforeRequest) {
      await beforeRequest(path, config);
    }

    const isFormData =
      typeof FormData !== "undefined" && body instanceof FormData;
    const url = `${baseUrl}${path}`;
    const headers = buildHeaders(customHeaders, isFormData);

    const isIdempotentMethod = method === "GET" || method === "HEAD";

    // One Idempotency-Key per logical non-idempotent call. A caller-supplied
    // key takes precedence, and all retry attempts reuse the same header.
    if (!isIdempotentMethod && !headers.has("Idempotency-Key")) {
      headers.set("Idempotency-Key", generateIdempotencyKey());
    }
    const hasIdempotencyKey = headers.has("Idempotency-Key");
    // A non-idempotent request is only safe to retry after a timeout or
    // network error when it carries an idempotency key.
    const canRetryTransportError = isIdempotentMethod || hasIdempotencyKey;

    const options: RequestInit = {
      method,
      headers,
      body: body ? (isFormData ? body : JSON.stringify(body)) : undefined,
    };

    let lastError: Error | null = null;
    let attempt = 0;

    while (attempt <= retries) {
      try {
        const response = await fetchWithTimeout(url, options, timeout);

        // Handle 401 Unauthorized
        if (response.status === 401) {
          onUnauthorized?.();
          throw new AuthenticationError();
        }

        // Handle error responses
        if (!response.ok) {
          const error = await parseErrorResponse(response);

          // A retry that reaches the API while the first attempt is still
          // running gets 409 IDEMPOTENCY_CONFLICT. Retry it so the caller
          // receives the replayed result. Never retry a conflict on the
          // first attempt.
          const isConflictOnRetry =
            response.status === 409 &&
            error.code === "IDEMPOTENCY_CONFLICT" &&
            attempt > 0;

          // Retry on server errors or a conflict on a retried attempt
          if (
            (isRetryable(response.status) || isConflictOnRetry) &&
            attempt < retries
          ) {
            lastError = error;
            attempt++;
            await sleep(retryDelay * attempt);
            continue;
          }

          throw error;
        }

        // Parse successful response
        // Handle 204 No Content (no body)
        if (response.status === 204) {
          return {
            data: undefined as T,
            status: response.status,
          };
        }

        // Try to parse JSON, but handle empty responses
        let data: T;
        try {
          const jsonData = await response.json();
          data = jsonData as T;
        } catch (error) {
          // If JSON parsing fails but status is success, return null
          // This handles cases like 200 OK with no body
          if (response.ok) {
            data = null as T;
          } else {
            // For error responses, re-throw to be handled by parseErrorResponse
            throw error;
          }
        }

        return {
          data: data as T,
          status: response.status,
        };
      } catch (error) {
        if (
          error instanceof AuthenticationError ||
          error instanceof ApiRequestError
        ) {
          throw error;
        }

        if (error instanceof TimeoutError) {
          if (canRetryTransportError && attempt < retries) {
            lastError = error;
            attempt++;
            await sleep(retryDelay * attempt);
            continue;
          }
          throw error;
        }

        // Network error
        if (canRetryTransportError && attempt < retries) {
          lastError = error instanceof Error ? error : new Error(String(error));
          attempt++;
          await sleep(retryDelay * attempt);
          continue;
        }

        throw new NetworkError(
          error instanceof Error ? error.message : "Network request failed",
        );
      }
    }

    throw lastError || new NetworkError("Request failed after retries");
  }

  return {
    /**
     * GET request
     */
    get<T>(path: string, config?: RequestConfig): Promise<ApiResponse<T>> {
      return request<T>("GET", path, undefined, config);
    },

    /**
     * POST request
     */
    post<T>(
      path: string,
      body?: unknown,
      config?: RequestConfig,
    ): Promise<ApiResponse<T>> {
      return request<T>("POST", path, body, config);
    },

    /**
     * PUT request
     */
    put<T>(
      path: string,
      body?: unknown,
      config?: RequestConfig,
    ): Promise<ApiResponse<T>> {
      return request<T>("PUT", path, body, config);
    },

    /**
     * PATCH request
     */
    patch<T>(
      path: string,
      body?: unknown,
      config?: RequestConfig,
    ): Promise<ApiResponse<T>> {
      return request<T>("PATCH", path, body, config);
    },

    /**
     * DELETE request
     */
    delete<T>(path: string, config?: RequestConfig): Promise<ApiResponse<T>> {
      return request<T>("DELETE", path, undefined, config);
    },
  };
}

/**
 * Get API base URL from environment variable
 * Next.js replaces NEXT_PUBLIC_* env vars at build time
 */
const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

const getApiBaseUrl = (): string => {
  return API_BASE_URL;
};

type AuthClientBridge = {
  promptReauthIfNeeded: () => Promise<boolean>;
  markReauthNeeded: (needed: boolean) => void;
};

let authBridge: AuthClientBridge | null = null;

/**
 * Connects the default `apiClient` to the auth session manager without creating
 * a circular import at module evaluation time.
 */
export function setApiClientAuthBridge(bridge: AuthClientBridge | null): void {
  authBridge = bridge;
}

/**
 * Default API client instance
 */
export const apiClient = createApiClient({
  baseUrl: getApiBaseUrl(),
  getAuthToken: () => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("auth_token");
    }
    return null;
  },
  beforeRequest: async (path: string, config: RequestConfig) => {
    if (!config.requiresAuth || path.startsWith("/auth/")) return;
    if (!authBridge) return;
    const authenticated = await authBridge.promptReauthIfNeeded();
    if (!authenticated) {
      throw new AuthenticationError("Sign-in is required to continue.");
    }
  },
  onUnauthorized: () => {
    if (typeof window !== "undefined") {
      localStorage.removeItem("auth_token");
      localStorage.removeItem("auth_token_address");
      authBridge?.markReauthNeeded(true);
      window.dispatchEvent(new CustomEvent("auth:unauthorized"));
    }
  },
});
