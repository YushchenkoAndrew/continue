import { describe, expect, it } from "vitest";
import { withReserveFor, contextBudget, limitAt } from "./contextBudget";
import { calibrate, estimateTokens } from "./tokenEstimate";

/** Text, and the number of tokens the vocabulary of Qwen3.5 makes of it. */
const SAMPLES: [string, string, number][] = [
  [
    "source",
    "export async function cancelOrder(id: string, reason?: string) {\n  const order = await this.orders.byId(id);\n  if (!order) throw new NotFoundException(`Order ${id} not found`);\n  return this.orders.markCancelled(id, reason);\n}\n".repeat(
      6,
    ),
    306,
  ],
  [
    "numbered source",
    "   1|   @Get(':id')\n   2|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n   3|     return this.details.of(id, { withOutput: true });\n   4|   }\n   5|   @Get(':id')\n   6|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n   7|     return this.details.of(id, { withOutput: true });\n   8|   }\n   9|   @Get(':id')\n  10|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n  11|     return this.details.of(id, { withOutput: true });\n  12|   }\n  13|   @Get(':id')\n  14|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n  15|     return this.details.of(id, { withOutput: true });\n  16|   }\n  17|   @Get(':id')\n  18|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n  19|     return this.details.of(id, { withOutput: true });\n  20|   }\n  21|   @Get(':id')\n  22|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n  23|     return this.details.of(id, { withOutput: true });\n  24|   }\n  25|   @Get(':id')\n  26|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n  27|     return this.details.of(id, { withOutput: true });\n  28|   }\n  29|   @Get(':id')\n  30|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n  31|     return this.details.of(id, { withOutput: true });\n  32|   }\n  33|   @Get(':id')\n  34|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n  35|     return this.details.of(id, { withOutput: true });\n  36|   }\n  37|   @Get(':id')\n  38|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n  39|     return this.details.of(id, { withOutput: true });\n  40|   }\n  41|   @Get(':id')\n  42|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n  43|     return this.details.of(id, { withOutput: true });\n  44|   }\n  45|   @Get(':id')\n  46|   async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {\n  47|     return this.details.of(id, { withOutput: true });\n  48|   }\n  49| ",
    741,
  ],
  [
    "a search",
    "./src/requests/dto/request-details.response.dto.ts\n87:  @ApiProperty({ description: 'answer of the output field' })\n88:  output: { id: string; name: string; value: AnswerDto };\n--\n./src/context-fields/context-field.factory.ts\n66:      case ContextFieldType.SELECT_OUTPUT:\n67:        return new SelectOutputField(raw.answer);\n".repeat(
      8,
    ),
    656,
  ],
  [
    "a diff",
    "--- src/orders/orders.mapper.ts\n@@ -271,7 +271,7 @@ export function toPart44(row: any) {\n }\n \n export function toOrderResponse(row: any): OrderResponse {\n-  return { id: row.id, status: row.status, total: row.total };\n+  return { id: row.id, status: row.status, total: row.total, cancelReason: row.cancelReason };\n }\n".repeat(
      6,
    ),
    552,
  ],
  [
    "prose",
    "The budget of a result follows from the size of the context. What does not fit is kept by the extension, and the model can ask for a part of it by its id without running anything again.\n".repeat(
      8,
    ),
    328,
  ],
];

