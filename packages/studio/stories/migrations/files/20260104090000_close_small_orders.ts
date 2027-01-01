import { migration } from "@jakub.knejzlik/ts-query-migrations";
import { Cond, Q } from "@jakub.knejzlik/ts-query";

export default migration("20260104090000_close_small_orders", [
  Q.update("orders")
    .set({ status: "closed" })
    .where(Cond.lessThan("quantity", 2)),
]);
