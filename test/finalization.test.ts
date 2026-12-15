import { expect, it } from "vitest";
import { FinalizationQueues } from "../src/finalization.js";

it("gives turns in reservation order and frees the queue", async () => {
  const queues = new FinalizationQueues();
  const order: string[] = [];
  const first = queues.reserve("req_1");
  const second = queues.reserve("req_1");
  const other = queues.reserve("req_2");
  const runSecond = second.then((release) => { order.push("second"); release(); });
  (await other)();
  order.push("other");
  const releaseFirst = await first;
  order.push("first");
  releaseFirst();
  await runSecond;
  expect(order).toEqual(["other", "first", "second"]);
  const again = await queues.reserve("req_1");
  again();
});
