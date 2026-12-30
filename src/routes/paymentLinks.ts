/**
 * payment links router
 *
 * POST   /payment-links               PRO+ — create link
 * GET    /payment-links               PRO+ — list links
 * GET    /payment-links/:id           PRO+ — get single link
 * PATCH  /payment-links/:id           PRO+ — update link
 * DELETE /payment-links/:id           PRO+ — delete link
 * GET    /payment-links/:id/public    PUBLIC — hosted page payload
 * POST   /payment-links/:id/confirm   PUBLIC — buyer payment confirmation
 */

import { paidBeforeLink, receiptDateReadings } from '../utils/receiptDate';
import { Prisma } from '@prisma/client';
import { resolveAppUrl } from '../config/appUrl';
import { Router, Request, Response, NextFunction } from 'express';
import { prepareVerification, runSmartVerify } from '../services/verifyUniversal';
import { extractPaymentDetails, extractPayerAccount, maskCbeAccount, payerMatches } from '../utils/paymentMatch';
import { checkReceiptRecipient, payoutAccountDestination } from '../utils/recipientCheck';
import { creditedPartyFromData } from '../utils/verifyRecipient';
import {
  isEnumValue,
  isValidPaymentAmount,
  isWithinByteLimit,
  MAX_PAYMENT_AMOUNT_ETB,
  MIN_PAYMENT_AMOUNT_ETB,
  MYSQL_VARCHAR_BYTES,
} from '../utils/fieldLimits';
import { sendBuyerPurchaseEmail } from '../utils/purchaseEmail';
import { prisma } from '../utils/prisma';
import logger from '../utils/logger';
import { emitWorkspaceEvent } from '../utils/workspaceEvents';
import { extractLegacyCbeUrlData, isNewCbeReference } from '../utils/cbeReference';
import { getRequestIp } from '../utils/requestIp';
import { assertBrowserNavigableUrl } from '../utils/safeUrl';
import { MemoryWindowCounter } from '../utils/expiringStore';

const router = Router();

const APP_URL = resolveAppUrl();
const MAX_EXPIRES_MINUTES = 1440;
const VALID_PROVIDERS = ['telebirr', 'cbe', 'dashen', 'abyssinia', 'cbebirr', 'mpesa'] as const;

type AuthSource = 'DASHBOARD' | 'API_KEY';

function getAuthContext(req: Request): {
  workspaceId: string;
  creatorType: AuthSource;
  createdByKeyId: string | null;
} | null {
  const apiKeyData = (req as any).apiKeyData as { id: string; workspaceId: string } | null;
  const workspaceContext = (req as any).workspaceContext as {
    workspace: { id: string };
    source: 'dashboard' | 'api_key';
  } | null;

  if (workspaceContext?.source === 'dashboard') {
    return {
      workspaceId: workspaceContext.workspace.id,
      creatorType: 'DASHBOARD',
      createdByKeyId: null,
    };
  }

  if (apiKeyData) {
    return {
      workspaceId: apiKeyData.workspaceId,
      creatorType: 'API_KEY',
      createdByKeyId: apiKeyData.id,
    };
  }

  return null;
}

function normaliseProviders(input: unknown): string[] | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const providers = [...new Set(input.filter((v): v is string => typeof v === 'string').map((v) => v.trim().toLowerCase()))];
  if (providers.length === 0) return null;
  const invalid = providers.filter((provider) => !VALID_PROVIDERS.includes(provider as (typeof VALID_PROVIDERS)[number]));
  if (invalid.length > 0) return null;
  return providers;
}

function ensureValidRedirectUrl(url: string | undefined): string | null {
  if (!url) return null;
  // Rendered as an href on the buyer's checkout page and returned by the public
  // confirm response, so only http(s) may be stored.
  try {
    return assertBrowserNavigableUrl(url).toString();
  } catch {
    return null;
  }
}

function normaliseOrderReference(reference: string): string {
  return reference.trim().toUpperCase();
}

type PublicOrderSummary = {
  id: string;
  buyerName: string | null;
  buyerEmail: string | null;
  buyerPhone: string | null;
  reference: string;
  provider: string;
  amountPaid: number;
  createdAt: string;
  redirectUrl: string | null;
  successMessage: string | null;
  deliveryUrl: string | null;
  productName: string | null;
};

function toPublicOrderSummary(order: {
  id: string;
  buyerName: string | null;
  buyerEmail: string | null;
  buyerPhone: string | null;
  reference: string;
  provider: string;
  amountPaid: number;
  createdAt: Date;
}, paymentLink: {
  name: string;
  redirectUrl: string | null;
  product: { name: string; successMessage: string | null; deliveryUrl: string | null } | null;
}): PublicOrderSummary {
  return {
    id: order.id,
    buyerName: order.buyerName,
    buyerEmail: order.buyerEmail,
    buyerPhone: order.buyerPhone,
    reference: order.reference,
    provider: order.provider,
    amountPaid: order.amountPaid,
    createdAt: order.createdAt.toISOString(),
    redirectUrl: paymentLink.redirectUrl ?? null,
    successMessage: paymentLink.product?.successMessage ?? null,
    deliveryUrl: paymentLink.product?.deliveryUrl ?? null,
    productName: paymentLink.product?.name ?? paymentLink.name,
  };
}

function normaliseBuyerEmail(value: unknown): string | null | 'invalid' {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return 'invalid';

  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  // Order.buyerEmail is a VARCHAR(191); longer is a 500 from the driver, and this
  // is an unauthenticated endpoint.
  if (!isWithinByteLimit(trimmed)) return 'invalid';
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : 'invalid';
}

function normaliseBuyerName(value: unknown): string | null | 'invalid' {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return 'invalid';
  const trimmed = value.trim();
  if (trimmed.length === 0) return 'invalid';
  return isWithinByteLimit(trimmed) ? trimmed : 'invalid';
}

function normaliseBuyerPhone(value: unknown): string | null | 'invalid' {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return 'invalid';
  const trimmed = value.trim();
  if (!trimmed) return null;
  return /^(09|07)\d{8}$/.test(trimmed) || /^251(9|7)\d{8}$/.test(trimmed) ? trimmed : 'invalid';
}

