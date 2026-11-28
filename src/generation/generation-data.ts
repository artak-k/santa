import type { OrderSource, OrderStatus } from '../orders/order-status';

export interface GenerationData {
  orderId: string;
  userTgId: string;
  status: OrderStatus;
  source: OrderSource;
  creditGrantId: string | null;
  script: string | null;
  childName: string | null;
  pronunciation: string | null;
  templateId: string | null;
}

export const GENERATION_READ_REPO = Symbol('GENERATION_READ_REPO');
export interface GenerationReadRepo {
  load(orderId: string): Promise<GenerationData | null>;
}
