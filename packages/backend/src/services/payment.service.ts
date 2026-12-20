import crypto from "node:crypto";
import { getDb } from "../database/connection";
import type { Invoice } from "../types/invoice";
import {
  type CashDiscountConfig,
  cashDiscountOn,
  hasCashDiscount,
  isWithinCashDiscountWindow,
} from "../utils/cash-discount";
import { round2 } from "../utils/currency";
import { logger } from "../utils/logger";
import { logActivity } from "./activity.service";
import { OPEN_AMOUNT, openAmount } from "./open-amount";

export interface Payment {
  id: string;
  invoice_id: string;
  amount: number;
  payment_date: string;
  method: string;
  reference: string | null;
  notes: string | null;
  payment_group_id: string | null;
  created_at: string;
}

/** A payment as listed on an invoice: when it covers several invoices, the group's total and the others. */
export interface PaymentWithGroup extends Payment {
  group_total: number | null;
  /** Money from the same payment kept as customer credit. */
  group_credit: number;
  group_invoices: { id: string; invoice_number: string; amount: number }[];
}

/** The note on a payment that came through PayPal, which is stored as a card payment. */
export const PAYPAL_NOTE = "Paid via PayPal";

export type RecordPaymentResult =
  | {
      success: true;
      data: Payment;
      /** Whether this payment settled the invoice: it was not paid before and is now. */
      settled: boolean;
    }
  | { success: false; error: string };

/**
 * Brings what an invoice was paid and its status up to date, after its
 * payments or its credit notes changed. Returns whether that settled it: it
 * was not paid before and is now.
 */
export function recalculateInvoicePayments(invoiceId: string): boolean {
  const db = getDb();
  const row = db
    .query("SELECT COALESCE(SUM(amount), 0) as total_paid FROM payments WHERE invoice_id = ?")
    .get(invoiceId) as { total_paid: number };

  const invoice = db
    .query(
      "SELECT id, total, status, currency, amount_paid, cash_discount_applied FROM invoices WHERE id = ?",
    )
    .get(invoiceId) as Pick<
    Invoice,
    "id" | "total" | "status" | "currency" | "amount_paid" | "cash_discount_applied"
  > | null;
  if (!invoice) return false;

  const amountPaid = round2(row.total_paid);
  const open = openAmount({ ...invoice, amount_paid: amountPaid });
  const moneyIn = amountPaid + (invoice.cash_discount_applied || 0) > 0;
  let newStatus = invoice.status;

  // Only auto-update status for non-draft, non-voided, non-complete invoices
  if (!["draft", "voided", "complete"].includes(invoice.status)) {
    if (open === 0 && moneyIn) {
      newStatus = "paid";
    } else if (open > 0 || invoice.amount_paid > 0) {
      // Something is open, or the last payment is gone. Overdue stays overdue.
      if (invoice.status !== "overdue") newStatus = moneyIn ? "partially_paid" : "sent";
    }
    // Credited in full without a payment: the status stays.
  }

  db.run(
    "UPDATE invoices SET amount_paid = ?, status = ?, updated_at = datetime('now') WHERE id = ?",
    [amountPaid, newStatus, invoiceId],
  );
  return newStatus === "paid" && invoice.status !== "paid";
}

