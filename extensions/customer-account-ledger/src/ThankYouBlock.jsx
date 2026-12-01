import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

export default async () => {
  render(<ThankYouCashback />, document.body);
};

function ThankYouCashback() {
  // Replace with your active tunnel URL during dev, or Vercel production URL when deployed
  const APP_URL = "https://YOUR_ACTIVE_TUNNEL_OR_VERCEL_URL";
  const [creditedDollars, setCreditedDollars] = useState(null);

  useEffect(() => {
    async function claimCashback() {
      try {
        const token = await shopify.sessionToken.get();
        const res = await fetch(`${APP_URL}/api/customer-wallet`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
        });

        if (res.ok) {
          const data = await res.json();
          if (data.newlyCreditedCents > 0) {
            setCreditedDollars((data.newlyCreditedCents / 100).toFixed(2));
          }
        }
      } catch (e) {}
    }

    claimCashback();
  }, []);

  if (!creditedDollars) return null;

  return (
    <s-banner tone="success" heading="Store Credit Cashback Earned!">
      <s-text>
        ${creditedDollars} has been automatically credited to your Store Credit Wallet.
      </s-text>
    </s-banner>
  );
}