// The order of this list does not matter, migrations run in the order of their keys.
import createCustomers from "./20260101090000_create_customers.js";
import createOrders from "./20260102090000_create_orders.js";
import indexOrdersByCustomer from "./20260103090000_index_orders_by_customer.js";
import addFirstCustomer from "./20260104090000_add_first_customer.js";

export const migrations = [createCustomers, createOrders, indexOrdersByCustomer, addFirstCustomer];
