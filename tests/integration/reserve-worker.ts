import { createStores } from '../../lib/server-ledger.ts';

// One "instance": a separate process with its own connection pool. Fires all
// its reservations at once when told to, then reports how each ended.
const [name, count] = [process.argv[2], Number(process.argv[3])];
const { ledger } = createStores(process.env);
await ledger.totalCents('owner-1', 'default-budget');
process.once('message', async () => {
  const results = await Promise.all(Array.from({ length: count }, (_, i) => ledger.reserve({
    ownerId: 'owner-1', scope: 'default-budget', capCents: 1000, amountCents: 30, idempotencyKey: `${name}-${i}`,
  })));
  process.send!(results.map(r => r.reasonCode ?? r.status), () => process.exit(0));
});
process.send!('ready');
