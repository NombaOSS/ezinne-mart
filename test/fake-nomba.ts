// A fake Nomba for tests. It runs inside the test process (no network, no sandbox account)
// and remembers what happened, so it behaves like a provider, not a list of canned replies:
// a transfer it accepted can be looked up later, and the same reference twice is a duplicate.
//
// Only the endpoints Ezinne Mart's tests need are here. Anything else fails loudly, so a test
// can never pass by accident against an endpoint the fake doesn't know.
import { createHmac, randomUUID } from "node:crypto";

type FaultKind = "timeout" | "lost" | "processing" | "no_name" | 400 | 429 | 500;

interface Transfer {
  id: string;
  status: string;
  amount: number;
  fee: number;
  meta: { merchantTxRef: string };
  timeCreated: string;
}

interface VirtualAccountTransaction {
  id: string;
  status: string;
  amount: string;
  fixedCharge: string;
  sessionId: string;
  timeCreated: string;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (data: unknown) => json({ code: "00", description: "Success", data });
const fail = (status: number, code: string, description: string) => json({ code, description }, status);

export class FakeNomba {
  calls: { method: string; path: string; body: Record<string, unknown> | undefined }[] = [];
  transfers = new Map<string, Transfer>(); // merchantTxRef -> transfer, as Nomba would store it
  virtualAccounts = new Map<string, VirtualAccountTransaction[]>(); // account number -> transactions received
  subAccounts = new Map<string, { name: string; status: string; balanceNaira: number }>(); // branch sub-accounts
  balanceNaira = 100_000;
  webhookSecret: string;

  #token: string | null = null;
  #refreshToken = `fake-refresh-${Math.random().toString(36).slice(2)}`;
  #faults: { path: string; kind: FaultKind }[] = [];

  constructor({ webhookSecret = "test-webhook-secret" }: { webhookSecret?: string } = {}) {
    this.webhookSecret = webhookSecret;
  }

  // ---------- Controls for tests ----------

  // Make the next matching request go wrong. Kinds:
  //   "timeout"     Nomba did the work, but the answer never reached us.
  //   "lost"        The request never reached Nomba. Nothing happened.
  //   "processing"  Nomba accepted it and is still working on it (201, PENDING_BILLING).
  //   "no_name"     A bank lookup succeeds but with no confirmed account name.
  //   400, 429, 500 That HTTP status, and nothing happened. 400 reads as a rejection.
  failNext(path: string, kind: FaultKind): void {
    this.#faults.push({ path, kind });
  }

  // Move a transfer on, the way Nomba would later: "SUCCESS", "REFUND", "PAYMENT_FAILED"...
  settle(merchantTxRef: string, status: string): void {
    const transfer = this.transfers.get(merchantTxRef);
    if (!transfer) throw new Error(`The fake has no transfer ${merchantTxRef}`);
    transfer.status = status;
  }

  // A branch's sub-account, as it exists on the Nomba dashboard before addBranch looks it up.
  registerSubAccount(
    accountId: string,
    { name = "Branch", status = "ACTIVE", balanceNaira = 0 }: { name?: string; status?: string; balanceNaira?: number } = {}
  ): void {
    this.subAccounts.set(accountId, { name, status, balanceNaira });
  }

  // Someone pays into a customer's virtual account. Returns the webhook Nomba would send.
  receiveBankTransfer({
    accountNumber,
    accountRef,
    amount,
    fee = 50,
  }: {
    accountNumber: string;
    accountRef?: string;
    amount: number;
    fee?: number;
  }) {
    // IDs are unique across fakes, like Nomba's, so tests sharing a database don't collide.
    const n = randomUUID().slice(0, 8).toUpperCase();
    const transaction: VirtualAccountTransaction = {
      id: `API-VACT_TRA-${n}`,
      status: "SUCCESS",
      amount: amount.toFixed(1),
      fixedCharge: String(fee),
      sessionId: `session-${n}`,
      timeCreated: new Date().toISOString(),
    };
    this.virtualAccounts.set(accountNumber, [...(this.virtualAccounts.get(accountNumber) ?? []), transaction]);

    return {
      event_type: "payment_success",
      requestId: `req-${transaction.id}`,
      data: {
        merchant: { userId: "fake-user", walletId: "fake-wallet" },
        transaction: {
          transactionId: transaction.id,
          type: "vact_transfer",
          time: transaction.timeCreated,
          responseCode: "",
          aliasAccountNumber: accountNumber,
          aliasAccountReference: accountRef,
          aliasAccountType: "VIRTUAL",
          transactionAmount: amount,
          fee,
          sessionId: transaction.sessionId,
        },
      },
    };
  }

