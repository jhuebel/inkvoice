import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { unlinkSync } from "node:fs";
import { createApp } from "../app";
import { closeDatabase, getDb, initDatabase } from "../database/connection";
import { runMigrations } from "../database/migrations";
import { seed } from "../database/seed";
import {
  createCreditNote,
  createInvoice,
  finaliseForSending,
  getInvoice,
  markSent,
} from "../services/invoice.service";
import {
  deletePayment,
  getCreditBalances,
  listPayableInvoices,
  listPayments,
  recordGroupPayment,
  recordPayment,
} from "../services/payment.service";
import { buildStatementData } from "../services/statement.service";
import { resetEnvCache } from "../utils/env";

// One payment (a check, a transfer) that covers several invoices of one customer.

const TEST_DB = "./data/test-group-payments.db";
let adminToken = "";
let customerId: string;
let otherCustomerId: string;

beforeAll(async () => {
  process.env.DATABASE_PATH = TEST_DB;
  process.env.ADMIN_USER = "admin";
  process.env.ADMIN_PASS = "grouppaymentstestpass";
  process.env.JWT_SECRET = "test-secret-key-that-is-at-least-32-chars-long";
  process.env.RATE_LIMIT_ENABLED = "false";
  resetEnvCache();
  initDatabase();
  runMigrations();
  await seed();
  const login = await createApp().request("/api/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "grouppaymentstestpass" }),
  });
  adminToken = ((await login.json()) as { data: { token: string } }).data.token;
  customerId = crypto.randomBytes(16).toString("hex");
  otherCustomerId = crypto.randomBytes(16).toString("hex");
  const db = getDb();
  db.run("INSERT INTO customers (id, name) VALUES (?, ?)", [customerId, "Check Writer"]);
  db.run("INSERT INTO customers (id, name) VALUES (?, ?)", [otherCustomerId, "Someone Else"]);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(TEST_DB + suffix);
    } catch {}
  }
});

function sentInvoice(owner: string, amount: number, currency = "USD"): string {
  const inv = createInvoice({
    customer_id: owner,
    issue_date: "2026-01-10",
    currency,
    items: [{ description: "Work", quantity: 1, unit_price: amount }],
  });
  finaliseForSending(inv.id);
  return inv.id;
}

const pay = (allocations: { invoice_id: string; amount: number }[], extra = {}) =>
  recordGroupPayment({
    payment_date: "2026-01-20",
    method: "check",
    reference: "1042",
    allocations,
    ...extra,
  });

/** What a customer can use, in USD: credit notes and customer credit (an overpayment kept) apart. */
const balance = (owner: string, currency = "USD") =>
  getCreditBalances(owner).find((b) => b.currency === currency) ?? {
    credit_notes: 0,
    customer_credit: 0,
  };
const customerCredit = (owner: string) => balance(owner).customer_credit;
const creditNotes = (owner: string) => balance(owner).credit_notes;

