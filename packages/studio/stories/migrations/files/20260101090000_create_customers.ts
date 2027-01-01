import { migration } from "@jakub.knejzlik/ts-query-migrations";
import { Q, T } from "@jakub.knejzlik/ts-query";

export default migration("20260101090000_create_customers", [
  Q.createTable("customers")
    .column("id", T.int32(), { primaryKey: true })
    .column("email", T.string(), { nullable: false }),
  Q.insert("customers").values([
    { id: 1, email: "Ann@example.com" },
    { id: 2, email: "bob@example.com" },
  ]),
]);
