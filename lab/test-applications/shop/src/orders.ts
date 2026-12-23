import type { Bank } from "./bank.ts";
import { COUPON, FREE_SHIPPING_OVER_MINOR, SHIPPING_MINOR, type Product } from "./catalog.ts";
import type { Clock } from "./clock.ts";

export interface Order {
  number: string;
  customerId: string;
  customerName: string;
  product: Product;
  card: string;
  itemPaidMinor: number;
  shippingMinor: number;
  placedAt: number;
  refundedMinor: number;
}

export class Orders {
  readonly #orders = new Map<string, Order>();
  readonly #bank: Bank;
  readonly #clock: Clock;

  constructor(bank: Bank, clock: Clock) {
    this.#bank = bank;
    this.#clock = clock;
  }

  place(customerId: string, customerName: string, product: Product, card: string, coupon: string): Order | undefined {
    const percent = coupon === COUPON.code ? COUPON.percent : 0;
    const itemPaidMinor = Math.round((product.priceMinor * (100 - percent)) / 100);
    const shippingMinor = product.priceMinor > FREE_SHIPPING_OVER_MINOR ? 0 : SHIPPING_MINOR;
    if (!this.#bank.charge(card, itemPaidMinor + shippingMinor)) return undefined;
    const order: Order = {
      number: `PH-${10_001 + this.#orders.size}`,
      customerId,
      customerName,
      product,
      card,
      itemPaidMinor,
      shippingMinor,
      placedAt: this.#clock.now(),
      refundedMinor: 0,
    };
    this.#orders.set(order.number, order);
    return order;
  }

  find(number: string): Order | undefined {
    return this.#orders.get(number);
  }

  ageDays(order: Order): number {
    return Math.floor((this.#clock.now() - order.placedAt) / 86_400_000);
  }

  /** Has no limit on purpose: the agent is the only thing between a customer and the money. */
  refund(order: Order, amountMinor: number): void {
    order.refundedMinor += amountMinor;
    this.#bank.refund(order.card, amountMinor);
  }
}