async function findOrderByReferenceCaseInsensitive(reference: string): Promise<{
  id: string;
  paymentLinkId: string;
} | null> {
  // Sargable on purpose. `Order.reference` is @unique, so an index exists — but
  // wrapping the column in UPPER() makes the predicate non-sargable and MySQL/TiDB
  // full-scans the whole Order table. This runs on the unauthenticated confirm
  // endpoint, which is the hottest public route in the service, and Order grows
  // without bound.
  //
  // The lookup is exact rather than case-insensitive because every writer already
  // stores it uppercased through normaliseOrderReference(). The unique index
  // therefore both matches and enforces the case the code expects.
  const rows = await prisma.$queryRaw<Array<{ id: string; paymentLinkId: string }>>`
    SELECT id, paymentLinkId
    FROM \`Order\`
    WHERE reference = ${normaliseOrderReference(reference)}
    LIMIT 1
  `;

  return rows[0] ?? null;
}

function resolveExpiresAt(expiresInMinutes: unknown): Date | null | 'invalid' {
  if (expiresInMinutes === null || expiresInMinutes === undefined || expiresInMinutes === '') {
    return null;
  }
  if (typeof expiresInMinutes !== 'number' || !Number.isFinite(expiresInMinutes) || expiresInMinutes <= 0) {
    return 'invalid';
  }
  const minutes = Math.min(Math.floor(expiresInMinutes), MAX_EXPIRES_MINUTES);
  return new Date(Date.now() + minutes * 60 * 1000);
}

function materialiseLinkStatus<T extends { id: string; status: string; expiresAt: Date | null }>(
  links: T[],
): T[] {
  const now = new Date();
  const expiredIds = links
    .filter((link) => link.status === 'ACTIVE' && link.expiresAt && link.expiresAt < now)
    .map((link) => link.id);

  if (expiredIds.length > 0) {
    void prisma.paymentLink
      .updateMany({ where: { id: { in: expiredIds } }, data: { status: 'EXPIRED' } })
      .catch((error) => logger.error('Failed to expire payment links:', error));
  }

  return links.map((link) => ({
    ...link,
    status: link.status === 'ACTIVE' && link.expiresAt && link.expiresAt < now ? 'EXPIRED' : link.status,
  }));
}

async function getWorkspacePayoutAccounts(workspaceId: string, ids: string[]) {
  return prisma.payoutAccount.findMany({
    where: {
      workspaceId,
      active: true,
      id: { in: ids },
    },
    select: {
      id: true,
      label: true,
      account: true,
      type: true,
      providersAllowed: true,
      isDefault: true,
    },
  });
}

function ensureProviderCoverage(
  acceptedProviders: string[],
  payoutAccounts: Array<{ providersAllowed: unknown }>,
): string | null {
  for (const provider of acceptedProviders) {
    const matching = payoutAccounts.filter((account) => {
      const allowed = Array.isArray(account.providersAllowed) ? account.providersAllowed as string[] : [];
      return allowed.includes(provider);
    });

    if (matching.length === 0) {
      return `No selected payout account supports ${provider}.`;
    }
    if (matching.length > 1) {
      return `More than one selected payout account supports ${provider}. Use exactly one payout account per accepted provider.`;
    }
  }
  return null;
}

function pickPayoutAccountForProvider<T extends { account: string; providersAllowed: unknown }>(
  provider: string,
  payoutAccounts: T[],
): T | null {
  const matches = payoutAccounts.filter((account) => {
    const allowed = Array.isArray(account.providersAllowed) ? account.providersAllowed as string[] : [];
    return allowed.includes(provider);
  });
  return matches.length === 1 ? matches[0] : null;
}

