import { migration } from "@jakub.knejzlik/ts-query-migrations";
import { Q, T } from "@jakub.knejzlik/ts-query";

export default migration("20260106090000_optional_email", [
  Q.alterTable("customers").alterColumn("email", T.string(), {
    nullable: true,
  }),
  Q.insert("customers").values([{ id: 3, email: null }]),
]);
