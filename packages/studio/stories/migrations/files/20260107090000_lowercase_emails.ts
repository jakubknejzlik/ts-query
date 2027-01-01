import { migration } from "@jakub.knejzlik/ts-query-migrations";

export default migration("20260107090000_lowercase_emails", [
  // Raw SQL: schema.json lists it under "notApplied".
  "UPDATE customers SET email = LOWER(email)",
]);
