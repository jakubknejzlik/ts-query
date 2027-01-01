import { migration } from "@jakub.knejzlik/ts-query-migrations";
import { Q, T } from "@jakub.knejzlik/ts-query";

export default migration("20260102090000_create_orders", [
  Q.createTable("orders")
    .column("id", T.int32(), { primaryKey: true })
    .column("customer_id", T.int32(), { nullable: false })
    .column("quantity", T.int32(), { nullable: false }),
  Q.insert("orders").values([
    { id: 1, customer_id: 1, quantity: 2 },
    { id: 2, customer_id: 2, quantity: 1 },
    { id: 3, customer_id: 1, quantity: 5 },
  ]),
]);
