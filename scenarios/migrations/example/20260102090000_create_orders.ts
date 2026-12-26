import { Q, T } from "../../../src/index";
import { migration } from "../migrate";

export default migration("20260102090000_create_orders", [
  Q.createTable("orders")
    .column("id", T.int32(), { primaryKey: true })
    .column("customer_id", T.int32(), { nullable: false }),
]);
