import { authenticate, unauthenticated } from "../shopify.server";
import prisma from "../db.server";

function extractNumericId(gid) {
  return String(gid || "").split("/").pop();
}

export const loader = async ({ request }) => {
  const { sessionToken, cors } = await authenticate.public.customerAccount(request);
  const shop = sessionToken.dest.replace(/^https?:\/\//, "");
  const shopifyCustomerId = extractNumericId(sessionToken.sub);

  const settings = await prisma.walletSettings.upsert({
    where: { shop },
    update: {},
    create: { shop, cashbackPercent: 5, maxRedeemPercent: 15, isEnabled: true },
  });

  const wallet = await prisma.wallet.upsert({
    where: {
      shop_shopifyCustomerId: { shop, shopifyCustomerId },
    },
    update: {},
    create: { shop, shopifyCustomerId, balanceCents: 0 },
  });

  const transactions = await prisma.walletTransaction.findMany({
    where: { walletId: wallet.id },
    orderBy: { createdAt: "desc" },
    take: 15,
  });

  return cors(
    Response.json({
      ok: true,
      balanceCents: wallet.balanceCents,
      cashbackPercent: settings.cashbackPercent,
      maxRedeemPercent: settings.maxRedeemPercent,
      transactions,
    })
  );
};

export const action = async ({ request }) => {
  const { sessionToken, cors } = await authenticate.public.customerAccount(request);
  const shop = sessionToken.dest.replace(/^https?:\/\//, "");
  const shopifyCustomerId = extractNumericId(sessionToken.sub);

  const { admin } = await unauthenticated.admin(shop);

  const settings = await prisma.walletSettings.upsert({
    where: { shop },
    update: {},
    create: { shop, cashbackPercent: 5, maxRedeemPercent: 15, isEnabled: true },
  });

  const query = `#graphql
    query getCustomerPaidOrders($query: String!) {
      orders(first: 10, query: $query, sortKey: CREATED_AT, reverse: true) {
        nodes {
          id
          name
          displayFinancialStatus
          currentSubtotalPriceSet {
            shopMoney {
              amount
            }
          }
        }
      }
    }
  `;

  const response = await admin.graphql(query, {
    variables: {
      query: `customer_id:${shopifyCustomerId} financial_status:paid`,
    },
  });

  const result = await response.json();
  const orders = result?.data?.orders?.nodes || [];

  const wallet = await prisma.wallet.upsert({
    where: {
      shop_shopifyCustomerId: { shop, shopifyCustomerId },
    },
    update: {},
    create: { shop, shopifyCustomerId, balanceCents: 0 },
  });

  let newlyCreditedCents = 0;

  for (const order of orders) {
    const numericOrderId = extractNumericId(order.id);
    const subtotalDollars = Number(order.currentSubtotalPriceSet?.shopMoney?.amount || 0);
    const cashbackCents = Math.floor((subtotalDollars * 100 * settings.cashbackPercent) / 100);

    if (cashbackCents <= 0) continue;

    const existing = await prisma.walletTransaction.findUnique({
      where: {
        walletId_orderId_type: {
          walletId: wallet.id,
          orderId: numericOrderId,
          type: "CREDIT_CASHBACK",
        },
      },
    });

    if (!existing) {
      await prisma.$transaction(async (tx) => {
        await tx.wallet.update({
          where: { id: wallet.id },
          data: { balanceCents: { increment: cashbackCents } },
        });

        await tx.walletTransaction.create({
          data: {
            walletId: wallet.id,
            type: "CREDIT_CASHBACK",
            amountCents: cashbackCents,
            orderId: numericOrderId,
            orderName: order.name,
            note: `${settings.cashbackPercent}% Cashback on Order ${order.name}`,
          },
        });
      });

      newlyCreditedCents += cashbackCents;
    }
  }

  const updatedWallet = await prisma.wallet.findUnique({
    where: { id: wallet.id },
  });

  const transactions = await prisma.walletTransaction.findMany({
    where: { walletId: wallet.id },
    orderBy: { createdAt: "desc" },
    take: 25,
  });

  return cors(
    Response.json({
      ok: true,
      newlyCreditedCents,
      balanceCents: updatedWallet?.balanceCents || 0,
      transactions,
    })
  );
};