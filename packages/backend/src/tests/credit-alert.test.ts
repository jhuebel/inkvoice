import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { closeDatabase, initDatabase } from "../database/connection";
import { runMigrations } from "../database/migrations";
import { seed } from "../database/seed";
import { createCustomer, getCustomer } from "../services/customer.service";
import { createCreditNote, createInvoice, markSent } from "../services/invoice.service";
import { recordPayment } from "../services/payment.service";
import { resetEnvCache } from "../utils/env";

const TEST_DB = "./data/test-credit-alert.db";

beforeAll(async () => {
  process.env.DATABASE_PATH = TEST_DB;
  process.env.ADMIN_USER = "admin";
  process.env.ADMIN_PASS = "testpass123";
  process.env.JWT_SECRET = "test-secret-key-that-is-at-least-32-chars-long";
  resetEnvCache();
  initDatabase();
  runMigrations();
  await seed();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(`${TEST_DB}${suffix}`);
    } catch {}
  }
});

describe("customer available credit", () => {
  test("exposes zero credit when none exists", () => {
    const customer = createCustomer({ name: "Noa" });
    expect(getCustomer(customer.id)!.available_credit).toBe(0);
  });

  const balanceOf = (id: string) => {
    const customer = getCustomer(id)!;
    return customer.credit_balances.find((b) => b.currency === "USD");
  };

  test("a credit note its own unpaid invoice absorbs is not credit to use", () => {
    const customer = createCustomer({ name: "Acme" });
    const inv = createInvoice({
      customer_id: customer.id,
      issue_date: "2026-01-01",
      items: [{ description: "Work", quantity: 1, unit_price: 100 }],
    });
    markSent(inv.id);
    const res = createCreditNote(inv.id);
    if (!res.success) throw new Error(res.error);
    markSent(res.data.id);
    expect(getCustomer(customer.id)!.available_credit).toBe(0);
    expect(balanceOf(customer.id)).toBeUndefined();
  });

  test("surfaces the leftover of a credit note on a paid invoice as credit notes to use", () => {
    const customer = createCustomer({ name: "Beta" });
    const inv = createInvoice({
      customer_id: customer.id,
      issue_date: "2026-01-01",
      items: [{ description: "Work", quantity: 1, unit_price: 100 }],
    });
    markSent(inv.id);
    recordPayment(inv.id, { amount: 100, payment_date: "2026-01-05", method: "bank_transfer" });
    const res = createCreditNote(inv.id);
    if (!res.success) throw new Error(res.error);
    markSent(res.data.id);
    // Credit note total is -100 and the invoice was paid: 100 is left to use.
    expect(getCustomer(customer.id)!.available_credit).toBe(100);
    expect(balanceOf(customer.id)).toEqual({
      currency: "USD",
      credit_notes: 100,
      customer_credit: 0,
    });
  });

  test("a credit note without an invoice is credit to use in full", () => {
    const customer = createCustomer({ name: "Gamma" });
    const note = createInvoice({
      customer_id: customer.id,
      type: "credit_note",
      issue_date: "2026-01-01",
      items: [{ description: "Goodwill", quantity: 1, unit_price: -40 }],
    });
    markSent(note.id);
    expect(balanceOf(customer.id)).toEqual({
      currency: "USD",
      credit_notes: 40,
      customer_credit: 0,
    });
  });
});