  // Signs an event the way Nomba does, so it can go through the real webhook check.
  // `sentAt` lets a test send an old delivery.
  sign(
    event: { event_type: string; requestId: string; data?: Record<string, unknown> },
    { sentAt = new Date(), secret = this.webhookSecret }: { sentAt?: Date; secret?: string } = {}
  ): { rawBody: string; headers: { signature: string; timestamp: string } } {
    // Nomba sends nomba-timestamp as an ISO-8601 UTC string, not epoch millis - see
    // src/webhook-security.ts's withinTolerance, which parses it with Date.parse.
    const timestamp = sentAt.toISOString();
    const m = (event.data?.merchant ?? {}) as { userId?: string; walletId?: string };
    const t = (event.data?.transaction ?? {}) as { transactionId?: string; type?: string; time?: string; responseCode?: string };
    const signed = [event.event_type, event.requestId, m.userId, m.walletId, t.transactionId, t.type, t.time, t.responseCode, timestamp]
      .map((v) => v ?? "")
      .join(":");
    return {
      rawBody: JSON.stringify(event),
      headers: {
        signature: createHmac("sha256", secret).update(signed).digest("base64"),
        timestamp,
      },
    };
  }

  callsTo(method: string, path: string) {
    return this.calls.filter((c) => c.method === method && c.path === path);
  }

  // The checkout/card/OTP flow (subscriptions.ts) has too many test-specific branches to model
  // as real state the way transfers and virtual accounts are above - script the response instead.
  // One scripted response answers every call to that path; queue more to vary call by call.
  #scripts = new Map<string, unknown[]>();
  script(path: string, data: unknown): void {
    this.#scripts.set(path, [...(this.#scripts.get(path) ?? []), data]);
  }
  #nextScript(path: string): unknown {
    const q = this.#scripts.get(path);
    if (!q || q.length === 0) throw new Error(`No scripted response for ${path}: call nomba.script("${path}", ...) first`);
    return q.length > 1 ? q.shift() : q[0];
  }

  // ---------- The fake API ----------

  // Pass this to the SDK (Ezinne Mart does it with useTransport).
  fetch = async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
    const { pathname: path, searchParams: query } = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    this.calls.push({ method, path, body });

    const fault = this.#takeFault(path);
    if (fault === "lost") throw new TypeError("fetch failed: connect ETIMEDOUT");
    if (typeof fault === "number") {
      const description = fault === 429 ? "Too many requests" : fault === 400 ? "Rejected" : "Internal error";
      return fail(fault, String(fault), description);
    }

    const headers = (init.headers ?? {}) as Record<string, string>;

    if (path === "/v1/auth/token/issue") {
      this.#token = `fake-token-${this.calls.length}`;
      return ok({
        businessId: "fake-business",
        access_token: this.#token,
        refresh_token: this.#refreshToken,
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      });
    }
    if (path === "/v1/auth/token/refresh") {
      if (body.refresh_token !== this.#refreshToken) return fail(401, "401", "Invalid refresh token");
      this.#token = `fake-token-${this.calls.length}`;
      return ok({
        businessId: "fake-business",
        access_token: this.#token,
        refresh_token: this.#refreshToken,
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      });
    }
    if (headers.Authorization !== `Bearer ${this.#token}`) {
      return fail(401, "401", "Invalid or expired token");
    }

    const response = this.#route(method, path, query, body, fault);
    if (fault === "timeout") throw new TypeError("fetch failed: socket hang up"); // it happened; we never heard
    return response;
  };

  #route(method: string, path: string, query: URLSearchParams, body: Record<string, unknown>, fault: FaultKind | undefined): Response {
    if (method === "GET" && path === "/v1/accounts/balance") {
      return ok({ amount: this.balanceNaira.toFixed(2), currency: "NGN", timeCreated: new Date().toISOString() });
    }

    if (method === "POST" && path === "/v1/transfers/bank/lookup") {
      const accountNumber = body.accountNumber as string;
      if (!/^\d{10}$/.test(accountNumber)) return fail(400, "400", "Invalid account number");
      if (fault === "no_name") return ok({ accountNumber, accountName: "" });
      return ok({ accountNumber, accountName: `RIDER ${accountNumber.slice(-4)} OKAFOR` });
    }