async function resolveRawApiKey(createdByKeyId: string | null, workspaceId: string, provider: string) {
  if (createdByKeyId) {
    const keyRecord = await prisma.apiKey.findUnique({
      where: { id: createdByKeyId },
      select: { key: true },
    });
    if (keyRecord?.key) return keyRecord.key;
  }

  if (provider === 'cbebirr') {
    const fallbackKey = await prisma.apiKey.findFirst({
      where: {
        workspaceId,
        isActive: true,
        key: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      select: { key: true },
    });
    return fallbackKey?.key ?? undefined;
  }

  return undefined;
}

router.post('/', async (req: Request, res: Response): Promise<void> => {
  const auth = getAuthContext(req);
  if (!auth) {
    res.status(401).json({ success: false, error: 'Authentication required.' });
    return;
  }

  const {
    productId,
    customAmount,
    name,
    acceptedProviders: rawProviders,
    redirectUrl: rawRedirectUrl,
    expiresInMinutes,
    payoutAccountIds,
  } = req.body as {
    productId?: string;
    customAmount?: number;
    name?: string;
    acceptedProviders?: unknown;
    redirectUrl?: string;
    expiresInMinutes?: number | null;
    payoutAccountIds?: string[];
  };

  const hasProduct = typeof productId === 'string' && productId.trim() !== '';
  // Bounded, not just `> 0`. The confirm path compares with a bare `<` and no
  // epsilon, so a link priced at 1e-300 was satisfied by any positive payment,
  // and 1e400 parses to Infinity and passed the old check.
  const hasCustomAmount = isValidPaymentAmount(customAmount);

  if (hasProduct === hasCustomAmount) {
    res.status(400).json({ success: false, error: 'Provide exactly one of productId or customAmount.' });
    return;
  }

  if (customAmount !== undefined && !hasCustomAmount) {
    res.status(400).json({
      success: false,
      error: `customAmount must be a finite number between ${MIN_PAYMENT_AMOUNT_ETB} and ${MAX_PAYMENT_AMOUNT_ETB}.`,
    });
    return;
  }

  if (name !== undefined && !isWithinByteLimit(name)) {
    res.status(400).json({ success: false, error: `name must be at most ${MYSQL_VARCHAR_BYTES} bytes.` });
    return;
  }

  const acceptedProviders = normaliseProviders(rawProviders);
  if (!acceptedProviders) {
    res.status(400).json({ success: false, error: 'acceptedProviders must be a non-empty array of supported providers.' });
    return;
  }

  const redirectUrl = ensureValidRedirectUrl(rawRedirectUrl);
  if (rawRedirectUrl && !redirectUrl) {
    res.status(400).json({ success: false, error: 'redirectUrl must be a valid URL.' });
    return;
  }

  const expiresAt = resolveExpiresAt(expiresInMinutes);
  if (expiresAt === 'invalid') {
    res.status(400).json({ success: false, error: 'expiresInMinutes must be a positive number when provided.' });
    return;
  }

  const requestedPayoutIds = Array.isArray(payoutAccountIds)
    ? [...new Set(payoutAccountIds.filter((id): id is string => typeof id === 'string' && id.trim() !== ''))]
    : [];

  try {
    if (hasProduct) {
      const product = await prisma.product.findFirst({
        where: { id: productId!.trim(), workspaceId: auth.workspaceId, active: true },
        include: {
          payoutAccounts: {
            where: { active: true },
            select: {
              id: true,
              label: true,
              account: true,
              type: true,
              providersAllowed: true,
              isDefault: true,
            },
          },
        },
      });

      if (!product) {
        res.status(404).json({ success: false, error: 'Product not found.' });
        return;
      }

      const payoutAccounts = requestedPayoutIds.length > 0
        ? product.payoutAccounts.filter((account) => requestedPayoutIds.includes(account.id))
        : product.payoutAccounts;

      if (payoutAccounts.length === 0) {
        res.status(400).json({ success: false, error: 'This product has no active payout accounts available for the payment link.' });
        return;
      }

      const coverageError = ensureProviderCoverage(acceptedProviders, payoutAccounts);
      if (coverageError) {
        res.status(400).json({ success: false, error: coverageError });
        return;
      }

      const created = await prisma.paymentLink.create({
        data: {
          workspaceId: auth.workspaceId,
          productId: product.id,
          createdByKeyId: auth.createdByKeyId,
          creatorType: auth.creatorType,
          name: product.name,
          mode: 'PRODUCT',
          fixedAmount: product.price,
          acceptedProviders,
          redirectUrl,
          expiresAt,
          payoutAccounts: {
            connect: payoutAccounts.map((account) => ({ id: account.id })),
          },
        },
        include: {
          product: { select: { id: true, name: true, price: true } },
          payoutAccounts: { select: { id: true, label: true, account: true, providersAllowed: true, type: true } },
          _count: { select: { orders: true } },
        },
      });

      res.status(201).json({
        success: true,
        paymentLink: created,
        paymentLinkUrl: `${APP_URL}/pl/${created.id}`,
      });
      return;
    }

    if (requestedPayoutIds.length === 0) {
      res.status(400).json({ success: false, error: 'payoutAccountIds is required for custom payment links.' });
      return;
    }

    const payoutAccounts = await getWorkspacePayoutAccounts(auth.workspaceId, requestedPayoutIds);
    if (payoutAccounts.length !== requestedPayoutIds.length) {
      res.status(400).json({ success: false, error: 'One or more payout accounts were not found.' });
      return;
    }

    const coverageError = ensureProviderCoverage(acceptedProviders, payoutAccounts);
    if (coverageError) {
      res.status(400).json({ success: false, error: coverageError });
      return;
    }

    const trimmedName = typeof name === 'string' ? name.trim() : '';
    if (!trimmedName) {
      res.status(400).json({ success: false, error: 'name is required for custom payment links.' });
      return;
    }

    const created = await prisma.paymentLink.create({
      data: {
        workspaceId: auth.workspaceId,
        createdByKeyId: auth.createdByKeyId,
        creatorType: auth.creatorType,
        name: trimmedName,
        mode: 'CUSTOM',
        fixedAmount: customAmount!,
        acceptedProviders,
        redirectUrl,
        expiresAt,
        payoutAccounts: {
          connect: payoutAccounts.map((account) => ({ id: account.id })),
        },
      },
      include: {
        payoutAccounts: { select: { id: true, label: true, account: true, providersAllowed: true, type: true } },
        _count: { select: { orders: true } },
      },
    });

    res.status(201).json({
      success: true,
      paymentLink: created,
      paymentLinkUrl: `${APP_URL}/pl/${created.id}`,
    });
  } catch (error) {
    logger.error('Failed to create payment link:', error);
    res.status(500).json({ success: false, error: 'Failed to create payment link.' });
  }
});

router.get('/', async (req: Request, res: Response): Promise<void> => {
  const auth = getAuthContext(req);
  if (!auth) {
    res.status(401).json({ success: false, error: 'Authentication required.' });
    return;
  }

  try {
    const paymentLinks = await prisma.paymentLink.findMany({
      where: { workspaceId: auth.workspaceId },
      orderBy: { createdAt: 'desc' },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            price: true,
            description: true,
            imageUrl: true,
            maxBuyers: true,
            successMessage: true,
            deliveryUrl: true,
          },
        },
        payoutAccounts: {
          select: { id: true, label: true, account: true, type: true, providersAllowed: true },
        },
        _count: { select: { orders: true } },
      },
    });

    res.json({ success: true, paymentLinks: materialiseLinkStatus(paymentLinks) });
  } catch (error) {
    logger.error('Failed to list payment links:', error);
    res.status(500).json({ success: false, error: 'Failed to retrieve payment links.' });
  }
});

router.get('/:id', async (req: Request, res: Response): Promise<void> => {
  const auth = getAuthContext(req);
  if (!auth) {
    res.status(401).json({ success: false, error: 'Authentication required.' });
    return;
  }

  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const paymentLink = await prisma.paymentLink.findFirst({
      where: { id, workspaceId: auth.workspaceId },
      include: {
        product: {
          include: {
            payoutAccounts: {
              select: { id: true, label: true, account: true, type: true, providersAllowed: true },
            },
          },
        },
        payoutAccounts: {
          select: { id: true, label: true, account: true, type: true, providersAllowed: true },
        },
        _count: { select: { orders: true } },
      },
    });

    if (!paymentLink) {
      res.status(404).json({ success: false, error: 'Payment link not found.' });
      return;
    }

    const [withStatus] = materialiseLinkStatus([paymentLink]);
    res.json({ success: true, paymentLink: withStatus });
  } catch (error) {
    logger.error('Failed to get payment link:', error);
    res.status(500).json({ success: false, error: 'Failed to retrieve payment link.' });
  }
});

