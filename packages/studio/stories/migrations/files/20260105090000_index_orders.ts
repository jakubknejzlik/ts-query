import { migration } from "@jakub.knejzlik/ts-query-migrations";
import { Q } from "@jakub.knejzlik/ts-query";

export default migration("20260105090000_index_orders", [
  Q.createIndex("orders_customer").on("orders").column("customer_id"),
]);
