import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState, useCallback } from "preact/hooks";

// IMPORTANT: Quick tunnel URLs change on every `shopify app dev` run.
// Copy the current URL from the terminal (or use your Vercel URL in production).
const APP_URL = "https://ashhar-wallet-split-payment-iderbmqhd.vercel.app";

export default async () => {
  render(<WalletPassbook />, document.body);
};

function WalletPassbook() {
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [balanceCents, setBalanceCents] = useState(0);
  const [cashbackPct, setCashbackPct] = useState(5);
  const [maxRedeemPct, setMaxRedeemPct] = useState(15);
  const [transactions, setTransactions] = useState([]);
  const [bannerMsg, setBannerMsg] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);

  const loadWalletAndSync = useCallback(async (triggerSync = true) => {
    try {
      setErrorMsg(null);
      const token = await shopify.sessionToken.get();

      // Step 1: sync cashback (failure here must NOT block loading the ledger)
      if (triggerSync) {
        setSyncing(true);
        try {
          const syncRes = await fetch(`${APP_URL}/api/customer-wallet`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
          });

          if (syncRes.ok) {
            const syncData = await syncRes.json();
            if (syncData.newlyCreditedCents > 0) {
              const dollars = (syncData.newlyCreditedCents / 100).toFixed(2);
              setBannerMsg(`$${dollars} cashback credited from your recent paid order!`);
            } else {
              setBannerMsg(null);
            }
          } else {
            console.error("[wallet] sync failed", syncRes.status, await syncRes.text());
          }
        } catch (syncErr) {
          console.error("[wallet] sync error", syncErr);
        } finally {
          setSyncing(false);
        }
      }

      // Step 2: load balance + ledger
      const res = await fetch(`${APP_URL}/api/customer-wallet`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!res.ok) {
        const text = await res.text();
        console.error("[wallet] load failed", res.status, text);
        throw new Error(`HTTP ${res.status}`);
      }

      const data = await res.json();
      setBalanceCents(data.balanceCents ?? 0);
      setCashbackPct(data.cashbackPercent ?? 5);
      setMaxRedeemPct(data.maxRedeemPercent ?? 15);
      setTransactions(data.transactions || []);
    } catch (err) {
      console.error("[wallet] load error", err);
      setErrorMsg(`Unable to load wallet passbook right now (${err?.message || "error"}). Please try again.`);
    } finally {
      setLoading(false);
      setSyncing(false);
    }
  }, []);

  useEffect(() => {
    loadWalletAndSync(true);
  }, [loadWalletAndSync]);

  if (loading) {
    return (
      <s-section heading="Store Credit Wallet Passbook">
        <s-text>Loading your wallet balance and transactions...</s-text>
      </s-section>
    );
  }

  const balanceDollars = (balanceCents / 100).toFixed(2);

  return (
    <s-section heading="Store Credit Wallet Passbook">
      <s-stack direction="block" gap="base">
        <s-stack direction="inline" gap="base">
          <s-badge tone="success">Available Balance: ${balanceDollars}</s-badge>
          <s-button
            variant="secondary"
            loading={syncing}
            onClick={() => loadWalletAndSync(true)}
          >
            Sync Cashback
          </s-button>
        </s-stack>

        <s-text appearance="subdued">
          Earn {cashbackPct}% cashback on orders • Redeem up to {maxRedeemPct}% per checkout
        </s-text>

        {bannerMsg && <s-banner tone="success">{bannerMsg}</s-banner>}
        {errorMsg && <s-banner tone="critical">{errorMsg}</s-banner>}

        <s-divider />

        <s-text variant="headingMd">Recent Transactions ({transactions.length})</s-text>

        {transactions.length === 0 ? (
          <s-text appearance="subdued">
            No wallet transactions yet. Place an order to earn {cashbackPct}% cashback!
          </s-text>
        ) : (
          transactions.map((tx) => {
            const isDebit = tx.type.startsWith("DEBIT");
            const amountDollars = (tx.amountCents / 100).toFixed(2);
            const dateStr = new Date(tx.createdAt).toLocaleDateString("en-US", {
              month: "short",
              day: "2-digit",
              year: "numeric",
            });

            return (
              <s-box key={tx.id} padding="base" borderWidth="base" borderRadius="base">
                <s-stack direction="block" gap="tight">
                  <s-stack direction="inline" gap="base">
                    <s-text>
                      <strong>{tx.note || tx.orderName || tx.type}</strong>
                    </s-text>
                    <s-badge tone={isDebit ? "warning" : "success"}>
                      {isDebit ? `-$${amountDollars}` : `+$${amountDollars}`}
                    </s-badge>
                  </s-stack>
                  <s-text appearance="subdued">
                    {dateStr} • {tx.type.replace(/_/g, " ")}
                  </s-text>
                </s-stack>
              </s-box>
            );
          })
        )}
      </s-stack>
    </s-section>
  );
}