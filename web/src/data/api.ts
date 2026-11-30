// Calls to TeslaLink's own server functions (web/api), signed with the user's Supabase session.

import { supabase } from "./liveSource";

export type TeslaRegion = "na" | "eu" | "cn";

export interface AccountSummary {
  id: string;
  email: string | null;
  name: string | null;
  region: TeslaRegion;
  status: "connected" | "needs_reconnect" | "problem";
  statusDetail: string | null;
  vehicles: { vin: string; displayName: string; pollingEnabled: boolean; pollError: string | null }[];
}

export interface UsageSummary {
  /** This calendar month so far, all cars. */
  dataRequests: number;
  wakeRequests: number;
  /** USD at Tesla's published rates, before the $10 monthly credit. */
  estimatedCost: number;
  /** Projected for the full month at the current pace. */
  projectedCost: number;
}

export interface AccountsResponse {
  accounts: AccountSummary[];
  usage: UsageSummary;
  timeZone: string;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { data } = await supabase().auth.getSession();
  const token = data.session?.access_token;
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `Request failed (${res.status})`);
  return body as T;
}

export const api = {
  accounts: () => call<AccountsResponse>("/api/tesla/accounts"),
  /** Starts Tesla's sign-in; returns the URL to send the browser to. */
  connect: (region: TeslaRegion, reconnectAccountId?: string) =>
    call<{ url: string }>("/api/tesla/connect", { method: "POST", body: JSON.stringify({ region, reconnectAccountId }) }),
  disconnect: (accountId: string) => call<{ ok: true }>("/api/tesla/disconnect", { method: "POST", body: JSON.stringify({ accountId }) }),
  setPolling: (vin: string, enabled: boolean) => call<{ ok: true }>("/api/vehicles/polling", { method: "POST", body: JSON.stringify({ vin, enabled }) }),
  saveSettings: (s: { timeZone?: string; units?: "metric" | "imperial" }) =>
    call<{ ok: true }>("/api/settings", { method: "POST", body: JSON.stringify(s) }),
};
