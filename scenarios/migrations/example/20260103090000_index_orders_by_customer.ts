import { Q } from "../../../src/index";
import { migration } from "../migrate";

export default migration("20260103090000_index_orders_by_customer", [
  Q.createIndex("orders_customer").on("orders").column("customer_id"),
]);