    if (method === "POST" && path === "/v2/transfers/bank") {
      const merchantTxRef = body.merchantTxRef as string;
      const amount = body.amount as number;
      if (this.transfers.has(merchantTxRef)) return fail(400, "400", "Unable to create a suspected duplicate transaction");
      if (amount > this.balanceNaira) return fail(400, "400", "Insufficient balance");

      const processing = fault === "processing";
      const transfer: Transfer = {
        id: `fake-tr-${this.transfers.size + 1}`,
        status: processing ? "PENDING_BILLING" : "SUCCESS",
        amount,
        fee: 10,
        meta: { merchantTxRef },
        timeCreated: new Date().toISOString(),
      };
      this.transfers.set(merchantTxRef, transfer);
      this.balanceNaira -= amount + transfer.fee;
      return processing ? json({ code: "201", description: "Processing", data: transfer }, 201) : ok(transfer);
    }

    const singleMatch = path.match(/^\/v1\/transactions\/accounts\/(?:([^/]+)\/)?single$/);
    if (method === "GET" && singleMatch) {
      const transfer = this.transfers.get(query.get("merchantTxRef") ?? "");
      if (!transfer) return fail(404, "404", "Transaction not found");
      return ok({ ...transfer, source: "api", type: "transfer", gatewayMessage: "", merchantTxRef: transfer.meta.merchantTxRef });
    }

    if (method === "GET" && path === "/v1/accounts/sub-account-details") {
      const accountId = query.get("accountId") ?? "";
      const sub = this.subAccounts.get(accountId);
      if (!sub) return fail(404, "404", "Sub account not found");
      return ok({ accountId, accountName: sub.name, status: sub.status });
    }

    const subBalanceMatch = path.match(/^\/v1\/accounts\/([^/]+)\/balance$/);
    if (method === "GET" && subBalanceMatch) {
      const sub = this.subAccounts.get(subBalanceMatch[1]!);
      if (!sub) return fail(404, "404", "Sub account not found");
      return ok({ amount: sub.balanceNaira.toFixed(2), currency: "NGN", timeCreated: new Date().toISOString() });
    }

    // Parent -> sub account (balanceBranch's TO_BRANCH top-up).
    if (method === "POST" && path === "/v2/transfers/wallet") {
      return this.#walletTransfer(body, fault, {
        debit: () => (this.balanceNaira -= body.amount as number),
        credit: () => (this.subAccounts.get(body.receiverAccountId as string)!.balanceNaira += body.amount as number),
      });
    }

    // Sub account -> parent (balanceBranch's TO_HQ sweep).
    const subTransferMatch = path.match(/^\/v2\/transfers\/wallet\/([^/]+)$/);
    if (method === "POST" && subTransferMatch) {
      const sub = this.subAccounts.get(subTransferMatch[1]!)!;
      return this.#walletTransfer(body, fault, {
        debit: () => (sub.balanceNaira -= body.amount as number),
        credit: () => (this.balanceNaira += body.amount as number),
      });
    }

    if (
      (method === "POST" && ["/v1/checkout/order", "/v1/checkout/tokenized-card-payment", "/v1/checkout/checkout-card-otp", "/v1/checkout/resend-otp"].includes(path)) ||
      (method === "GET" && ["/v1/checkout/transaction", "/v1/checkout/tokenized-card-data"].includes(path))
    ) {
      return ok(this.#nextScript(path));
    }

    if (method === "GET" && path === "/v1/transactions/virtual") {
      const results = [...(this.virtualAccounts.get(query.get("virtual_account") ?? "") ?? [])].reverse();
      return json({ code: "00", description: "SUCCESS", status: true, data: { cursor: "", results } });
    }

    throw new Error(`The fake Nomba has no endpoint ${method} ${path}. Add it, and a contract test for it.`);
  }

  // Shared by both wallet-transfer directions: records the transfer and moves the money between
  // whichever two balances the caller names, same shape as the bank-transfer route above.
  #walletTransfer(
    body: Record<string, unknown>,
    fault: FaultKind | undefined,
    { debit, credit }: { debit: () => void; credit: () => void }
  ): Response {
    const merchantTxRef = body.merchantTxRef as string;
    const amount = body.amount as number;
    if (this.transfers.has(merchantTxRef)) return fail(400, "400", "Unable to create a suspected duplicate transaction");

    const processing = fault === "processing";
    const transfer: Transfer = {
      id: `fake-tr-${this.transfers.size + 1}`,
      status: processing ? "PENDING_BILLING" : "SUCCESS",
      amount,
      fee: 0,
      meta: { merchantTxRef },
      timeCreated: new Date().toISOString(),
    };
    this.transfers.set(merchantTxRef, transfer);
    if (!processing) {
      debit();
      credit();
    }
    return processing ? json({ code: "201", description: "Processing", data: transfer }, 201) : ok(transfer);
  }

  #takeFault(path: string): FaultKind | undefined {
    const i = this.#faults.findIndex((f) => path === f.path);
    return i === -1 ? undefined : this.#faults.splice(i, 1)[0]!.kind;
  }
}
