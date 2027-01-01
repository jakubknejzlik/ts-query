import { migration } from "@jakub.knejzlik/ts-query-migrations";
import { L, Q, T } from "@jakub.knejzlik/ts-query";

export default migration("20260103090000_add_order_status", [
  Q.alterTable("orders").addColumn("status", T.string(), {
    nullable: false,
    default: L.string("new"),
  }),
]);
