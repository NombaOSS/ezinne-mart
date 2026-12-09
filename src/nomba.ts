import { Nomba } from "@nomba/node-sdk";

export const parentAccountId = process.env.NOMBA_ACCOUNT_ID!;

export const nomba = new Nomba({
  clientId: process.env.NOMBA_CLIENT_ID!,
  clientSecret: process.env.NOMBA_CLIENT_SECRET!,
  accountId: parentAccountId,
  environment: "sandbox",
});