describe("recordGroupPayment", () => {
  test("pays several invoices in full with one reference", () => {
    const a = sentInvoice(customerId, 100);
    const b = sentInvoice(customerId, 250.5);
    const result = pay([
      { invoice_id: a, amount: 100 },
      { invoice_id: b, amount: 250.5 },
    ]);
    expect(result.success).toBe(true);
    expect(getInvoice(a)?.status).toBe("paid");
    expect(getInvoice(b)?.status).toBe("paid");
    const [pa] = listPayments(a);
    expect(pa.reference).toBe("1042");
    expect(pa.payment_group_id).toBeTruthy();
    expect(pa.group_total).toBe(350.5);
    expect(pa.group_invoices.map((m) => m.id)).toEqual([b]);
  });

  test("a partial amount leaves that invoice partly paid", () => {
    const a = sentInvoice(customerId, 100);
    const b = sentInvoice(customerId, 100);
    expect(
      pay([
        { invoice_id: a, amount: 100 },
        { invoice_id: b, amount: 40 },
      ]).success,
    ).toBe(true);
    expect(getInvoice(a)?.status).toBe("paid");
    expect(getInvoice(b)?.status).toBe("partially_paid");
    expect(getInvoice(b)?.amount_paid).toBe(40);
  });

  test("an invoice already part paid can take the rest", () => {
    const a = sentInvoice(customerId, 100);
    const b = sentInvoice(customerId, 100);
    recordPayment(a, { amount: 30, payment_date: "2026-01-15" });
    expect(
      pay([
        { invoice_id: a, amount: 70 },
        { invoice_id: b, amount: 100 },
      ]).success,
    ).toBe(true);
    expect(getInvoice(a)?.status).toBe("paid");
  });

  test("refuses invoices of different customers and saves nothing", () => {
    const a = sentInvoice(customerId, 100);
    const b = sentInvoice(otherCustomerId, 100);
    const result = pay([
      { invoice_id: a, amount: 100 },
      { invoice_id: b, amount: 100 },
    ]);
    expect(result.success).toBe(false);
    expect(listPayments(a)).toHaveLength(0);
    expect(getInvoice(a)?.status).toBe("sent");
  });

  test("refuses invoices in different currencies and saves nothing", () => {
    const usd = sentInvoice(customerId, 100);
    const eur = sentInvoice(customerId, 100, "EUR");
    const result = pay([
      { invoice_id: usd, amount: 100 },
      { invoice_id: eur, amount: 100 },
    ]);
    expect(result.success).toBe(false);
    expect(listPayments(usd)).toHaveLength(0);
    expect(listPayments(eur)).toHaveLength(0);
    expect(getInvoice(usd)?.status).toBe("sent");
  });

  test("a credit note lowers what an invoice can take", () => {
    const a = sentInvoice(customerId, 1000);
    const credit = createCreditNote(a, {
      items: [{ item_id: getInvoice(a)?.items[0].id as string, quantity: 0.6 }],
    });
    if (!credit.success) throw new Error(credit.error);
    markSent(credit.data.id);
    expect(listPayableInvoices(customerId).find((i) => i.id === a)?.balance).toBe(400);
    expect(pay([{ invoice_id: a, amount: 1000 }]).success).toBe(false);
    expect(listPayableInvoices(customerId).find((i) => i.id === a)?.balance).toBe(400);
    expect(pay([{ invoice_id: a, amount: 400 }]).success).toBe(true);
    expect(getInvoice(a)?.status).toBe("paid");
  });

  test("an invoice that is credited in full is not listed", () => {
    const a = sentInvoice(customerId, 100);
    const credit = createCreditNote(a);
    if (!credit.success) throw new Error(credit.error);
    markSent(credit.data.id);
    expect(listPayableInvoices(customerId).some((i) => i.id === a)).toBe(false);
  });

  test("the list can be limited to one currency", () => {
    const usd = sentInvoice(customerId, 10);
    const eur = sentInvoice(customerId, 10, "EUR");
    const ids = (c?: string) => listPayableInvoices(customerId, c).map((i) => i.id);
    expect(ids("EUR")).toContain(eur);
    expect(ids("EUR")).not.toContain(usd);
    expect(ids()).toEqual(expect.arrayContaining([usd, eur]));
  });

  test("refuses more than an invoice's balance, saving nothing", () => {
    const a = sentInvoice(customerId, 100);
    const b = sentInvoice(customerId, 100);
    const result = pay([
      { invoice_id: a, amount: 100 },
      { invoice_id: b, amount: 100.01 },
    ]);
    expect(result.success).toBe(false);
    expect(listPayments(a)).toHaveLength(0);
    expect(getInvoice(a)?.status).toBe("sent");
  });

  test("refuses a paid invoice, a draft, an empty list, a repeat and a zero amount", () => {
    const a = sentInvoice(customerId, 100);
    const b = sentInvoice(customerId, 100);
    pay([
      { invoice_id: a, amount: 100 },
      { invoice_id: b, amount: 100 },
    ]);
    const c = sentInvoice(customerId, 100);
    expect(
      pay([
        { invoice_id: a, amount: 1 },
        { invoice_id: c, amount: 1 },
      ]).success,
    ).toBe(false);
    const draftId = createInvoice({
      customer_id: customerId,
      issue_date: "2026-01-10",
      currency: "USD",
      items: [{ description: "Work", quantity: 1, unit_price: 5 }],
    }).id;
    expect(
      pay([
        { invoice_id: draftId, amount: 1 },
        { invoice_id: c, amount: 1 },
      ]).success,
    ).toBe(false);
    expect(pay([]).success).toBe(false);
    expect(
      pay([
        { invoice_id: c, amount: 1 },
        { invoice_id: c, amount: 1 },
      ]).success,
    ).toBe(false);
    const d = sentInvoice(customerId, 100);
    expect(
      pay([
        { invoice_id: c, amount: 0 },
        { invoice_id: d, amount: 1 },
      ]).success,
    ).toBe(false);
  });
});

describe("a single invoice", () => {
  test("is an ordinary payment, with no group", () => {
    const a = sentInvoice(customerId, 80);
    expect(pay([{ invoice_id: a, amount: 80 }]).success).toBe(true);
    expect(getInvoice(a)?.status).toBe("paid");
    expect(listPayments(a)[0].payment_group_id).toBeNull();
  });
});