export function recordPayment(
  invoiceId: string,
  data: {
    amount: number;
    payment_date: string;
    method?: string;
    reference?: string;
    notes?: string;
    apply_cash_discount?: boolean;
  },
): RecordPaymentResult {
  const db = getDb();

  const invoice = db
    .query(
      `SELECT id, customer_id, status, total, currency, amount_paid, issue_date, cash_discount_type,
              cash_discount_value, cash_discount_days, cash_discount_applied
       FROM invoices WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(invoiceId) as {
    id: string;
    customer_id: string;
    status: string;
    total: number;
    currency: string;
    amount_paid: number;
    issue_date: string;
    cash_discount_type: string | null;
    cash_discount_value: number;
    cash_discount_days: number;
    cash_discount_applied: number;
  } | null;

  if (!invoice) return { success: false, error: "Invoice not found" };
  if (["draft", "voided", "complete"].includes(invoice.status)) {
    return {
      success: false,
      error: "Cannot record payment for draft, voided, or complete invoices",
    };
  }
  if (data.amount <= 0) return { success: false, error: "Payment amount must be greater than 0" };
  const creditError = creditUseError(
    invoice.customer_id,
    invoice.currency,
    data.method,
    data.amount,
  );
  if (creditError) return { success: false, error: creditError };

  let effectiveAmount = data.amount;

  // Early-payment (cash) discount: allow settling for less than the balance on
  // condition the payment arrives inside the discount window.
  if (data.apply_cash_discount) {
    const config: CashDiscountConfig = {
      type: invoice.cash_discount_type,
      value: invoice.cash_discount_value,
      days: invoice.cash_discount_days,
    };
    const balance = openAmount(invoice);
    if (!hasCashDiscount(config)) {
      return { success: false, error: "This invoice has no early-payment discount" };
    }
    if (!isWithinCashDiscountWindow(invoice.issue_date, data.payment_date, config.days || 0)) {
      return { success: false, error: "Early-payment discount window has passed" };
    }
    if (invoice.status === "paid") {
      return { success: false, error: "Invoice is already paid" };
    }
    const discount = cashDiscountOn(balance, {
      type: config.type!,
      value: config.value!,
      days: config.days!,
    });
    if (Math.abs(round2(data.amount) - round2(balance - discount)) > 0.01) {
      return { success: false, error: "Payment amount must equal the discounted balance" };
    }
    effectiveAmount = round2(balance - discount);
    db.run(
      "UPDATE invoices SET cash_discount_applied = cash_discount_applied + ?, updated_at = datetime('now') WHERE id = ?",
      [discount, invoiceId],
    );
  }

  const id = crypto.randomBytes(16).toString("hex");
  db.run(
    `INSERT INTO payments (id, invoice_id, amount, payment_date, method, reference, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      invoiceId,
      effectiveAmount,
      data.payment_date,
      data.method || "bank_transfer",
      data.reference || null,
      data.notes || null,
    ],
  );

  const settled = recalculateInvoicePayments(invoiceId);
  const payment = db.query("SELECT * FROM payments WHERE id = ?").get(id) as Payment;
  return { success: true, data: payment, settled };
}

/**
 * A gateway confirmed a payment, so the money has moved, but recordPayment
 * refused it: the invoice was voided, completed or moved to the trash before
 * the customer finished paying. Leave a trace the merchant can find, as
 * auto-bill does for a charge it cannot record. A redelivered event is not
 * logged when its reference is already recorded as a payment (the invoice
 * may have been completed since) or already logged here.
 */
export function logUnrecordedGatewayPayment(details: {
  invoiceId: string;
  gateway: string;
  amount: number;
  reference?: string;
  error: string;
}): void {
  const { invoiceId, gateway, amount, reference, error } = details;
  // Nothing was paid, so there is nothing to reconcile.
  if (!(amount > 0)) return;
  const db = getDb();
  if (
    reference &&
    (db
      .query("SELECT 1 FROM payments WHERE invoice_id = ? AND reference = ? LIMIT 1")
      .get(invoiceId, reference) ||
      db
        .query(
          `SELECT 1 FROM activity_log WHERE action = 'payment_unrecorded' AND resource_id = ?
           AND json_extract(metadata, '$.reference') = ? LIMIT 1`,
        )
        .get(invoiceId, reference))
  ) {
    return;
  }

  logger.error(
    { invoiceId, gateway, reference, amount, error },
    `${gateway} payment received but not recorded`,
  );
  // No deleted_at filter: a trashed invoice is one of the cases that lands here.
  const invoice = db.query("SELECT invoice_number FROM invoices WHERE id = ?").get(invoiceId) as {
    invoice_number: string;
  } | null;
  logActivity({
    user_id: null,
    user_name: "System",
    action: "payment_unrecorded",
    resource_type: "invoice",
    resource_id: invoiceId,
    metadata: {
      invoice_number: invoice?.invoice_number,
      gateway,
      amount,
      reference: reference ?? null,
      reason: error,
    },
  });
}