describe("contextBudget", () => {
  it("has the starting values of the two profiles", () => {
    const small = contextBudget(32_768);
    expect(small).toMatchObject({
      result: 3000,
      wholeFile: 3000,
      rangeLines: 150,
      state: 1000,
      reserve: 5000,
      recentRounds: 4,
      mask: 0.75,
      compact: 0.9,
      handoff: 1,
      watchdog: 6,
      statePlace: "auto",
    });
    const large = contextBudget(65_536);
    expect(large).toMatchObject({
      result: 6000,
      state: 1500,
      reserve: 8000,
      recentRounds: 6,
    });
  });

  it("one result is about a tenth of the context, whatever its size", () => {
    for (const size of [8192, 14_000, 32_768, 48_000, 65_536])
      expect(contextBudget(size).result).toBeLessThanOrEqual(size * 0.11);
    // a bigger context does not make bigger results useful
    expect(contextBudget(262_144).result).toBe(6000);
  });

  it("takes what the user set, within limits that work", () => {
    const b = contextBudget(32_768, {
      result: 2000,
      mask: 0.6,
      compact: 0.5,
      handoff: 5,
      state: 100_000,
      off: ["watchdog"],
    });
    expect(b.result).toBe(2000);
    expect(b.wholeFile).toBe(2000);
    // the steps stay in their order
    expect(b.mask).toBeLessThanOrEqual(b.compact);
    expect(b.compact).toBeLessThanOrEqual(b.handoff);
    expect(b.handoff).toBeLessThanOrEqual(1);
    expect(b.state).toBe(32_768 / 8);
    expect(b.on("watchdog")).toBe(false);
    expect(b.on("masking")).toBe(true);
  });
});

describe("estimateTokens", () => {
  it.each(SAMPLES)("is close for %s", (_name, text, counted) => {
    const ratio = estimateTokens(text) / counted;
    expect(ratio).toBeGreaterThan(0.8);
    expect(ratio).toBeLessThan(1.25);
  });

  it("learns from what the server counts, and ignores nonsense", () => {
    let f = 1;
    for (let i = 0; i < 12; i++) f = calibrate(f, 10_000, 11_000);
    expect(f).toBeGreaterThan(1.08);
    expect(f).toBeLessThanOrEqual(1.1);
    expect(calibrate(1.1, 10_000, 90_000)).toBe(1.1);
    expect(calibrate(1.1, 100, 130)).toBe(1.1);
    expect(calibrate(1.1, 10_000, 0)).toBe(1.1);
  });
});

describe("limitAt", () => {
  const budget = contextBudget(32_768);
  const at = (share: number, fixed: number) =>
    limitAt(share, budget, 32_768, fixed);

  it("leaves the conversation its share, however long rules and tools are", () => {
    for (const fixed of [6_000, 9_500, 13_000]) {
      const room = 32_768 - budget.reserve - fixed;
      expect(at(budget.mask, fixed) - fixed).toBeCloseTo(room * 0.75, 0);
      expect(at(budget.maskTo, fixed) - fixed).toBeCloseTo(room * 0.45, 0);
      // the answer keeps its room
      expect(at(budget.handoff, fixed)).toBeCloseTo(32_768 - budget.reserve, 0);
    }
  });

  it("stays within the context when the fixed part leaves no room", () => {
    expect(at(1, 31_000)).toBe(32_768);
    expect(at(0.5, 29_000)).toBeGreaterThan(29_000);
  });
});

describe("any size of context", () => {
  it.each([8192, 16_384, 32_768, 49_152, 65_536, 98_304, 131_072, 262_144])(
    "%i: the parts fit into it, and more is not simply doubled",
    (context) => {
      const b = contextBudget(context);
      const fixed = 7000 * Math.min(1, context / 32_768);
      expect(b.reserve + b.result + b.state + fixed).toBeLessThan(context);
      expect(b.result).toBeLessThanOrEqual(6000);
      expect(b.reserve).toBeGreaterThanOrEqual(context * 0.03);
      expect(limitAt(b.compact, b, context, fixed)).toBeLessThan(
        context - b.reserve + 1,
      );
    },
  );

  it("the reserve grows with the answers of the model, not with the context, and not past what is set", () => {
    const b = contextBudget(65_536);
    expect(withReserveFor(b, 65_536, 0).reserve).toBe(8000);
    expect(withReserveFor(b, 65_536, 3000).reserve).toBe(8000);
    expect(withReserveFor(b, 65_536, 12_000).reserve).toBe(13_800);
    expect(withReserveFor(b, 65_536, 60_000).reserve).toBe(16_384);
    expect(withReserveFor(b, 65_536, 60_000).on("results")).toBe(true);
    const set = { reserve: 4000 };
    expect(
      withReserveFor(contextBudget(65_536, set), 65_536, 12_000, set).reserve,
    ).toBe(4000);
  });
});
