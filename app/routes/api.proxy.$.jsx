import { authenticate, unauthenticated } from "../shopify.server";
import prisma from "../db.server";

const CODE_EXPIRY_MINUTES = 30;

async function getShopCurrency(admin) {
  const res = await admin.graphql(`#graphql
    query shopCurrency {
      shop {
        currencyCode
      }
    }
  `);
  const json = await res.json();
  return json?.data?.shop?.currencyCode || null;
}

async function deleteDiscountNode(admin, id) {
  if (!id) return;
  await admin.graphql(
    `#graphql
      mutation discountCodeDelete($id: ID!) {
        discountCodeDelete(id: $id) {
          deletedCodeDiscountId
          userErrors {
            message
          }
        }
      }
    `,
    { variables: { id } }
  );
}

export const loader = async ({ request }) => {
  const { session } = await authenticate.public.appProxy(request);
  const url = new URL(request.url);
  const shop = url.searchParams.get("shop") || session?.shop;
  const loggedInCustomerId = url.searchParams.get("logged_in_customer_id");
  const action = url.pathname.split("/").pop();

  if (!shop) {
    return Response.json({ error: "Missing shop context" }, { status: 400 });
  }

  const settings = await prisma.walletSettings.upsert({
    where: { shop },
    update: {},
    create: { shop, cashbackPercent: 5, maxRedeemPercent: 15, isEnabled: true },
  });

  if (action === "balance") {
    if (!loggedInCustomerId) {
      return Response.json({
        loggedIn: false,
        isEnabled: settings.isEnabled,
        cashbackPercent: settings.cashbackPercent,
        maxRedeemPercent: settings.maxRedeemPercent,
        balanceCents: 0,
      });
    }

    const wallet = await prisma.wallet.findUnique({
      where: {
        shop_shopifyCustomerId: {
          shop,
          shopifyCustomerId: String(loggedInCustomerId),
        },
      },
    });

    return Response.json({
      loggedIn: true,
      isEnabled: settings.isEnabled,
      cashbackPercent: settings.cashbackPercent,
      maxRedeemPercent: settings.maxRedeemPercent,
      balanceCents: wallet?.balanceCents || 0,
    });
  }

  return Response.json({ error: "Unknown proxy GET endpoint" }, { status: 404 });
};