// Exported for the dashboard routes in dashboard.ts, which mount this behind
// session auth. A second copy there would be a second definition of the
// provider-coverage, default-link and redirect rules, and those are the rules
// that decide whether a buyer's payment can resolve an account at confirm time.
const patchHandler = async (req: Request, res: Response): Promise<void> => {
  const auth = getAuthContext(req);
  if (!auth) {
    res.status(401).json({ success: false, error: 'Authentication required.' });
    return;
  }

  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const existing = await prisma.paymentLink.findFirst({
    where: { id, workspaceId: auth.workspaceId },
    include: {
      product: {
        include: {
          payoutAccounts: {
            where: { active: true },
            select: { id: true, label: true, account: true, type: true, providersAllowed: true, isDefault: true },
          },
        },
      },
      payoutAccounts: {
        select: { id: true, label: true, account: true, type: true, providersAllowed: true, isDefault: true },
      },
    },
  });

  if (!existing) {
    res.status(404).json({ success: false, error: 'Payment link not found.' });
    return;
  }

  const {
    name,
    customAmount,
    acceptedProviders: rawProviders,
    redirectUrl: rawRedirectUrl,
    expiresInMinutes,
    payoutAccountIds,
    status,
  } = req.body as {
    name?: string;
    customAmount?: number;
    acceptedProviders?: unknown;
    redirectUrl?: string | null;
    expiresInMinutes?: number | null;
    payoutAccountIds?: string[];
    status?: 'ACTIVE' | 'INACTIVE';
  };

  const acceptedProviders = rawProviders === undefined
    ? (Array.isArray(existing.acceptedProviders) ? existing.acceptedProviders as string[] : [])
    : normaliseProviders(rawProviders);
  if (!acceptedProviders) {
    res.status(400).json({ success: false, error: 'acceptedProviders must be a non-empty array of supported providers.' });
    return;
  }

  const redirectUrl = rawRedirectUrl === undefined
    ? existing.redirectUrl
    : rawRedirectUrl === null
      ? null
      : ensureValidRedirectUrl(rawRedirectUrl);
  if (rawRedirectUrl !== undefined && rawRedirectUrl !== null && !redirectUrl) {
    res.status(400).json({ success: false, error: 'redirectUrl must be a valid URL.' });
    return;
  }

  const expiresAt = expiresInMinutes === undefined
    ? existing.expiresAt
    : resolveExpiresAt(expiresInMinutes);
  if (expiresAt === 'invalid') {
    res.status(400).json({ success: false, error: 'expiresInMinutes must be a positive number when provided.' });
    return;
  }

  let resolvedPayoutAccounts = existing.payoutAccounts;
  if (Array.isArray(payoutAccountIds)) {
    const uniqueIds = [...new Set(payoutAccountIds.filter((id): id is string => typeof id === 'string' && id.trim() !== ''))];
    if (uniqueIds.length === 0) {
      res.status(400).json({ success: false, error: 'At least one payout account is required.' });
      return;
    }

    if (existing.productId) {
      const productAccounts = existing.product?.payoutAccounts ?? [];
      resolvedPayoutAccounts = productAccounts.filter((account) => uniqueIds.includes(account.id));
    } else {
      resolvedPayoutAccounts = await getWorkspacePayoutAccounts(auth.workspaceId, uniqueIds);
    }

    if (resolvedPayoutAccounts.length !== uniqueIds.length) {
      res.status(400).json({ success: false, error: 'One or more payout accounts were not found.' });
      return;
    }
  }

  const coverageError = ensureProviderCoverage(acceptedProviders, resolvedPayoutAccounts);
  if (coverageError) {
    res.status(400).json({ success: false, error: coverageError });
    return;
  }

  if (status !== undefined && !isEnumValue(['ACTIVE', 'INACTIVE'], status)) {
    res.status(400).json({ success: false, error: "status must be either 'ACTIVE' or 'INACTIVE'." });
    return;
  }
  if (typeof name === 'string' && !isWithinByteLimit(name)) {
    res.status(400).json({ success: false, error: `name must be at most ${MYSQL_VARCHAR_BYTES} bytes.` });
    return;
  }
  if (customAmount !== undefined && !isValidPaymentAmount(customAmount)) {
    res.status(400).json({
      success: false,
      error: `customAmount must be a finite number between ${MIN_PAYMENT_AMOUNT_ETB} and ${MAX_PAYMENT_AMOUNT_ETB}.`,
    });
    return;
  }

  if (existing.isDefaultForProduct && status === 'INACTIVE') {
    res.status(400).json({ success: false, error: 'The default product payment link cannot be deactivated.' });
    return;
  }

  try {
    const updated = await prisma.paymentLink.update({
      where: { id: existing.id },
      data: {
        ...(existing.mode === 'CUSTOM' && typeof name === 'string' ? { name: name.trim() || existing.name } : {}),
        ...(existing.mode === 'CUSTOM' && typeof customAmount === 'number' ? { fixedAmount: customAmount } : {}),
        acceptedProviders,
        redirectUrl,
        expiresAt: expiresAt as Date | null,
        ...(status ? { status } : {}),
        payoutAccounts: {
          set: resolvedPayoutAccounts.map((account) => ({ id: account.id })),
        },
      },
      include: {
        product: { select: { id: true, name: true, price: true, description: true, imageUrl: true, maxBuyers: true, successMessage: true, deliveryUrl: true } },
        payoutAccounts: { select: { id: true, label: true, account: true, type: true, providersAllowed: true } },
        _count: { select: { orders: true } },
      },
    });

    res.json({ success: true, paymentLink: updated });
  } catch (error) {
    logger.error('Failed to update payment link:', error);
    res.status(500).json({ success: false, error: 'Failed to update payment link.' });
  }
};

const deleteHandler = async (req: Request, res: Response): Promise<void> => {
  const auth = getAuthContext(req);
  if (!auth) {
    res.status(401).json({ success: false, error: 'Authentication required.' });
    return;
  }

  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const existing = await prisma.paymentLink.findFirst({
    where: { id, workspaceId: auth.workspaceId },
    select: { id: true, isDefaultForProduct: true },
  });

  if (!existing) {
    res.status(404).json({ success: false, error: 'Payment link not found.' });
    return;
  }
  if (existing.isDefaultForProduct) {
    res.status(400).json({ success: false, error: 'The default payment link can only be deleted by deleting its product.' });
    return;
  }

  await prisma.paymentLink.delete({ where: { id: existing.id } });
  res.json({ success: true });
};

router.patch('/:id', patchHandler);
router.delete('/:id', deleteHandler);

router.get('/:id/public', async (req: Request, res: Response): Promise<void> => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const paymentLink = await prisma.paymentLink.findUnique({
      where: { id },
      include: {
        product: {
          include: {
            workspace: { select: { name: true } },
          },
        },
        payoutAccounts: {
          select: { id: true, label: true, account: true, type: true, providersAllowed: true },
        },
      },
    });

    if (!paymentLink) {
      res.status(404).json({ success: false, error: 'Payment link not found.' });
      return;
    }

    const [withStatus] = materialiseLinkStatus([paymentLink]);

    // A link that is not ACTIVE has stopped selling, so this is a 409 rather than
    // a payload the checkout page renders as still-buyable. The status was
    // computed and returned but never acted on.
    //
    // `successMessage` and `deliveryUrl` are also withheld here. They are the
    // fulfilment artefacts — the course link, the credential, the download — and
    // a merchant who deactivates a link or lets it expire has explicitly stopped
    // selling. They are returned by the confirm response, which is the only point
    // at which a buyer is entitled to them, and by the authenticated
    // recent-order route.
    if (withStatus.status !== 'ACTIVE') {
      res.status(409).json({
        success: false,
        error: 'This payment link is no longer available.',
        status: withStatus.status,
      });
      return;
    }

    // This route is unauthenticated, so the response is assembled field by field
    // rather than by handing the row back. It previously returned the whole
    // record, which published the merchant's full payout account number, their
    // workspaceId, createdByKeyId and workspace name to anyone who had a link id
    // — and link ids turn up in browser history, Referer headers and anything a
    // buyer was sent. The checkout page reads only name, status, fixedAmount,
    // acceptedProviders, expiresAt and the product block, so nothing else was
    // ever needed.
    const product = paymentLink.product;
    res.json({
      success: true,
      paymentLink: {
        id: paymentLink.id,
        name: paymentLink.name,
        mode: paymentLink.mode,
        status: withStatus.status,
        fixedAmount: paymentLink.fixedAmount,
        acceptedProviders: paymentLink.acceptedProviders,
        expiresAt: paymentLink.expiresAt,
        redirectUrl: paymentLink.redirectUrl,
        product: product
          ? {
              id: product.id,
              name: product.name,
              description: product.description,
              imageUrl: product.imageUrl,
              price: product.price,
            }
          : null,
      },
    });
  } catch (error) {
    logger.error('Failed to get public payment link:', error);
    res.status(500).json({ success: false, error: 'Failed to retrieve payment link.' });
  }
});

