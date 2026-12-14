import { Nomba } from "@nomba/node-sdk";
import { config } from "./config.js";
import { onNombaOutcome, onNombaResponse, onTokenStoreError } from "./observability.js";
import { SqliteTokenStore } from "./token-store.js";

export const parentAccountId = config.accountId!;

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
});
