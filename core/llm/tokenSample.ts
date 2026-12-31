/**
 * What is counted once by the tokenizer of a server, to correct the estimate for its model before the
 * first answer: source, prose and data in about the shares they have in a project, written for this.
 */
export const SAMPLE = `/** Loads the orders of a customer, newest first, and leaves out what was cancelled. */
import { Injectable, NotFoundException } from "@nestjs/common";
import type { OrderRepository } from "../repositories/order.repository";
import { OrderDetailsResponse } from "./dto/order-details.response";

export interface OrderFilter {
  customerId: string;
  /** Without a status every order counts. */
  status?: "open" | "paid" | "cancelled";
  limit: number;
}

@Injectable()
export class OrdersService {
  constructor(
    private readonly orders: OrderRepository,
    private readonly logger: Logger,
  ) {}

  async getOrderDetails(id: string): Promise<OrderDetailsResponse> {
    const order = await this.orders.findOne({ where: { id }, relations: ["items", "customer"] });
    if (!order) throw new NotFoundException(\`Order \${id} was not found\`);
    const total = order.items.reduce((sum, item) => sum + item.price * item.quantity, 0);
    this.logger.debug("Order loaded", { id, total });
    return OrderDetailsResponse.from(order, { total });
  }

  async findPage(filter: OrderFilter): Promise<Order[]> {
    const { customerId, status, limit } = filter;
    // the index covers both columns, so this stays fast for large customers
    return this.orders.find({
      where: { customerId, ...(status && { status }) },
      order: { createdAt: "DESC" },
      take: Math.min(limit, 100),
    });
  }
}

def read_settings(path, defaults=None):
    """Return the settings of a file as a dict. Missing files are not an error."""
    values = dict(defaults or {})
    try:
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                name, _, value = line.partition("=")
                if name.strip() and not name.startswith("#"):
                    values[name.strip()] = value.strip()
    except FileNotFoundError:
        logger.warning("no settings at %s", path)
    return values

{
  "name": "orders-api",
  "version": "1.4.2",
  "scripts": { "build": "nest build", "test": "jest", "test:e2e": "jest --config ./test/jest-e2e.json" },
  "dependencies": { "@nestjs/common": "^10.3.0", "typeorm": "^0.3.20" }
}

## Running the tests

Start the database first, then run \`npm run test:e2e\`. A test that needs its own data creates it with the factories in \`test/factories\`; do not depend on rows that another test has written. If something fails in \`beforeAll\`, look at the connection settings before you look at the test itself.

  it("returns the total of an order", async () => {
    const order = await createOrder({ items: [{ price: 12.5, quantity: 2 }] });
    const response = await request(app.getHttpServer()).get(\`/v1/orders/\${order.id}\`).expect(200);
    expect(response.body).toMatchObject({ id: order.id, total: 25 });
  });
`;
