import { ConcurrentTransitionError, OrderNotFoundError, OrdersService } from './orders.service';
import { InvalidTransitionError } from './order-state-machine';

function fakeDb(order: { id: string; status: string; source: string } | null, updateCount = 1) {
  const events: any[] = [];
  const tx: any = {
    order: {
      findUnique: jest.fn(async () => order),
      updateMany: jest.fn(async () => ({ count: updateCount })),
    },
    orderEvent: { create: jest.fn(async ({ data }: any) => events.push(data)) },
  };
  const prisma: any = { $transaction: (fn: any) => fn(tx) };
  return { tx, events, service: new OrdersService(prisma) };
}

describe('OrdersService.transition', () => {
  it('applies a valid transition and records an event', async () => {
    const { service, events, tx } = fakeDb({ id: 'o1', status: 'PAID', source: 'PAID' });
    const res = await service.transition('o1', 'GENERATING', { actorType: 'job', reason: 'start' });
    expect(res.status).toBe('GENERATING');
    expect(tx.order.updateMany).toHaveBeenCalledWith({ where: { id: 'o1', status: 'PAID' }, data: { status: 'GENERATING' } });
    expect(events).toEqual([{ orderId: 'o1', from: 'PAID', to: 'GENERATING', reason: 'start', actorType: 'job', actorId: null }]);
  });

  it('rejects forbidden transitions without writing anything', async () => {
    const { service, tx, events } = fakeDb({ id: 'o1', status: 'DRAFT', source: 'PAID' });
    await expect(service.transition('o1', 'READY')).rejects.toBeInstanceOf(InvalidTransitionError);
    expect(tx.order.updateMany).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it('fails loudly on concurrent modification (compare-and-set lost)', async () => {
    const { service, events } = fakeDb({ id: 'o1', status: 'PAID', source: 'PAID' }, 0);
    await expect(service.transition('o1', 'GENERATING')).rejects.toBeInstanceOf(ConcurrentTransitionError);
    expect(events).toHaveLength(0);
  });

  it('throws when the order does not exist', async () => {
    const { service } = fakeDb(null);
    await expect(service.transition('nope', 'CANCELLED')).rejects.toBeInstanceOf(OrderNotFoundError);
  });

  it('uses the order source: comped orders cannot enter AWAITING_PAYMENT', async () => {
    const { service } = fakeDb({ id: 'o1', status: 'SCRIPT_REVIEW', source: 'ADMIN_COMP' });
    await expect(service.transition('o1', 'AWAITING_PAYMENT')).rejects.toBeInstanceOf(InvalidTransitionError);
  });
});