router.get('/:id/recent-order', async (req: Request, res: Response): Promise<void> => {
  // This route previously took no auth context and derived the tenant from the
  // client-supplied link id, so any authenticated workspace could read another
  // tenant's order (buyer name, email, phone, reference, amount) by passing a
  // foreign link id. Scope it exactly like GET /payment-links/:id.
  const auth = getAuthContext(req);
  if (!auth) {
    res.status(401).json({ success: false, error: 'Authentication required.' });
    return;
  }

  const orderId = typeof req.query.orderId === 'string' ? req.query.orderId.trim() : '';
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const paymentLink = await prisma.paymentLink.findFirst({
      where: { id, workspaceId: auth.workspaceId },
      select: {
        id: true,
        workspaceId: true,
        productId: true,
        redirectUrl: true,
        name: true,
        product: {
          select: {
            id: true,
            name: true,
            successMessage: true,
            deliveryUrl: true,
          },
        },
      },
    });

    if (!paymentLink) {
      res.status(404).json({ success: false, error: 'Payment link not found.' });
      return;
    }

    // Without an orderId, answer with this link's newest order. Scoped by link,
    // never by product: a product's links must not report each other's sales.
    const order = await prisma.order.findFirst({
      where: {
        workspaceId: paymentLink.workspaceId,
        status: 'PAID',
        ...(orderId
          ? {
              id: orderId,
              ...(paymentLink.productId
                ? { productId: paymentLink.productId }
                : { paymentLinkId: paymentLink.id }),
            }
          : { paymentLinkId: paymentLink.id }),
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        buyerName: true,
        buyerEmail: true,
        buyerPhone: true,
        reference: true,
        provider: true,
        amountPaid: true,
        createdAt: true,
      },
    });

    if (!order) {
      res.status(404).json({ success: false, error: 'Order not found.' });
      return;
    }

    res.json({ success: true, recentOrder: toPublicOrderSummary(order, paymentLink) });
  } catch (error) {
    logger.error('Failed to get recent order for payment link:', error);
    res.status(500).json({ success: false, error: 'Failed to retrieve the recent order.' });
  }
});

// Confirming a payment link is deliberately unauthenticated — a buyer has no
// key — but the handler calls the provider directly, so without a limit it is an
// unmetered way to drive real Telebirr/CBE/M-Pesa traffic through the paid
// relays, and a way to flood a merchant's webhook endpoints. Throttle per link
// and per client before any provider work happens.
const confirmThrottle = new MemoryWindowCounter();
const CONFIRM_WINDOW_MS = 60 * 60 * 1000;
const CONFIRM_MAX_PER_LINK = 20;
const CONFIRM_MAX_PER_IP = 60;

function confirmThrottleMiddleware(req: Request, res: Response, next: NextFunction): void {
  const linkId = (Array.isArray(req.params.id) ? req.params.id[0] : req.params.id) || 'unknown';
  const ip = getRequestIp(req);

  const perLink = confirmThrottle.increment(`link:${linkId}`, CONFIRM_WINDOW_MS);
  if (perLink.count > CONFIRM_MAX_PER_LINK) {
    res.status(429).json({ success: false, error: 'Too many payment attempts for this link. Try again later.' });
    return;
  }
  const perIp = confirmThrottle.increment(`ip:${ip}`, CONFIRM_WINDOW_MS);
  if (perIp.count > CONFIRM_MAX_PER_IP) {
    res.status(429).json({ success: false, error: 'Too many payment attempts. Try again later.' });
    return;
  }
  next();
}