describe("deleting a grouped payment", () => {
  function groupOfTwo() {
    const a = sentInvoice(customerId, 100);
    const b = sentInvoice(customerId, 100);
    pay([
      { invoice_id: a, amount: 100 },
      { invoice_id: b, amount: 100 },
    ]);
    return { a, b };
  }

  test("deleting any row of a combined payment removes it from every invoice", () => {
    const { a, b } = groupOfTwo();
    deletePayment(listPayments(a)[0].id);
    expect(getInvoice(a)?.status).toBe("sent");
    expect(getInvoice(b)?.status).toBe("sent");
    expect(listPayments(b)).toHaveLength(0);
  });
});

describe("activity log", () => {
  const call = (method: string, path: string, body?: unknown) =>
    createApp().request(path, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const entries = (invoiceId: string) =>
    getDb()
      .query(
        "SELECT action, user_name, metadata FROM activity_log WHERE resource_id = ? AND action LIKE 'payment_%' ORDER BY rowid",
      )
      .all(invoiceId) as { action: string; user_name: string | null; metadata: string }[];

  test("recording and deleting a payment are logged with who did it", async () => {
    const a = sentInvoice(customerId, 60);
    const rec = await call("POST", `/api/v1/invoices/${a}/payments`, {
      amount: 60,
      payment_date: "2026-01-20",
    });
    expect(rec.status).toBe(201);
    const id = ((await rec.json()) as { data: { id: string } }).data.id;
    const del = await call("DELETE", `/api/v1/invoices/${a}/payments/${id}`);
    expect(del.status).toBe(200);
    const rows = entries(a);
    expect(rows.map((r) => r.action)).toEqual(["payment_recorded", "payment_deleted"]);
    expect(rows[1].user_name).toBe("admin");
    expect(JSON.parse(rows[1].metadata).amount).toBe(60);
  });

  test("deleting a whole combined payment logs it on every invoice", async () => {
    const a = sentInvoice(customerId, 50);
    const b = sentInvoice(customerId, 70);
    const made = await call("POST", "/api/v1/invoices/group-payments", {
      payment_date: "2026-01-20",
      allocations: [
        { invoice_id: a, amount: 50 },
        { invoice_id: b, amount: 70 },
      ],
    });
    expect(made.status).toBe(201);
    const pid = listPayments(a)[0].id;
    await call("DELETE", `/api/v1/invoices/${a}/payments/${pid}`);
    for (const inv of [a, b]) {
      const actions = entries(inv).map((r) => r.action);
      expect(actions).toEqual(["payment_recorded", "payment_deleted"]);
    }
    expect(JSON.parse(entries(b)[1].metadata).with_group).toBe(true);
  });
});

describe("keeping the rest as customer credit", () => {
  test("money beyond the invoices is kept, and shows as available credit", () => {
    const owner = crypto.randomBytes(16).toString("hex");
    getDb().run("INSERT INTO customers (id, name) VALUES (?, ?)", [owner, "Generous Payer"]);
    const a = sentInvoice(owner, 100);
    const b = sentInvoice(owner, 100);
    const r = pay(
      [
        { invoice_id: a, amount: 100 },
        { invoice_id: b, amount: 100 },
      ],
      { keep_as_credit: 25 },
    );
    expect(r.success).toBe(true);
    expect(customerCredit(owner)).toBe(25);
    const [p] = listPayments(a);
    expect(p.group_credit).toBe(25);
    expect(p.group_total).toBe(225);
  });

  test("applying customer credit reduces what is available", () => {
    const owner = crypto.randomBytes(16).toString("hex");
    getDb().run("INSERT INTO customers (id, name) VALUES (?, ?)", [owner, "Credit User"]);
    const a = sentInvoice(owner, 50);
    const b = sentInvoice(owner, 50);
    pay(
      [
        { invoice_id: a, amount: 50 },
        { invoice_id: b, amount: 50 },
      ],
      { keep_as_credit: 40 },
    );
    const c = sentInvoice(owner, 100);
    recordPayment(c, { amount: 30, payment_date: "2026-02-01", method: "customer_credit" });
    expect(customerCredit(owner)).toBe(10);
  });

  test("a single invoice with money over keeps the credit as a group", () => {
    const owner = crypto.randomBytes(16).toString("hex");
    getDb().run("INSERT INTO customers (id, name) VALUES (?, ?)", [owner, "One Invoice"]);
    const a = sentInvoice(owner, 80);
    expect(pay([{ invoice_id: a, amount: 80 }], { keep_as_credit: 20 }).success).toBe(true);
    expect(customerCredit(owner)).toBe(20);
  });

  test("deleting the whole payment takes the credit back, unless it was used", () => {
    const owner = crypto.randomBytes(16).toString("hex");
    getDb().run("INSERT INTO customers (id, name) VALUES (?, ?)", [owner, "Takes It Back"]);
    const a = sentInvoice(owner, 50);
    const b = sentInvoice(owner, 50);
    pay(
      [
        { invoice_id: a, amount: 50 },
        { invoice_id: b, amount: 50 },
      ],
      { keep_as_credit: 30 },
    );
    const c = sentInvoice(owner, 100);
    recordPayment(c, { amount: 20, payment_date: "2026-02-01", method: "customer_credit" });
    const pid = listPayments(a)[0].id;
    expect(deletePayment(pid).success).toBe(false);
    expect(getInvoice(a)?.status).toBe("paid");
    deletePayment(listPayments(c)[0].id);
    expect(deletePayment(pid).success).toBe(true);
    expect(customerCredit(owner)).toBe(0);
    expect(getInvoice(b)?.status).toBe("sent");
  });

  test("a negative amount to keep is refused", () => {
    const a = sentInvoice(customerId, 10);
    const b = sentInvoice(customerId, 10);
    expect(
      pay(
        [
          { invoice_id: a, amount: 10 },
          { invoice_id: b, amount: 10 },
        ],
        { keep_as_credit: -5 },
      ).success,
    ).toBe(false);
  });

  // Credit notes and customer credit (an overpayment kept) are different things.
  const newOwner = (name: string) => {
    const owner = crypto.randomBytes(16).toString("hex");
    getDb().run("INSERT INTO customers (id, name) VALUES (?, ?)", [owner, name]);
    return owner;
  };
  const issueCreditNote = (invoiceId: string) => {
    const note = createCreditNote(invoiceId);
    if (!note.success) throw new Error(note.error);
    markSent(note.data.id);
  };

  test("a credit note its own invoice absorbs is no credit", () => {
    const owner = newOwner("Absorbed");
    const a = sentInvoice(owner, 100);
    issueCreditNote(a);
    expect(creditNotes(owner)).toBe(0);
    expect(customerCredit(owner)).toBe(0);
  });

  test("only what a paid invoice cannot take of its credit note is credit", () => {
    const owner = newOwner("Surplus");
    const a = sentInvoice(owner, 100);
    recordPayment(a, { amount: 100, payment_date: "2026-02-01", method: "bank_transfer" });
    issueCreditNote(a);
    expect(creditNotes(owner)).toBe(100);
    expect(customerCredit(owner)).toBe(0);
  });

  test("a part-credited, part-paid invoice leaves the difference as credit", () => {
    const owner = newOwner("Partial");
    const a = sentInvoice(owner, 100);
    recordPayment(a, { amount: 70, payment_date: "2026-02-01", method: "bank_transfer" });
    issueCreditNote(a); // credits 100; 30 was still owed, so 70 is credit
    expect(creditNotes(owner)).toBe(70);
  });

  test("applying a credit note is a payment that uses the credit note balance only", () => {
    const owner = newOwner("Uses Notes");
    const a = sentInvoice(owner, 100);
    recordPayment(a, { amount: 100, payment_date: "2026-02-01", method: "bank_transfer" });
    issueCreditNote(a);
    const b = sentInvoice(owner, 60);
    expect(
      recordPayment(b, { amount: 60, payment_date: "2026-02-02", method: "credit" }).success,
    ).toBe(true);
    expect(creditNotes(owner)).toBe(40);
    expect(getInvoice(b)?.status).toBe("paid");
    // There is no customer credit to apply, whatever the credit notes hold.
    const c = sentInvoice(owner, 10);
    const r = recordPayment(c, {
      amount: 10,
      payment_date: "2026-02-02",
      method: "customer_credit",
    });
    expect(r.success).toBe(false);
  });

  test("applying customer credit does not touch the credit notes", () => {
    const owner = newOwner("Uses Credit");
    const a = sentInvoice(owner, 100);
    recordPayment(a, { amount: 100, payment_date: "2026-02-01", method: "bank_transfer" });
    issueCreditNote(a);
    const b = sentInvoice(owner, 50);
    const d = sentInvoice(owner, 50);
    pay(
      [
        { invoice_id: b, amount: 50 },
        { invoice_id: d, amount: 50 },
      ],
      { keep_as_credit: 40 },
    );
    expect(customerCredit(owner)).toBe(40);
    const e = sentInvoice(owner, 40);
    expect(
      recordPayment(e, { amount: 40, payment_date: "2026-02-03", method: "customer_credit" })
        .success,
    ).toBe(true);
    expect(customerCredit(owner)).toBe(0);
    expect(creditNotes(owner)).toBe(100);
  });

  test("more credit than there is cannot be applied", () => {
    const owner = newOwner("Too Much");
    const a = sentInvoice(owner, 100);
    expect(
      recordPayment(a, { amount: 10, payment_date: "2026-02-01", method: "credit" }).success,
    ).toBe(false);
    expect(
      recordPayment(a, { amount: 10, payment_date: "2026-02-01", method: "customer_credit" })
        .success,
    ).toBe(false);
    expect(listPayments(a)).toHaveLength(0);
    expect(pay([{ invoice_id: a, amount: 10 }], { method: "credit" }).success).toBe(false);
  });

  test("applied credit cannot also be kept as credit", () => {
    const owner = newOwner("Both");
    const a = sentInvoice(owner, 50);
    const b = sentInvoice(owner, 50);
    pay(
      [
        { invoice_id: a, amount: 50 },
        { invoice_id: b, amount: 50 },
      ],
      { keep_as_credit: 100 },
    );
    const c = sentInvoice(owner, 50);
    const r = pay([{ invoice_id: c, amount: 50 }], {
      method: "customer_credit",
      keep_as_credit: 10,
    });
    expect(r.success).toBe(false);
    expect(customerCredit(owner)).toBe(100);
  });

  test("credit is kept per currency", () => {
    const owner = newOwner("Two Currencies");
    const usd = sentInvoice(owner, 50);
    const eur = sentInvoice(owner, 50, "EUR");
    pay([{ invoice_id: usd, amount: 50 }], { keep_as_credit: 10 });
    pay([{ invoice_id: eur, amount: 50 }], { keep_as_credit: 7 });
    expect(balance(owner).customer_credit).toBe(10);
    expect(balance(owner, "EUR").customer_credit).toBe(7);
    const eur2 = sentInvoice(owner, 20, "EUR");
    expect(
      recordPayment(eur2, { amount: 10, payment_date: "2026-02-04", method: "customer_credit" })
        .success,
    ).toBe(false);
  });

  test("unused credit notes do not hide that kept credit was used", () => {
    const owner = newOwner("Masked");
    const n = sentInvoice(owner, 500);
    recordPayment(n, { amount: 500, payment_date: "2026-02-01", method: "bank_transfer" });
    issueCreditNote(n); // 500 of credit notes
    const a = sentInvoice(owner, 50);
    const b = sentInvoice(owner, 50);
    pay(
      [
        { invoice_id: a, amount: 50 },
        { invoice_id: b, amount: 50 },
      ],
      { keep_as_credit: 30 },
    );
    const c = sentInvoice(owner, 30);
    recordPayment(c, { amount: 30, payment_date: "2026-02-05", method: "customer_credit" });
    expect(deletePayment(listPayments(a)[0].id).success).toBe(false);
  });

  const statementBalance = (owner: string) =>
    buildStatementData(owner, "2026-01-01", "2026-12-31")?.closing_balance_raw;

  test("a statement counts a credit note once, also after its leftover is applied", () => {
    const owner = newOwner("Statement Note");
    const a = sentInvoice(owner, 100);
    recordPayment(a, { amount: 100, payment_date: "2026-02-01", method: "bank_transfer" });
    issueCreditNote(a);
    expect(statementBalance(owner)).toBe(-100); // the customer is owed 100
    const b = sentInvoice(owner, 100);
    recordPayment(b, { amount: 100, payment_date: "2026-02-02", method: "credit" });
    expect(statementBalance(owner)).toBe(0); // used up, nothing owed either way
  });

  test("a statement shows an overpayment kept as customer credit, and using it", () => {
    const owner = newOwner("Statement Credit");
    const a = sentInvoice(owner, 50);
    const b = sentInvoice(owner, 50);
    pay(
      [
        { invoice_id: a, amount: 50 },
        { invoice_id: b, amount: 50 },
      ],
      { keep_as_credit: 30 },
    );
    expect(statementBalance(owner)).toBe(-30);
    const c = sentInvoice(owner, 30);
    recordPayment(c, { amount: 30, payment_date: "2026-02-03", method: "customer_credit" });
    expect(statementBalance(owner)).toBe(0);
  });
});
