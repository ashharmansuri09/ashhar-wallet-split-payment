import { useState } from "react";
import { useLoaderData, useFetcher } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;

  const settings = await prisma.walletSettings.upsert({
    where: { shop },
    update: {},
    create: { shop, cashbackPercent: 5, maxRedeemPercent: 15, isEnabled: true },
  });

  const wallets = await prisma.wallet.findMany({
    where: { shop },
    orderBy: { updatedAt: "desc" },
    take: 20,
  });

  const transactions = await prisma.walletTransaction.findMany({
    where: { wallet: { shop } },
    include: { wallet: true },
    orderBy: { createdAt: "desc" },
    take: 20,
  });

  return { settings, wallets, transactions };
};

export const action = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "save_settings") {
    const cashbackPercent = Math.min(100, Math.max(0, Number(formData.get("cashbackPercent") || 5)));
    const maxRedeemPercent = Math.min(100, Math.max(1, Number(formData.get("maxRedeemPercent") || 15)));
    const isEnabled = formData.get("isEnabled") === "true";

    await prisma.walletSettings.upsert({
      where: { shop },
      update: { cashbackPercent, maxRedeemPercent, isEnabled },
      create: { shop, cashbackPercent, maxRedeemPercent, isEnabled },
    });

    return { ok: true, message: "Wallet rules updated!" };
  }

  if (intent === "manual_credit") {
    const shopifyCustomerId = String(formData.get("shopifyCustomerId") || "").trim();
    const amountDollars = Number(formData.get("amount") || 0);
    const note = String(formData.get("note") || "Promotional Store Credit").trim();

    if (!shopifyCustomerId || amountDollars <= 0) {
      return { ok: false, message: "Valid Customer ID and Amount required." };
    }

    const amountCents = Math.round(amountDollars * 100);

    const wallet = await prisma.wallet.upsert({
      where: { shop_shopifyCustomerId: { shop, shopifyCustomerId } },
      update: { balanceCents: { increment: amountCents } },
      create: { shop, shopifyCustomerId, balanceCents: amountCents },
    });

    await prisma.walletTransaction.create({
      data: {
        walletId: wallet.id,
        type: "CREDIT_MANUAL",
        amountCents,
        note,
      },
    });

    return { ok: true, message: `Credited $${amountDollars.toFixed(2)} to Customer #${shopifyCustomerId}` };
  }

  return { ok: false };
};

export default function WalletAdminDashboard() {
  const { settings, wallets, transactions } = useLoaderData();
  const fetcher = useFetcher();

  const [cashbackPercent, setCashbackPercent] = useState(settings.cashbackPercent);
  const [maxRedeemPercent, setMaxRedeemPercent] = useState(settings.maxRedeemPercent);
  const [isEnabled, setIsEnabled] = useState(settings.isEnabled);

  const [custId, setCustId] = useState("");
  const [creditAmt, setCreditAmt] = useState("20");
  const [creditNote, setCreditNote] = useState("Welcome Wallet Bonus");

  return (
    <s-page heading="Store Credit Wallet & Split-Pay Engine">
      {fetcher.data?.message && (
        <s-banner tone={fetcher.data.ok ? "success" : "critical"}>
          {fetcher.data.message}
        </s-banner>
      )}

      <s-section heading="1. Cashback & Partial Split-Pay Rules">
        <fetcher.Form method="post">
          <input type="hidden" name="intent" value="save_settings" />
          <input type="hidden" name="isEnabled" value={String(isEnabled)} />

          <s-stack direction="block" gap="base">
            <s-checkbox
              label="Enable Store Credit Wallet on Storefront"
              checked={isEnabled}
              onChange={(e) => setIsEnabled(e.target.checked)}
            />

            <s-text-field
              label="Cashback Percentage Earned per Order (%)"
              name="cashbackPercent"
              type="number"
              value={String(cashbackPercent)}
              onInput={(e) => setCashbackPercent(e.target.value)}
            />

            <s-text-field
              label="Max Order Payable via Wallet (% Cap)"
              name="maxRedeemPercent"
              type="number"
              value={String(maxRedeemPercent)}
              onInput={(e) => setMaxRedeemPercent(e.target.value)}
            />

            <s-button type="submit" variant="primary" loading={fetcher.state !== "idle"}>
              Save Wallet Rules
            </s-button>
          </s-stack>
        </fetcher.Form>
      </s-section>

      <s-section heading="2. Add Store Credit to Customer Wallet">
        <fetcher.Form method="post">
          <input type="hidden" name="intent" value="manual_credit" />
          <s-stack direction="block" gap="base">
            <s-text-field
              label="Shopify Customer Numeric ID (e.g. 8492019283)"
              name="shopifyCustomerId"
              value={custId}
              onInput={(e) => setCustId(e.target.value)}
            />
            <s-text-field
              label="Credit Amount ($)"
              name="amount"
              type="number"
              value={creditAmt}
              onInput={(e) => setCreditAmt(e.target.value)}
            />
            <s-text-field
              label="Transaction Note"
              name="note"
              value={creditNote}
              onInput={(e) => setCreditNote(e.target.value)}
            />
            <s-button type="submit" loading={fetcher.state !== "idle"}>
              Credit Wallet Balance
            </s-button>
          </s-stack>
        </fetcher.Form>
      </s-section>

      <s-section heading="3. Customer Wallets & Recent Ledger">
        <s-stack direction="block" gap="base">
          <s-text variant="headingMd">Active Wallets ({wallets.length})</s-text>
          {wallets.length === 0 ? (
            <s-text>No customer wallets yet. Credit a customer above or place a test order.</s-text>
          ) : (
            wallets.map((w) => (
              <s-box key={w.id} padding="base" borderWidth="base" borderRadius="base">
                <s-text>
                  Customer ID: <strong>{w.shopifyCustomerId}</strong> — Balance:{" "}
                  <strong>${(w.balanceCents / 100).toFixed(2)}</strong>
                </s-text>
              </s-box>
            ))
          )}

          <s-text variant="headingMd">Recent Passbook Transactions ({transactions.length})</s-text>
          {transactions.map((tx) => (
            <s-box key={tx.id} padding="base" borderWidth="base" borderRadius="base">
              <s-text>
                [{tx.type}] Customer #{tx.wallet.shopifyCustomerId}:{" "}
                <strong>
                  {tx.type.startsWith("DEBIT") ? "-" : "+"}${(tx.amountCents / 100).toFixed(2)}
                </strong>{" "}
                ({tx.note || tx.orderName || "Wallet Entry"})
              </s-text>
            </s-box>
          ))}
        </s-stack>
      </s-section>
    </s-page>
  );
}