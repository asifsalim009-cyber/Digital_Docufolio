import { Capacitor } from '@capacitor/core';

// Live deployed Cloud Run backend endpoint for native APK communication
export const CLOUD_RUN_BACKEND_URL = 'https://digital-docufolio-backend-git-393681011941.europe-west1.run.app';

export const getApiBaseUrl = (): string => {
  if (typeof window !== 'undefined') {
    const custom = localStorage.getItem('docufolio_custom_api_url');
    if (custom && custom.trim()) {
      return custom.trim().replace(/\/$/, '');
    }
  }

  const envUrl = import.meta.env.VITE_BACKEND_URL;
  if (envUrl && envUrl.trim()) {
    return envUrl.trim().replace(/\/$/, '');
  }

  // Always route API calls to the live Cloud Run backend
  return CLOUD_RUN_BACKEND_URL;
};

export const apiFetch = async (endpoint: string, options?: RequestInit, timeoutMs = 35000): Promise<Response> => {
  const base = getApiBaseUrl();
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const fullUrl = base ? `${base}${cleanEndpoint}` : cleanEndpoint;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(fullUrl, {
      ...options,
      signal: options?.signal || controller.signal
    });
    clearTimeout(timeoutId);
    return res;
  } catch (err: any) {
    clearTimeout(timeoutId);
    console.error(`API fetch error calling ${fullUrl}:`, err);
    if (err?.name === 'AbortError') {
      throw new Error(`AI scanning request timed out after ${Math.round(timeoutMs / 1000)} seconds. Please try again or enter details manually.`);
    }
    throw new Error(
      `Network connection failed. Please check your internet connection or backend server status.`
    );
  }
};

export const checkAiBackendHealth = async (): Promise<{ ok: boolean; url: string; error?: string }> => {
  const url = getApiBaseUrl();
  try {
    const res = await apiFetch('/api/health', undefined, 5000);
    if (res.ok) {
      return { ok: true, url: url || 'Current Web Host' };
    }
    return { ok: false, url: url || 'Current Web Host', error: `Server status: ${res.status}` };
  } catch (err: any) {
    return { ok: false, url: url || 'Current Web Host', error: err?.message || 'Connection failed' };
  }
};
