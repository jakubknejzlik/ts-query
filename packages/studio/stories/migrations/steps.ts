import type { Migration } from "@jakub.knejzlik/ts-query-migrations";
import createCustomers from "./files/20260101090000_create_customers.js";
import createCustomersSource from "./files/20260101090000_create_customers.ts?raw";
import createOrders from "./files/20260102090000_create_orders.js";
import createOrdersSource from "./files/20260102090000_create_orders.ts?raw";
import addOrderStatus from "./files/20260103090000_add_order_status.js";
import addOrderStatusSource from "./files/20260103090000_add_order_status.ts?raw";
import closeSmallOrders from "./files/20260104090000_close_small_orders.js";
import closeSmallOrdersSource from "./files/20260104090000_close_small_orders.ts?raw";
import indexOrders from "./files/20260105090000_index_orders.js";
import indexOrdersSource from "./files/20260105090000_index_orders.ts?raw";
import optionalEmail from "./files/20260106090000_optional_email.js";
import optionalEmailSource from "./files/20260106090000_optional_email.ts?raw";
import lowercaseEmails from "./files/20260107090000_lowercase_emails.js";
import lowercaseEmailsSource from "./files/20260107090000_lowercase_emails.ts?raw";

export interface Step {
  migration: Migration;
  /** The file of the migration, so that the page shows exactly what runs. */
  source: string;
  title: string;
  note: string;
}

export const steps: Step[] = [
  {
    migration: createCustomers,
    source: createCustomersSource,
    title: "Create customers",
    note: "A table and its first rows.",
  },
  {
    migration: createOrders,
    source: createOrdersSource,
    title: "Create orders",
    note: "A second table.",
  },
  {
    migration: addOrderStatus,
    source: addOrderStatusSource,
    title: "Add the order status",
    note: "Existing rows get the default.",
  },
  {
    migration: closeSmallOrders,
    source: closeSmallOrdersSource,
    title: "Close small orders",
    note: "Changes only data, so schema.json stays the same. Needs the status.",
  },
  {
    migration: indexOrders,
    source: indexOrdersSource,
    title: "Index orders by customer",
    note: "See it under Structure of the table orders.",
  },
  {
    migration: optionalEmail,
    source: optionalEmailSource,
    title: "Make the email optional",
    note: "SQLite cannot change a column, so the package rebuilds the table.",
  },
  {
    migration: lowercaseEmails,
    source: lowercaseEmailsSource,
    title: "Lowercase emails",
    note: "Raw SQL, which schema.json can only list.",
  },
];
