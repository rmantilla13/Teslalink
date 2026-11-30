import { describe, expect, it } from "vitest";
import { domainRegistered, looksLikePublicKey, PartnerError, partnerToken, registerDomain } from "./partner";

interface Call { url: string; init: RequestInit }

/** A fetch that records requests and answers from a list, in order. */
function fakeFetch(...answers: { status: number; body: unknown }[]) {
  const calls: Call[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const a = answers.shift();
    if (!a) throw new Error("unexpected request");
    return new Response(typeof a.body === "string" ? a.body : JSON.stringify(a.body), { status: a.status });
  }) as typeof fetch;
  return { fn, calls };
}

const app = { clientID: "client-id", clientSecret: "client-secret" };

describe("partner registration", () => {
  it("asks for a client-credentials token for the region's API", async () => {
    const f = fakeFetch({ status: 200, body: { access_token: "partner-token", expires_in: 28800 } });
    expect(await partnerToken(app, "eu", f.fn)).toBe("partner-token");
    expect(f.calls[0].url).toBe("https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token");
    const form = new URLSearchParams(String(f.calls[0].init.body));
    expect(Object.fromEntries(form)).toEqual({
      grant_type: "client_credentials", client_id: "client-id", client_secret: "client-secret",
      scope: "openid vehicle_device_data vehicle_location", audience: "https://fleet-api.prd.eu.vn.cloud.tesla.com",
    });
  });

  it("says when Tesla rejects the client ID and secret, without echoing them", async () => {
    const f = fakeFetch({ status: 401, body: { error: "invalid_client" } });
    const e = await partnerToken(app, "na", f.fn).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PartnerError);
    expect((e as Error).message).toMatch(/client ID and secret/);
    expect((e as Error).message).not.toContain("client-secret");
  });

  it("registers the domain with the partner token", async () => {
    const f = fakeFetch({ status: 200, body: { response: { domain: "teslalink.example" } } });
    await registerDomain("partner-token", "na", "teslalink.example", f.fn);
    expect(f.calls[0].url).toBe("https://fleet-api.prd.na.vn.cloud.tesla.com/api/1/partner_accounts");
    expect(f.calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({ domain: "teslalink.example" });
    expect(new Headers(f.calls[0].init.headers).get("authorization")).toBe("Bearer partner-token");
  });

  it("passes on Tesla's reason when registration fails", async () => {
    const f = fakeFetch({ status: 400, body: { error: "Public key download failed for https://teslalink.example/.well-known/appspecific/com.tesla.3p.public-key.pem" } });
    await expect(registerDomain("t", "na", "teslalink.example", f.fn)).rejects.toThrow(/Public key download failed/);
  });

  it("reads registration from the public key Tesla holds", async () => {
    const yes = fakeFetch({ status: 200, body: { response: { public_key: "04ab" } } });
    expect(await domainRegistered("t", "na", "teslalink.example", yes.fn)).toBe(true);
    expect(yes.calls[0].url).toBe("https://fleet-api.prd.na.vn.cloud.tesla.com/api/1/partner_accounts/public_key?domain=teslalink.example");
    const no = fakeFetch({ status: 404, body: { error: "not found" } });
    expect(await domainRegistered("t", "na", "teslalink.example", no.fn)).toBe(false);
    const broken = fakeFetch({ status: 500, body: "upstream" });
    await expect(domainRegistered("t", "na", "teslalink.example", broken.fn)).rejects.toThrow(/upstream/);
  });

  it("recognises a PEM public key", () => {
    const pem = "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEexample+/=\nAbC=\n-----END PUBLIC KEY-----\n";
    expect(looksLikePublicKey(pem)).toBe(true);
    expect(looksLikePublicKey("<!doctype html><html>")).toBe(false);
    expect(looksLikePublicKey("-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----")).toBe(false);
  });
});