export function listPayments(invoiceId: string): PaymentWithGroup[] {
  const db = getDb();
  const rows = db
    .query(
      "SELECT * FROM payments WHERE invoice_id = ? ORDER BY payment_date DESC, created_at DESC",
    )
    .all(invoiceId) as Payment[];
  return rows.map((p) => {
    if (!p.payment_group_id)
      return { ...p, group_total: null, group_credit: 0, group_invoices: [] };
    const members = db
      .query(
        `SELECT i.id, i.invoice_number, p.amount
         FROM payments p JOIN invoices i ON i.id = p.invoice_id
         WHERE p.payment_group_id = ? AND p.id <> ?
         ORDER BY i.invoice_number`,
      )
      .all(p.payment_group_id, p.id) as { id: string; invoice_number: string; amount: number }[];
    const groupTotal = round2(p.amount + members.reduce((sum, m) => sum + m.amount, 0));
    const credit = (
      db
        .query(
          "SELECT COALESCE(SUM(amount), 0) AS v FROM customer_credits WHERE payment_group_id = ?",
        )
        .get(p.payment_group_id) as { v: number }
    ).v;
    return {
      ...p,
      group_total: round2(groupTotal + credit),
      group_credit: credit,
      group_invoices: members,
    };
  });
}

/** A customer's invoices that can take a payment, oldest first, with what each still owes. */
export function listPayableInvoices(customerId: string, currency?: string) {
  // The balance leaves out credit notes too, and an invoice with nothing open is not listed.
  return getDb()
    .query(
      `SELECT * FROM (
         SELECT i.id, i.invoice_number, i.issue_date, i.due_date, i.status, i.currency, i.total,
                ${OPEN_AMOUNT} AS balance
         FROM invoices i
         WHERE i.customer_id = ? AND i.deleted_at IS NULL AND (i.type = 'invoice' OR i.type IS NULL)
           AND i.status IN ('sent', 'partially_paid', 'overdue')
           AND (? IS NULL OR i.currency = ?)
       ) WHERE balance > 0
       ORDER BY issue_date, invoice_number`,
    )
    .all(customerId, currency ?? null, currency ?? null) as {
    id: string;
    invoice_number: string;
    issue_date: string;
    due_date: string | null;
    status: string;
    currency: string;
    total: number;
    balance: number;
  }[];
}

// Two different things can be set against an invoice, and they are kept apart:
//
// - A credit note is a document that corrects what was billed. Its leftover, the
//   part its own invoice cannot take, is credit the customer can use later. Using
//   it is a payment with the method "credit" (Apply credit note).
// - Customer credit is money the customer paid beyond what the invoices of a
//   payment came to. It is no document and has no tax. Using it is a payment with
//   the method "customer_credit" (Apply customer credit).
//
// Neither payment is money received, so neither is a receipt in a bank export.

/** The payment method that sets a credit note's leftover against an invoice. */
export const CREDIT_NOTE_METHOD = "credit";
/** The payment method that sets customer credit (an overpayment kept) against an invoice. */
export const CUSTOMER_CREDIT_METHOD = "customer_credit";

/** Whether a payment method sets credit against an invoice instead of receiving money. */
export const isCreditMethod = (method: string | null | undefined) =>
  method === CREDIT_NOTE_METHOD || method === CUSTOMER_CREDIT_METHOD;

export interface CreditBalance {
  currency: string;
  /** What is left of the customer's credit notes, after their own invoices and what was used. */
  credit_notes: number;
  /** Overpayments kept on the account, less what was used. */
  customer_credit: number;
}