export const action = async ({ request }) => {
  await authenticate.public.appProxy(request);
  const url = new URL(request.url);
  const shop = url.searchParams.get("shop");
  const loggedInCustomerId = url.searchParams.get("logged_in_customer_id");
  const subRoute = url.pathname.split("/").pop();

  if (!shop || !loggedInCustomerId) {
    return Response.json({ error: "Customer must be logged in" }, { status: 401 });
  }

  const customerId = String(loggedInCustomerId);
  const body = await request.json().catch(() => ({}));
  const { admin } = await unauthenticated.admin(shop);

  // ---------------------------------------------------------------------
  // REDEEM: create a one-time, customer-locked, expiring discount code
  // ---------------------------------------------------------------------
  if (subRoute === "redeem") {
    const cartSubtotalCents = Math.round(Number(body.cartSubtotalCents || 0));
    if (cartSubtotalCents <= 0) {
      return Response.json({ error: "Cart is empty" }, { status: 400 });
    }

    // Cap must be calculated in the store's own currency (USD)
    const shopCurrency = await getShopCurrency(admin);
    if (!shopCurrency || String(body.currency || "") !== shopCurrency) {
      return Response.json(
        { error: `Wallet can only be used when the cart is in ${shopCurrency || "store currency"}.` },
        { status: 400 }
      );
    }

    const settings = await prisma.walletSettings.findUnique({ where: { shop } });
    if (!settings?.isEnabled) {
      return Response.json({ error: "Wallet is currently disabled" }, { status: 400 });
    }

    const wallet = await prisma.wallet.findUnique({
      where: {
        shop_shopifyCustomerId: { shop, shopifyCustomerId: customerId },
      },
    });

    if (!wallet || wallet.balanceCents <= 0) {
      return Response.json({ error: "Insufficient wallet balance" }, { status: 400 });
    }

    const maxCapCents = Math.floor((cartSubtotalCents * settings.maxRedeemPercent) / 100);
    const redeemCents = Math.min(wallet.balanceCents, maxCapCents);

    if (redeemCents < 100) {
      return Response.json({ error: "Minimum redeemable wallet amount is $1.00" }, { status: 400 });
    }

    const redeemAmountDecimal = (redeemCents / 100).toFixed(2);
    const code = `WALLET-${customerId.slice(-4)}-${Date.now().toString(36).toUpperCase()}`;

    const mutation = `#graphql
      mutation discountCodeBasicCreate($basicCodeDiscount: DiscountCodeBasicInput!) {
        discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
          codeDiscountNode {
            id
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    const response = await admin.graphql(mutation, {
      variables: {
        basicCodeDiscount: {
          title: `Wallet Split-Pay (${code})`,
          code,
          startsAt: new Date().toISOString(),
          endsAt: new Date(Date.now() + CODE_EXPIRY_MINUTES * 60 * 1000).toISOString(),
          usageLimit: 1,
          appliesOncePerCustomer: true,
          // Only this customer can use this code
          customerSelection: {
            customers: { add: [`gid://shopify/Customer/${customerId}`] },
          },
          // Shopify itself enforces that the real cart is at least this big,
          // so the % cap can't be bypassed by sending a fake subtotal.
          minimumRequirement: {
            subtotal: {
              greaterThanOrEqualToSubtotal: (cartSubtotalCents / 100).toFixed(2),
            },
          },
          customerGets: {
            value: {
              discountAmount: {
                amount: redeemAmountDecimal,
                appliesOnEachItem: false,
              },
            },
            items: { all: true },
          },
        },
      },
    });

    const result = await response.json();
    const payload = result?.data?.discountCodeBasicCreate;
    const userErrors = payload?.userErrors || [];

    if (userErrors.length > 0 || !payload?.codeDiscountNode?.id) {
      return Response.json(
        { error: userErrors[0]?.message || "Could not create wallet discount" },
        { status: 400 }
      );
    }

    const discountNodeId = payload.codeDiscountNode.id;

    // Atomic debit: only succeeds if balance is still enough (prevents double-spend)
    const debited = await prisma.$transaction(async (tx) => {
      const upd = await tx.wallet.updateMany({
        where: { id: wallet.id, balanceCents: { gte: redeemCents } },
        data: { balanceCents: { decrement: redeemCents } },
      });
      if (upd.count === 0) return null;

      await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: "DEBIT_REDEEM",
          amountCents: redeemCents,
          discountCode: code,
          note: `Redeemed $${redeemAmountDecimal} at checkout (${code})`,
        },
      });

      return tx.wallet.findUnique({ where: { id: wallet.id } });
    });

    if (!debited) {
      await deleteDiscountNode(admin, discountNodeId);
      return Response.json({ error: "Insufficient wallet balance" }, { status: 400 });
    }

    return Response.json({
      ok: true,
      discountCode: code,
      redeemedCents: redeemCents,
      remainingBalanceCents: debited.balanceCents,
    });
  }

  // ---------------------------------------------------------------------
  // RELEASE: customer removes an unused wallet code -> delete code + refund
  // ---------------------------------------------------------------------
  if (subRoute === "release") {
    const code = String(body.code || "").trim();
    if (!code.startsWith("WALLET-")) {
      return Response.json({ error: "Invalid wallet code" }, { status: 400 });
    }

    const debitTx = await prisma.walletTransaction.findFirst({
      where: {
        discountCode: code,
        type: "DEBIT_REDEEM",
        wallet: { shop, shopifyCustomerId: customerId },
      },
    });

    if (!debitTx) {
      return Response.json({ error: "Wallet code not found" }, { status: 404 });
    }

    const alreadyRefunded = await prisma.walletTransaction.findFirst({
      where: { walletId: debitTx.walletId, discountCode: code, type: "CREDIT_REFUND" },
    });
    if (alreadyRefunded) {
      return Response.json({ ok: true, alreadyReleased: true });
    }

    const lookup = await admin.graphql(
      `#graphql
        query codeByCode($code: String!) {
          codeDiscountNodeByCode(code: $code) {
            id
            codeDiscount {
              ... on DiscountCodeBasic {
                asyncUsageCount
              }
            }
          }
        }
      `,
      { variables: { code } }
    );
    const lookupJson = await lookup.json();
    const node = lookupJson?.data?.codeDiscountNodeByCode;

    if ((node?.codeDiscount?.asyncUsageCount || 0) > 0) {
      return Response.json({ error: "This wallet code was already used on an order." }, { status: 400 });
    }

    await deleteDiscountNode(admin, node?.id);

    await prisma.$transaction(async (tx) => {
      await tx.wallet.update({
        where: { id: debitTx.walletId },
        data: { balanceCents: { increment: debitTx.amountCents } },
      });

      await tx.walletTransaction.create({
        data: {
          walletId: debitTx.walletId,
          type: "CREDIT_REFUND",
          amountCents: debitTx.amountCents,
          discountCode: code,
          note: `Refund of unused wallet code ${code}`,
        },
      });
    });

    return Response.json({ ok: true, refundedCents: debitTx.amountCents });
  }

  return Response.json({ error: "Unknown proxy POST endpoint" }, { status: 404 });
};