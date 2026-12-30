import axios, {
  type AxiosError,
  type AxiosInstance,
  type InternalAxiosRequestConfig,
} from "axios";

import { env } from "@/config/env";
import {
  clearStoredTokens,
  getStoredAccessToken,
  getStoredRefreshToken,
  setStoredTokens,
} from "@/services/auth.service";
import { clearAuthCookies, setAuthCookies } from "@/utils/auth-cookies";
import type { ApiErrorResponse } from "@/types/api";

const AUTH_PATHS = [
  "/hub/auth/login",
  "/hub/auth/refresh",
  "/hub/auth/logout",
  "/hub/auth/forgot-password",
];

const isAuthRequest = (url?: string): boolean =>
  AUTH_PATHS.some((path) => url?.includes(path));

let isRefreshing = false;
let failedQueue: Array<{
  resolve: (token: string) => void;
  reject: (error: unknown) => void;
}> = [];

const processQueue = (error: unknown, token: string | null = null) => {
  failedQueue.forEach((promise) => {
    if (error) {
      promise.reject(error);
    } else if (token) {
      promise.resolve(token);
    }
  });
  failedQueue = [];
};

const api: AxiosInstance = axios.create({
  baseURL: env.apiBaseUrl,
  timeout: 30000,
  headers: {
    "Content-Type": "application/json",
    Accept: "application/json",
  },
});

api.interceptors.request.use(
  (config: InternalAxiosRequestConfig) => {
    const token = getStoredAccessToken();
    if (token && config.headers) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error),
);

api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError<ApiErrorResponse>) => {
    const originalRequest = error.config as InternalAxiosRequestConfig & {
      _retry?: boolean;
      _gatewayRetry?: boolean;
    };

    const status = error.response?.status;
    const method = originalRequest?.method?.toUpperCase();
    if (
      originalRequest &&
      method === "GET" &&
      (status === 502 || status === 503 || status === 504) &&
      !originalRequest._gatewayRetry
    ) {
      originalRequest._gatewayRetry = true;
      await new Promise((resolve) => setTimeout(resolve, 400));
      return api(originalRequest);
    }

    if (error.response?.status === 401 && !originalRequest._retry) {
      if (isAuthRequest(originalRequest.url)) {
        return Promise.reject(error);
      }

      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        }).then((token) => {
          if (originalRequest.headers) {
            originalRequest.headers.Authorization = `Bearer ${token}`;
          }
          return api(originalRequest);
        });
      }

      originalRequest._retry = true;
      isRefreshing = true;

      const refreshToken = getStoredRefreshToken();

      if (!refreshToken) {
        clearStoredTokens();
        clearAuthCookies();
        if (typeof window !== "undefined") {
          window.location.href = "/login";
        }
        return Promise.reject(error);
      }

      try {
        const { data } = await axios.post<{
          data: { accessToken: string; refreshToken: string };
        }>(`${env.apiBaseUrl}/hub/auth/refresh`, { refreshToken }, {
          timeout: 10_000,
        });

        const { accessToken, refreshToken: newRefreshToken } = data.data;
        setStoredTokens(accessToken, newRefreshToken);
        setAuthCookies(accessToken, newRefreshToken);
        processQueue(null, accessToken);

        if (originalRequest.headers) {
          originalRequest.headers.Authorization = `Bearer ${accessToken}`;
        }

        return api(originalRequest);
      } catch (refreshError) {
        processQueue(refreshError, null);
        clearStoredTokens();
        clearAuthCookies();
        if (typeof window !== "undefined") {
          window.location.href = "/login";
        }
        return Promise.reject(refreshError);
      } finally {
        isRefreshing = false;
      }
    }

    return Promise.reject(error);
  },
);

export default api;

const readApiMessage = (error: AxiosError<ApiErrorResponse>): string | null => {
  const payload = error.response?.data as
    | { message?: string | string[] }
    | string
    | undefined;
  if (!payload || typeof payload === "string") return null;
  const message = payload.message;
  if (Array.isArray(message)) {
    const joined = message.filter(Boolean).join(". ");
    return joined || null;
  }
  if (typeof message === "string" && message.trim()) return message;
  return null;
};

export const getApiErrorMessage = (error: unknown): string => {
  if (axios.isAxiosError<ApiErrorResponse>(error)) {
    const status = error.response?.status;
    const apiMessage = readApiMessage(error);

    if (status === 401) return "Session expired. Please log in again.";
    if (status === 403) {
      return apiMessage || "You do not have permission to dispatch this order.";
    }
    if (status === 404) {
      return apiMessage || "Selected order or vehicle was not found.";
    }
    if (status === 409) {
      return apiMessage || "Vehicle, driver or order is no longer available.";
    }
    if (status === 422) {
      return apiMessage || "Validation failed. Please check the selected fields.";
    }
    if (status === 500) {
      return "Dispatch could not be completed because of a server error.";
    }
    if (status === 502 || status === 503 || status === 504) {
      if (
        apiMessage &&
        !/temporarily unavailable|database temporarily unavailable/i.test(
          apiMessage,
        )
      ) {
        return apiMessage;
      }
      return "Dispatch service is temporarily unavailable.";
    }
    if (apiMessage) return apiMessage;
    return error.message ?? "An error occurred";
  }
  if (error instanceof Error) return error.message;
  return "An unexpected error occurred";
};