/** What a customer has to use against invoices, per currency, credit notes and customer credit apart. */
export function getCreditBalances(customerId: string): CreditBalance[] {
  const db = getDb();
  const sums = (sql: string) =>
    new Map(
      (db.query(sql).all(customerId) as { currency: string; v: number | null }[]).map((r) => [
        r.currency,
        r.v ?? 0,
      ]),
    );
  const currencies = new Set<string>();
  const collect = (m: Map<string, number>) => {
    for (const k of m.keys()) currencies.add(k);
    return m;
  };

  // A credit note without an invoice is credit in full.
  const standalone = collect(
    sums(
      `SELECT currency, -SUM(total) AS v FROM invoices
       WHERE customer_id = ? AND type = 'credit_note' AND reference_invoice_id IS NULL
         AND deleted_at IS NULL AND status NOT IN ('draft', 'voided')
       GROUP BY currency`,
    ),
  );
  // One against an invoice first lowers what that invoice still owes. Only what
  // the invoice cannot take is credit: money paid and credited beyond its total.
  const surplus = new Map<string, number>();
  const credited = db
    .query(
      `SELECT i.currency, i.total, COALESCE(i.cash_discount_applied, 0) AS discount,
              (SELECT COALESCE(SUM(p.amount), 0) FROM payments p WHERE p.invoice_id = i.id) AS paid,
              (SELECT COALESCE(SUM(-cn.total), 0) FROM invoices cn
                WHERE cn.reference_invoice_id = i.id AND cn.type = 'credit_note'
                  AND cn.deleted_at IS NULL AND cn.status NOT IN ('draft', 'voided')) AS credited
       FROM invoices i
       WHERE i.customer_id = ? AND i.type = 'invoice' AND i.deleted_at IS NULL
         AND i.status != 'voided'`,
    )
    .all(customerId) as {
    currency: string;
    total: number;
    discount: number;
    paid: number;
    credited: number;
  }[];
  for (const r of credited) {
    if (r.credited <= 0) continue;
    const left = Math.max(0, Math.min(r.credited, r.paid + r.discount + r.credited - r.total));
    if (left > 0) surplus.set(r.currency, (surplus.get(r.currency) ?? 0) + left);
    currencies.add(r.currency);
  }
  const usedOf = (method: string) =>
    collect(
      sums(
        `SELECT i.currency, SUM(p.amount) AS v FROM payments p JOIN invoices i ON i.id = p.invoice_id
         WHERE i.customer_id = ? AND p.method = '${method}' AND i.deleted_at IS NULL
         GROUP BY i.currency`,
      ),
    );
  const noteUsed = usedOf(CREDIT_NOTE_METHOD);
  const creditUsed = usedOf(CUSTOMER_CREDIT_METHOD);
  const kept = collect(
    sums(
      "SELECT currency, SUM(amount) AS v FROM customer_credits WHERE customer_id = ? GROUP BY currency",
    ),
  );

  return [...currencies]
    .map((currency) => ({
      currency,
      credit_notes: round2(
        Math.max(
          0,
          (standalone.get(currency) ?? 0) +
            (surplus.get(currency) ?? 0) -
            (noteUsed.get(currency) ?? 0),
        ),
      ),
      customer_credit: round2(
        Math.max(0, (kept.get(currency) ?? 0) - (creditUsed.get(currency) ?? 0)),
      ),
    }))
    .filter((b) => b.credit_notes > 0 || b.customer_credit > 0)
    .sort((x, y) => x.currency.localeCompare(y.currency));
}

function balanceFor(customerId: string, currency: string): CreditBalance {
  return (
    getCreditBalances(customerId).find((b) => b.currency === currency) ?? {
      currency,
      credit_notes: 0,
      customer_credit: 0,
    }
  );
}

/**
 * Whether `amount` of credit can be set against invoices of this customer and
 * currency with this payment method. Returns the reason when it cannot.
 */
export function creditUseError(
  customerId: string,
  currency: string,
  method: string | undefined,
  amount: number,
): string | null {
  if (!isCreditMethod(method)) return null;
  const balance = balanceFor(customerId, currency);
  const available = method === CREDIT_NOTE_METHOD ? balance.credit_notes : balance.customer_credit;
  if (round2(amount) <= available + 1e-9) return null;
  const what = method === CREDIT_NOTE_METHOD ? "credit note" : "customer";
  return `Only ${available.toFixed(2)} ${currency} of ${what} credit is available`;
}