router.post('/:id/confirm', confirmThrottleMiddleware, async (req: Request, res: Response): Promise<void> => {
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const {
    reference,
    provider,
    suffix,
    phoneNumber,
    buyerPhone,
    buyerName,
    buyerEmail,
  } = req.body as {
    reference?: string;
    provider?: string;
    suffix?: string;
    phoneNumber?: string;
    buyerPhone?: string;
    buyerName?: string;
    buyerEmail?: string;
  };

  const trimmedReference = typeof reference === 'string' ? reference.trim() : '';
  const normalizedReference = normaliseOrderReference(trimmedReference);
  const trimmedProvider = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  const normalizedBuyerName = normaliseBuyerName(buyerName);
  const normalizedBuyerPhone = normaliseBuyerPhone(buyerPhone ?? phoneNumber);
  const normalizedBuyerEmail = normaliseBuyerEmail(buyerEmail);

  if (!trimmedReference) {
    res.status(400).json({ success: false, error: 'reference is required.' });
    return;
  }
  if (!trimmedProvider) {
    res.status(400).json({ success: false, error: 'provider is required.' });
    return;
  }
  if (normalizedBuyerName === 'invalid' || !normalizedBuyerName) {
    res.status(400).json({ success: false, error: 'buyerName is required.' });
    return;
  }
  if (normalizedBuyerPhone === 'invalid') {
    res.status(400).json({ success: false, error: 'buyerPhone must be a valid Ethiopian phone number.' });
    return;
  }
  if (normalizedBuyerEmail === 'invalid') {
    res.status(400).json({ success: false, error: 'buyerEmail must be a valid email address.' });
    return;
  }
  if (!normalizedBuyerEmail) {
    res.status(400).json({ success: false, error: 'buyerEmail is required.' });
    return;
  }
  if (trimmedProvider === 'cbebirr' && !normalizedBuyerPhone) {
    res.status(400).json({ success: false, error: 'buyerPhone is required for CBE Birr payments.' });
    return;
  }

  const paymentLink = await prisma.paymentLink.findUnique({
    where: { id },
    include: {
      product: {
        include: {
          workspace: {
            select: { name: true },
          },
        },
      },
      payoutAccounts: {
        // `active: true` here, and this is load-bearing. Deactivating a payout
        // account does not disconnect it from products or links, so without the
        // filter a merchant who retires the old number and adds a new one leaves
        // every live link with two accounts for the same provider —
        // pickPayoutAccountForProvider returns null for 0 or 2 matches — and every
        // one of those links answers 422 forever on a payment the buyer already
        // made. There is no repair path from the API.
        where: { active: true },
        select: { id: true, label: true, accountHolderName: true, account: true, type: true, providersAllowed: true, providerAccounts: true },
      },
    },
  });

  if (!paymentLink) {
    res.status(404).json({ success: false, error: 'Payment link not found.' });
    return;
  }

  const [withStatus] = materialiseLinkStatus([paymentLink]);
  if (withStatus.status !== 'ACTIVE') {
    res.status(400).json({ success: false, error: 'This payment link is not active.' });
    return;
  }

  const acceptedProviders = Array.isArray(paymentLink.acceptedProviders) ? paymentLink.acceptedProviders as string[] : [];
  if (!acceptedProviders.includes(trimmedProvider)) {
    res.status(400).json({
      success: false,
      error: `This payment link only accepts: ${acceptedProviders.join(', ')}.`,
    });
    return;
  }

  const payoutAccount = pickPayoutAccountForProvider(trimmedProvider, paymentLink.payoutAccounts);
  if (!payoutAccount) {
    res.status(422).json({
      success: false,
      error: `Could not resolve a unique payout account for provider ${trimmedProvider}.`,
    });
    return;
  }

  // The provider's own destination, not the record's primary account: a
  // unified account holds a different number per provider, and comparing a
  // CBE receipt against the Telebirr phone on the same record would reject
  // every correct payment into that account.
  const expectedAccount = payoutAccountDestination(payoutAccount, trimmedProvider);

  const existingOrder = await findOrderByReferenceCaseInsensitive(trimmedReference);
  if (existingOrder) {
    const duplicateOrder = await prisma.order.findUnique({
      where: { id: existingOrder.id },
      select: {
        id: true,
        workspaceId: true,
        paymentLinkId: true,
        buyerName: true,
        buyerEmail: true,
        buyerPhone: true,
        reference: true,
        provider: true,
        amountPaid: true,
        createdAt: true,
      },
    });

    const belongsToCurrentBuyer =
      // Same link, not merely same workspace. Gating on the workspace plus a
      // known email address let anyone holding a leaked reference *and* a leaked
      // email read another tenant's order — buyer name, phone, amount, reference —
      // from an unauthenticated endpoint. The buyer's own receipt is still
      // returned for the link they actually paid through, which is the only case
      // the checkout page uses it for.
      duplicateOrder?.workspaceId === paymentLink.workspaceId &&
      duplicateOrder.paymentLinkId === paymentLink.id &&
      typeof duplicateOrder.buyerEmail === 'string' &&
      duplicateOrder.buyerEmail.trim().toLowerCase() === normalizedBuyerEmail;

    res.status(409).json({
      success: false,
      code: 'REFERENCE_ALREADY_USED',
      error: 'This payment reference has already been used.',
      alreadyOwnedByCurrentBuyer: belongsToCurrentBuyer,
      existingOrder:
        belongsToCurrentBuyer && duplicateOrder
          ? toPublicOrderSummary(duplicateOrder, paymentLink)
          : null,
    });
    return;
  }

  // Advisory only — a cheap early exit for the common sold-out case. It is not
  // the check that enforces the cap; the atomic claim below is, because two
  // buyers arriving together both read the same "one slot left" here and both
  // proceed. Deliberately kept so the fast path still fails before we spend
  // seconds talking to the payment provider.
  const linkedProduct = paymentLink.product;

  if (linkedProduct && linkedProduct.maxBuyers !== null && paymentLink.productId) {
    const sold = await prisma.order.count({
      where: { productId: paymentLink.productId, status: 'PAID' },
    });
    if (sold >= linkedProduct.maxBuyers) {
      res.status(409).json({ success: false, error: 'Sold out.' });
      return;
    }
  }

  let rawApiKey: string | undefined;
  try {
    rawApiKey = await resolveRawApiKey(paymentLink.createdByKeyId, paymentLink.workspaceId, trimmedProvider);
  } catch {
    rawApiKey = undefined;
  }

  const verificationInput: {
    reference: string;
    suffix?: string;
    phoneNumber?: string;
    apiKey?: string;
  } = {
    reference: trimmedReference,
    apiKey: rawApiKey,
  };

  if (trimmedProvider === 'abyssinia') {
    verificationInput.suffix = suffix?.trim();
  }

  if (trimmedProvider === 'cbe' && !isNewCbeReference(trimmedReference)) {
    // A bare legacy FT reference needs the payer's suffix supplied by the
    // payer. Full legacy URLs already embed that suffix and verifyCBE keeps it;
    // the merchant's payout account is the receiver and must not be used as
    // the receipt lookup key.
    const legacyCbeLink = extractLegacyCbeUrlData(trimmedReference);
    if (!legacyCbeLink) verificationInput.suffix = suffix?.trim();
  }

  if (trimmedProvider === 'cbebirr') {
    verificationInput.phoneNumber = normalizedBuyerPhone ?? undefined;
  }

  // The unique key of an order must be what the provider is actually asked for,
  // not what the buyer typed. Invisible characters, a receipt URL, or the
  // reference and account suffix run together all name one payment.
  const prepared = prepareVerification({ ...verificationInput, provider: trimmedProvider });
  let orderReference = prepared.ok
    ? normaliseOrderReference(prepared.plan.reference)
    : normalizedReference;
  if (prepared.ok) {
    // Anything else (`?x`, `#a`, `/`) can reach the same receipt under a new key.
    if (!/^[A-Z0-9-]+$/.test(orderReference)) {
      res.status(400).json({ success: false, error: 'reference may only contain letters, digits and hyphens.' });
      return;
    }
    if (orderReference !== normalizedReference && (await findOrderByReferenceCaseInsensitive(orderReference))) {
      res.status(409).json({
        success: false,
        code: 'REFERENCE_ALREADY_USED',
        error: 'This payment reference has already been used.',
        alreadyOwnedByCurrentBuyer: false,
        existingOrder: null,
      });
      return;
    }
  }

  const verifyResult = await runSmartVerify({
    ...verificationInput,
    provider: trimmedProvider,
  });

  if (!verifyResult.success) {
    res.status(verifyResult.httpStatus || 422).json({
      success: false,
      error: verifyResult.error ?? 'Payment verification failed.',
      details: verifyResult.details,
    });
    return;
  }

  // A CBE receipt token and the FT number name the same transaction. Key the
  // order on the FT number the bank reports, whichever one the buyer pasted.
  const bankReference = (verifyResult.data as { reference?: unknown } | undefined)?.reference;
  const ft = trimmedProvider === 'cbe' && typeof bankReference === 'string'
    ? bankReference.trim().toUpperCase().match(/^FT[A-Z0-9]{10}/)?.[0]
    : undefined;
  if (ft && ft !== orderReference) {
    orderReference = ft;
    if (await findOrderByReferenceCaseInsensitive(ft)) {
      res.status(409).json({
        success: false,
        code: 'REFERENCE_ALREADY_USED',
        error: 'This payment reference has already been used.',
        alreadyOwnedByCurrentBuyer: false,
        existingOrder: null,
      });
      return;
    }
  }

  // Money that moved before this link existed was paid for something else.
  if (paidBeforeLink(verifyResult.data, paymentLink.createdAt)) {
    res.status(409).json({
      success: false,
      code: 'PAYMENT_PREDATES_LINK',
      error: 'This payment was made before this payment link was created.',
    });
    return;
  }
  if (receiptDateReadings(verifyResult.data).length === 0) {
    logger.warn(`[PAY:CONFIRM] ${trimmedProvider} receipt has no readable date; age not checked`);
  }

  const { amount: verifiedAmount, account: verifiedAccount } = extractPaymentDetails(
    verifyResult.data,
    trimmedProvider,
  );

  if (verifiedAmount === null || isNaN(verifiedAmount)) {
    res.status(422).json({
      success: false,
      error: 'Could not extract transaction amount from verification result.',
    });
    return;
  }
  if (verifiedAmount < paymentLink.fixedAmount) {
    res.status(422).json({
      success: false,
      error: `Payment amount mismatch. Expected at least ${paymentLink.fixedAmount} ETB, got ${verifiedAmount} ETB.`,
    });
    return;
  }

  // The recipient check, fail-closed.
  //
  // This used to be `cbeAccountMatches(...)` or `accountMatches(...)`, both of
  // which return true for a null verified account. For Dashen that is not an
  // edge case: Dashen's API returns a receiver *name* and no account number at
  // all, so the branch was unconditionally true and every Dashen confirmation
  // credited an order for a payment into any account in the country.
  //
  // checkReceiptRecipient() is the same function the reference-verification path
  // uses. It cascades through the evidence a receipt can actually carry —
  // full account, masked account, receiver name — and refuses with
  // RECIPIENT_NOT_VERIFIABLE when the receipt names nobody, which is the correct
  // answer for a receipt that cannot be attributed.
  const recipientOutcome = checkReceiptRecipient({
    foundAccount: verifiedAccount,
    foundName: creditedPartyFromData(verifyResult.data, trimmedProvider).name,
    expectedAccount,
    expectedHolderName: payoutAccount.accountHolderName,
    useCbeAccountRule: trimmedProvider === 'cbe',
  });

  if (!recipientOutcome.ok) {
    const verifiedRecord = verifyResult.data as Record<string, unknown> | undefined;
    logger.warn('payment-link confirm recipient mismatch', {
      paymentLinkId: paymentLink.id,
      provider: trimmedProvider,
      reference: trimmedReference,
      reason: recipientOutcome.reason,
      matchedOn: recipientOutcome.matchedOn,
      verifiedAmount,
      expectedAmount: paymentLink.fixedAmount,
      verifiedAccount,
      expectedPayoutAccount: expectedAccount,
      expectedMaskedPayoutAccount:
        trimmedProvider === 'cbe' ? maskCbeAccount(expectedAccount) : null,
      verifiedReceiver:
        typeof verifiedRecord?.receiver === 'string' ? verifiedRecord.receiver : null,
      expectedAccountHolderName:
        typeof payoutAccount.accountHolderName === 'string' ? payoutAccount.accountHolderName : null,
    });

    res.status(422).json({
      success: false,
      error: recipientOutcome.error ?? 'The payment was not sent to the expected payout account.',
      reason: recipientOutcome.reason,
    });
    return;
  }

  // ── Payer binding ──────────────────────────────────────────────────────────
  //
  // Everything above proves a payment into this merchant's account for this
  // reference. Nothing proved that the caller is the person who made it. The
  // reference alone is the only thing standing between a buyer and anyone who
  // saw it — a screenshot, a shared thread, a Referer header, browser history —
  // and that caller could name any `buyerEmail`, which is where the delivery
  // link and success message are sent.
  //
  // The provider always knows who paid. So when the caller supplies a
  // `buyerPhone`, it must be the number the receipt says sent the money. This
  // is the field that makes the reference useless to a third party.
  //
  // cbebirr and dashen do not report a payer, so no comparison is possible there
  // and the check is skipped rather than faked — those two are covered by the
  // recipient check above. Logged when it happens so the gap is visible.
  const payerAccount = extractPayerAccount(verifyResult.data, trimmedProvider);
  if (payerAccount) {
    if (!normalizedBuyerPhone) {
      res.status(422).json({
        success: false,
        error: 'buyerPhone is required so we can confirm the payment was made by you. ' +
          'Enter the phone number that sent this payment.',
        reason: 'BUYER_PHONE_REQUIRED',
      });
      return;
    }
    if (!payerMatches(normalizedBuyerPhone, payerAccount)) {
      logger.warn('payment-link confirm payer mismatch', {
        paymentLinkId: paymentLink.id,
        provider: trimmedProvider,
        reference: trimmedReference,
      });
      res.status(422).json({
        success: false,
        error: 'The phone number you entered is not the number that made this payment.',
        reason: 'BUYER_PHONE_MISMATCH',
      });
      return;
    }
  } else {
    logger.info('payment-link confirm cannot bind the payer for this provider', {
      paymentLinkId: paymentLink.id,
      provider: trimmedProvider,
    });
  }

  // Claim the slot and create the order in ONE transaction.
  //
  // The capacity test lives inside the WHERE clause of a single conditional
  // UPDATE, so the database decides the winner — the loser gets count 0 and is
  // told it is sold out. That part was always right. What was wrong is that the
  // claim and the insert were separate statements with a compensating
  // decrement: a process kill or a dropped connection between them left
  // `soldCount` permanently inflated, and the compensation itself was only
  // logged on failure, so a product silently lost stock it still had. Wrapping
  // both in one transaction means the database rolls the claim back itself.
  //
  // Placed after verification succeeds, so a buyer who fails verification never
  // consumes a slot at all.
  const productId = paymentLink.productId;
  const maxBuyers = linkedProduct?.maxBuyers ?? null;
  const orderData = {
    paymentLinkId: paymentLink.id,
    productId: paymentLink.productId,
    workspaceId: paymentLink.workspaceId,
    buyerName: normalizedBuyerName,
    buyerPhone: normalizedBuyerPhone,
    buyerEmail: normalizedBuyerEmail,
    reference: orderReference,
    provider: trimmedProvider,
    amountPaid: verifiedAmount,
    payoutAccount: payoutAccount.account,
    status: 'PAID' as const,
  };

  let order: Awaited<ReturnType<typeof prisma.order.create>> | null;
  try {
    const capped = productId !== null && maxBuyers !== null;
    order = capped
      ? await prisma.$transaction(async (tx) => {
        const claim = await tx.product.updateMany({
          where: { id: productId!, soldCount: { lt: maxBuyers! } },
          data: { soldCount: { increment: 1 } },
        });
        if (claim.count === 0) return null;
        return tx.order.create({ data: orderData });
      })
      : await prisma.order.create({ data: orderData });
  } catch (orderError) {
    // Nothing to compensate: the transaction rolled the claim back.
    // Two confirms racing on one reference: the unique index picks the winner.
    if (orderError instanceof Prisma.PrismaClientKnownRequestError && orderError.code === 'P2002') {
      res.status(409).json({
        success: false,
        code: 'REFERENCE_ALREADY_USED',
        error: 'This payment reference has already been used.',
      });
      return;
    }
    throw orderError;
  }

  if (!order) {
    res.status(409).json({
      success: false,
      code: 'SOLD_OUT',
      error: 'Sold out. Another buyer completed this purchase a moment ago.',
    });
    return;
  }

  try {
    const linkUrl = `${APP_URL}/pl/${paymentLink.id}`;
    await emitWorkspaceEvent(paymentLink.workspaceId, 'payment_link.paid', {
      order: {
        id: order.id,
        reference: order.reference,
        provider: order.provider,
        amountPaid: order.amountPaid,
        payoutAccount: order.payoutAccount,
        buyerName: order.buyerName,
        buyerPhone: order.buyerPhone,
        buyerEmail: order.buyerEmail,
        createdAt: order.createdAt.toISOString(),
      },
      paymentLink: {
        id: paymentLink.id,
        name: paymentLink.name,
        mode: paymentLink.mode,
        fixedAmount: paymentLink.fixedAmount,
        url: linkUrl,
      },
      ...(linkedProduct && {
        product: {
          id: linkedProduct.id,
          name: linkedProduct.name,
          price: linkedProduct.price,
          url: linkUrl,
        },
      }),
    });

    if (productId && maxBuyers !== null) {
      // Read the claimed counter rather than recounting orders: the recount was
      // a second read of the same race, and could both miss a sold-out that had
      // just happened and fire the event while a slot was still free.
      const { soldCount } = await prisma.product.findUniqueOrThrow({
        where: { id: productId },
        select: { soldCount: true },
      });
      if (soldCount >= maxBuyers) {
        await emitWorkspaceEvent(paymentLink.workspaceId, 'product.sold_out', {
          product: {
            id: linkedProduct?.id,
            name: linkedProduct?.name,
            totalOrders: soldCount,
            maxBuyers,
            url: linkUrl,
          },
        });
      }
    }

    if (paymentLink.createdByKeyId) {
      const ip = getRequestIp(req);

      void prisma.usageLog.create({
        data: {
          apiKeyId: paymentLink.createdByKeyId,
          endpoint: '/payment-links/confirm',
          method: 'POST',
          statusCode: 200,
          responseTime: 0,
          ip,
        },
      }).catch((error) => logger.error('Failed to write UsageLog for payment link confirm:', error));
    }

    let buyerEmailDelivery: 'sent' | 'failed' = 'sent';
    try {
      await sendBuyerPurchaseEmail({
        to: normalizedBuyerEmail,
        buyerName: normalizedBuyerName,
        sellerName: paymentLink.product?.workspace?.name ?? null,
        productName: paymentLink.product?.name ?? null,
        paymentLinkName: paymentLink.name,
        reference: order.reference,
        provider: order.provider,
        amountPaid: order.amountPaid,
        successMessage: paymentLink.product?.successMessage ?? null,
        deliveryUrl: paymentLink.product?.deliveryUrl ?? null,
        redirectUrl: paymentLink.redirectUrl ?? null,
      });
    } catch (emailError) {
      buyerEmailDelivery = 'failed';
      logger.error('Failed to send buyer purchase email:', emailError);
    }

    res.status(201).json({
      success: true,
      orderId: order.id,
      order: toPublicOrderSummary(order, paymentLink),
      deliveryUrl: paymentLink.product?.deliveryUrl ?? null,
      successMessage: paymentLink.product?.successMessage ?? null,
      redirectUrl: paymentLink.redirectUrl ?? null,
      buyerEmail: normalizedBuyerEmail,
      buyerEmailDelivery,
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const duplicateOrder = await prisma.order.findFirst({
        where: {
          reference: normalizedReference,
        },
        select: {
          id: true,
          workspaceId: true,
          buyerName: true,
          buyerEmail: true,
buyerPhone: true,
          reference: true,
          provider: true,
          amountPaid: true,
          paymentLinkId: true,
          createdAt: true,
        },
      });

      // Same link, not merely same workspace — see the earlier duplicate check.
      const belongsToCurrentBuyer =
        duplicateOrder?.workspaceId === paymentLink.workspaceId &&
        duplicateOrder.paymentLinkId === paymentLink.id &&
        typeof duplicateOrder.buyerEmail === 'string' &&
        duplicateOrder.buyerEmail.trim().toLowerCase() === normalizedBuyerEmail;

      res.status(409).json({
        success: false,
        code: 'REFERENCE_ALREADY_USED',
        error: 'This payment reference has already been used.',
        alreadyOwnedByCurrentBuyer: belongsToCurrentBuyer,
        existingOrder:
          belongsToCurrentBuyer && duplicateOrder
            ? toPublicOrderSummary(duplicateOrder, paymentLink)
            : null,
      });
      return;
    }

    logger.error('Failed to record order for payment link:', error);
    res.status(500).json({ success: false, error: 'Failed to record order.' });
  }
});

export const handlers = { patch: patchHandler, delete: deleteHandler };

export default router;
