// One bank payment must produce at most one order, however its reference is
// written, and the app's recent-order lookup must be answerable without an
// order id it has no way of knowing.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { AddressInfo } from 'node:net';
import { Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';

const telebirr = require('../services/verifyTelebirr');
const cbe = require('../services/verifyCBE');
const receipt = { amount: 500, settledAmount: 500, receiverAccount: '1000123456789', creditedPartyAccountNo: '1000123456789', receiver: 'Shop', creditedPartyName: 'Shop' };
telebirr.verifyTelebirr = async () => receipt;
cbe.verifyCBE = async () => ({ ...receipt, success: true, reference: 'FT25000ABCDE' });
const recipient = require('../utils/recipientCheck');
recipient.checkReceiptRecipient = () => ({ ok: true });
const email = require('../utils/purchaseEmail');
email.sendBuyerPurchaseEmail = async () => {};
const events = require('../utils/workspaceEvents');
events.emitWorkspaceEvent = async () => {};
const router = require('../routes/paymentLinks').default;

const orders: any[] = [];
const link = {
  id: 'link-1', status: 'ACTIVE', expiresAt: null, fixedAmount: 500, productId: null, product: null,
  workspaceId: 'ws', createdByKeyId: null, name: 'L', redirectUrl: null, mode: 'CUSTOM',
  acceptedProviders: ['telebirr', 'cbe'],
  payoutAccounts: [{ id: 'pa', account: '1000123456789', accountHolderName: 'Shop', providersAllowed: ['telebirr', 'cbe'] }],
};
const p = prisma as any;
// Background bookkeeping must never reach for a real database.
for (const name of Object.values(Prisma.ModelName)) {
  const model = p[name.charAt(0).toLowerCase() + name.slice(1)];
  for (const method of ['findUnique', 'findFirst', 'create', 'upsert', 'update']) model[method] = async () => null;
  for (const method of ['findMany']) model[method] = async () => [];
  for (const method of ['count']) model[method] = async () => 0;
  for (const method of ['updateMany', 'createMany', 'deleteMany']) model[method] = async () => ({ count: 0 });
  for (const method of ['delete', 'aggregate']) model[method] = async () => null;
  model.groupBy = async () => [];
}
p.$executeRaw = p.$executeRawUnsafe = async () => 0;
p.$queryRawUnsafe = async () => [];
p.$transaction = async (work: any) => (typeof work === 'function' ? work(p) : Promise.all(work));
p.paymentLink.findUnique = async () => link;
p.paymentLink.findFirst = async () => link;
p.$queryRaw = async (_s: TemplateStringsArray, reference: string) => orders.filter((o) => o.reference === reference);
p.order.findUnique = async (a: any) => orders.find((o) => o.id === a.where.id) ?? null;
p.order.findFirst = async (a: any) =>
  orders.filter((o) => (!a.where.id || o.id === a.where.id) && (!a.where.paymentLinkId || o.paymentLinkId === a.where.paymentLinkId)).at(-1) ?? null;
p.order.create = async (a: any) => {
  const order = { id: `o${orders.length + 1}`, createdAt: new Date(), ...a.data };
  orders.push(order);
  return order;
};

async function serve() {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { req.apiKeyData = { id: 'k', workspaceId: 'ws' }; next(); });
  app.use('/payment-links', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/payment-links/link-1` };
}
const confirm = async (base: string, provider: string, reference: string, suffix?: string) =>
  (await fetch(`${base}/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, reference, suffix, buyerName: 'B', buyerEmail: 'b@example.com', buyerPhone: '0911000000' }),
  })).status;

test('rewriting a reference does not buy a second order', async (t) => {
  orders.length = 0;
  const { server, base } = await serve();
  t.after(() => server.close());

  assert.equal(await confirm(base, 'telebirr', 'ABC1234567'), 201);
  for (const variant of ['abc1234567', 'ABC1234567\u200B', ' ABC1234567\n', 'ABC1234567?x=1', 'ABC1234567#a', 'ABC1234567/']) {
    assert.notEqual(await confirm(base, 'telebirr', variant), 201, JSON.stringify(variant));
  }
  assert.equal(await confirm(base, 'cbe', 'FT25000ABCDE', '12345678'), 201);
  for (const variant of ['FT25000ABCDE12345678', 'https://apps.cbe.com.et:100/?id=FT25000ABCDE12345678', 'FT25000ABCDE\u200B']) {
    assert.notEqual(await confirm(base, 'cbe', variant), 201, JSON.stringify(variant));
  }
  assert.equal(await confirm(base, 'cbe', 'AbCdEfGh12345678token'), 409, 'receipt token for the same transaction');
  assert.equal(orders.length, 2);
});

test('recent-order answers for a link without an order id', async (t) => {
  orders.length = 0;
  const { server, base } = await serve();
  t.after(() => server.close());
  await confirm(base, 'telebirr', 'ZZZ1234567');
  const res = await fetch(`${base}/recent-order`);
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as any).recentOrder.amountPaid, 500);
});

test('an old payment cannot be spent on a new link', async (t) => {
  orders.length = 0;
  const { server, base } = await serve();
  t.after(() => server.close());
  const day = (offsetDays: number) => {
    const d = new Date(Date.now() + offsetDays * 86_400_000);
    return `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()} 12:00:00`;
  };
  (link as any).createdAt = new Date();
  telebirr.verifyTelebirr = async () => ({ ...receipt, paymentDate: day(-40) });
  assert.equal(await confirm(base, 'telebirr', 'OLD1234567'), 409);
  telebirr.verifyTelebirr = async () => ({ ...receipt, paymentDate: day(0) });
  assert.equal(await confirm(base, 'telebirr', 'NEW1234567'), 201);
  telebirr.verifyTelebirr = async () => receipt;
  assert.equal(await confirm(base, 'telebirr', 'NODATE4567'), 201, 'unreadable date never blocks');
});
