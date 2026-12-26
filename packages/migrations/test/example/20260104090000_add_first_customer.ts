import { Q } from "@jakub.knejzlik/ts-query";
import { migration } from "../../src/index.js";

export default migration("20260104090000_add_first_customer", [
  Q.insert("customers").values([{ id: 1, email: "first@example.com" }]),
  // SQL that ts-query cannot describe is a plain string.
  "UPDATE customers SET email = LOWER(email)",
]);
