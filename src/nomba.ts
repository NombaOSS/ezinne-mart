import { Nomba } from "@nomba/node-sdk";
import { config } from "./config.js";
import { onNombaOutcome, onNombaResponse, onTokenStoreError } from "./observability.js";
import { SqliteTokenStore } from "./token-store.js";

export const parentAccountId = config.accountId!;

// Every HTTP call the SDK makes goes through this function. Production uses the real fetch;
// the tests swap in a fake Nomba (test/fake-nomba.ts) with useTransport(). A mutable module
// global, not a constructor argument, because `nomba` below is a singleton everyone imports —
// a createNomba(deps) factory would mean threading a Nomba instance through every module that
// uses it, for a seam only tests need.
let transport: typeof fetch = (url, init) => fetch(url, init);
export function useTransport(fn?: typeof fetch): void {
  transport = fn ?? ((url, init) => fetch(url, init));
}

export const nomba = new Nomba({
  clientId: config.clientId!,
  clientSecret: config.clientSecret!,
  accountId: parentAccountId,
  environment: config.environment,
  // One token for every process, so they don't log each other out.
  tokenStore: new SqliteTokenStore(),
  onStoreError: onTokenStoreError,
  // Structured logs for every call and every money-moving outcome.
  onResponse: onNombaResponse,
  onOutcome: onNombaOutcome,
  fetch: (url, init) => transport(url, init),
});
