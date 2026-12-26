import { Q, T } from "../../../src/index";
import { migration } from "../migrate";

export default migration("20260101090000_create_customers", [
  Q.createTable("customers")
    .column("id", T.int32(), { primaryKey: true })
    .column("email", T.string({ length: 191 }), { nullable: false }),
]);