export interface GroupPaymentInput {
  payment_date: string;
  method?: string;
  reference?: string;
  notes?: string;
  allocations: { invoice_id: string; amount: number }[];
  /** Money received beyond the allocations, kept on the customer's account as credit. */
  keep_as_credit?: number;
}

/**
 * One payment that covers several invoices of one customer: a row per invoice,
 * sharing a group id, so each invoice's status and totals work as before.
 * Everything is checked first and saved together, or nothing is.
 */
export function recordGroupPayment(
  data: GroupPaymentInput,
  actor: { user_id?: string | null; user_name?: string | null } = {},
):
  | {
      success: true;
      data: { payment_group_id: string | null; payments: Payment[]; settled: string[] };
    }
  | { success: false; error: string } {
  const db = getDb();
  const lines = data.allocations;
  if (lines.length < 1) {
    return { success: false, error: "Choose at least one invoice" };
  }
  if (new Set(lines.map((l) => l.invoice_id)).size !== lines.length) {
    return { success: false, error: "An invoice can only be listed once" };
  }

  type Row = {
    id: string;
    invoice_number: string;
    customer_id: string;
    status: string;
    type: string | null;
    total: number;
    amount_paid: number;
    cash_discount_applied: number | null;
    currency: string;
    deleted_at: string | null;
  };
  const rows = new Map<string, Row>();
  for (const line of lines) {
    const row = db
      .query(
        `SELECT id, invoice_number, customer_id, status, type, total, amount_paid,
                cash_discount_applied, currency, deleted_at
         FROM invoices WHERE id = ?`,
      )
      .get(line.invoice_id) as Row | null;
    if (!row || row.deleted_at) return { success: false, error: "Invoice not found" };
    rows.set(row.id, row);
  }
  if (new Set([...rows.values()].map((r) => r.customer_id)).size !== 1) {
    return { success: false, error: "All invoices must belong to the same customer" };
  }
  if (new Set([...rows.values()].map((r) => r.currency)).size !== 1) {
    return { success: false, error: "All invoices must be in the same currency" };
  }
  for (const line of lines) {
    const row = rows.get(line.invoice_id) as Row;
    if ((row.type ?? "invoice") !== "invoice") {
      return { success: false, error: `${row.invoice_number} is not an invoice` };
    }
    if (!["sent", "partially_paid", "overdue"].includes(row.status)) {
      return {
        success: false,
        error: `${row.invoice_number} cannot take a payment: only unpaid or partly paid invoices can`,
      };
    }
    const amount = round2(line.amount);
    if (!(amount > 0)) {
      return { success: false, error: `The amount for ${row.invoice_number} must be above 0` };
    }
    const balance = openAmount({ ...row, cash_discount_applied: row.cash_discount_applied ?? 0 });
    if (amount > balance + 1e-9) {
      return {
        success: false,
        error: `The amount for ${row.invoice_number} is more than its balance of ${balance.toFixed(2)}`,
      };
    }
  }

  const credit = round2(data.keep_as_credit ?? 0);
  if (credit < 0) return { success: false, error: "The credit to keep cannot be negative" };
  const first = [...rows.values()][0];
  if (isCreditMethod(data.method)) {
    // Setting credit against invoices is no money received, so there is nothing to keep.
    if (credit > 0) {
      return { success: false, error: "Credit that is applied cannot also be kept as credit" };
    }
    const error = creditUseError(
      first.customer_id,
      first.currency,
      data.method,
      lines.reduce((sum, l) => sum + round2(l.amount), 0),
    );
    if (error) return { success: false, error };
  }
  // A payment for a single invoice is an ordinary payment: no group, unless money is kept.
  const groupId = lines.length > 1 || credit > 0 ? crypto.randomBytes(16).toString("hex") : null;
  const created: Payment[] = [];
  const settled: string[] = [];
  db.transaction(() => {
    for (const line of lines) {
      const id = crypto.randomBytes(16).toString("hex");
      db.run(
        `INSERT INTO payments (id, invoice_id, amount, payment_date, method, reference, notes, payment_group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          line.invoice_id,
          round2(line.amount),
          data.payment_date,
          data.method || "bank_transfer",
          data.reference || null,
          data.notes || null,
          groupId,
        ],
      );
      if (recalculateInvoicePayments(line.invoice_id)) settled.push(line.invoice_id);
      created.push(db.query("SELECT * FROM payments WHERE id = ?").get(id) as Payment);
    }
    if (credit > 0) {
      db.run(
        `INSERT INTO customer_credits (customer_id, currency, amount, payment_date, method, reference, payment_group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          first.customer_id,
          first.currency,
          credit,
          data.payment_date,
          data.method || "bank_transfer",
          data.reference || null,
          groupId,
        ],
      );
    }
  })();

  for (const line of lines) {
    const row = rows.get(line.invoice_id) as Row;
    logActivity({
      user_id: actor.user_id ?? null,
      user_name: actor.user_name ?? null,
      action: "payment_recorded",
      resource_type: "invoice",
      resource_id: row.id,
      metadata: {
        invoice_number: row.invoice_number,
        amount: round2(line.amount),
        payment_group_id: groupId,
        covers_invoices: lines.length,
        kept_as_credit: credit,
      },
    });
  }
  return { success: true, data: { payment_group_id: groupId, payments: created, settled } };
}

/** What a deleted payment leaves behind for the activity log. */
export interface DeletedPayment {
  invoice_id: string;
  invoice_number: string | null;
  amount: number;
  reference: string | null;
  payment_group_id: string | null;
}

/**
 * Deletes a payment. One that covered several invoices goes from all of them
 * at once: without customer credit there is nowhere for the money of the other
 * rows to go, so removing a single share would leave the books out of balance.
 */
export function deletePayment(
  paymentId: string,
):
  | { success: true; invoiceId: string; deleted: DeletedPayment[] }
  | { success: false; error: string } {
  const db = getDb();
  const payment = db.query("SELECT * FROM payments WHERE id = ?").get(paymentId) as Payment | null;
  if (!payment) return { success: false, error: "Payment not found" };

  const doomed = payment.payment_group_id
    ? (db
        .query("SELECT * FROM payments WHERE payment_group_id = ?")
        .all(payment.payment_group_id) as Payment[])
    : [payment];

  // Deleting the whole payment takes back the credit it left. Refused once that
  // credit has been used, because the account would then owe the difference.
  const creditRows = payment.payment_group_id
    ? (db
        .query(
          "SELECT id, customer_id, currency, amount FROM customer_credits WHERE payment_group_id = ?",
        )
        .all(payment.payment_group_id) as {
        id: string;
        customer_id: string;
        currency: string;
        amount: number;
      }[])
    : [];
  for (const c of creditRows) {
    if (balanceFor(c.customer_id, c.currency).customer_credit < c.amount - 1e-9) {
      return {
        success: false,
        error: "The credit from this payment has already been used, so it cannot be deleted",
      };
    }
  }

  const deleted: DeletedPayment[] = doomed.map((p) => ({
    invoice_id: p.invoice_id,
    invoice_number:
      (
        db.query("SELECT invoice_number FROM invoices WHERE id = ?").get(p.invoice_id) as {
          invoice_number: string;
        } | null
      )?.invoice_number ?? null,
    amount: p.amount,
    reference: p.reference,
    payment_group_id: p.payment_group_id,
  }));

  db.transaction(() => {
    for (const c of creditRows) db.run("DELETE FROM customer_credits WHERE id = ?", [c.id]);
    for (const p of doomed) {
      db.run("DELETE FROM payments WHERE id = ?", [p.id]);
      // Relinquish any early-payment discount tied to the deleted payment; a fresh
      // payment can re-claim it if still inside the window.
      db.run("UPDATE invoices SET cash_discount_applied = 0 WHERE id = ?", [p.invoice_id]);
      recalculateInvoicePayments(p.invoice_id);
    }
  })();

  return { success: true, invoiceId: payment.invoice_id, deleted };
}
