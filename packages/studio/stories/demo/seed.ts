import type { Database } from "@sqlite.org/sqlite-wasm";

/** Tables of a small made-up shop. */
const SCHEMA = `
CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  city TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at DATETIME NOT NULL
);
CREATE TABLE products (
  id INTEGER PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  price DECIMAL(10,2) NOT NULL,
  in_stock INTEGER NOT NULL
);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers (id),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'paid', 'shipped', 'delivered', 'cancelled')),
  total DECIMAL(10,2) NOT NULL,
  is_paid BOOLEAN NOT NULL,
  carrier TEXT CHECK (carrier IN ('post', 'courier', 'pickup')),
  note TEXT,
  created_at DATETIME NOT NULL,
  metadata JSON
);
CREATE TABLE order_items (
  order_id INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products (id),
  quantity INTEGER NOT NULL,
  unit_price DECIMAL(10,2) NOT NULL,
  PRIMARY KEY (order_id, product_id)
);
CREATE TABLE audit_log (
  at DATETIME NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  payload JSON
);
CREATE TABLE returns (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders (id),
  reason TEXT NOT NULL
);
CREATE INDEX orders_customer_id_idx ON orders (customer_id);
CREATE INDEX orders_created_at_idx ON orders (created_at DESC, id);
CREATE INDEX orders_unpaid_idx ON orders (customer_id) WHERE is_paid = 0;
`;

const NAMES = ["Jana Malá", "Petr Novotný", "Lucie Horáková", "Tomáš Veselý", "Karolína Černá", "Martin Říha", "Eva Pokorná", "Café Morava", "Hotel Jizera"];
const CITIES = ["Praha", "Brno", "Ostrava", "Plzeň", "Olomouc", "Liberec"];
const PRODUCTS = [
  ["Desk lamp", "Lighting"],
  ["Oak chair", "Furniture"],
  ["Wool rug", "Textiles"],
  ["Glass vase", "Decor"],
  ["Shelf bracket", "Hardware"],
  ["Linen curtain", "Textiles"],
] as const;
const STATUSES = ["new", "paid", "shipped", "delivered", "cancelled"];
const NOTES = ["Leave at the front desk", "Call before delivery", "Gift wrap, no invoice in the box"];

/** Repeatable random numbers, so the demo looks the same on every load. */
function random(seed: number) {
  let state = seed;
  return (max: number) => {
    state = (state * 48271) % 2147483647;
    return state % max;
  };
}

const START = Date.UTC(2026, 11, 20, 18);
const time = (minutesAgo: number) =>
  new Date(START - minutesAgo * 60_000)
    .toISOString()
    .slice(0, 16)
    .replace("T", " ");

type Value = string | number | null;

function insert(db: Database, table: string, rows: Value[][]) {
  const marks = rows[0]!.map(() => "?").join(", ");
  const statement = db.prepare(`INSERT INTO ${table} VALUES (${marks})`);
  try {
    for (const row of rows) statement.bind(row).stepReset();
  } finally {
    statement.finalize();
  }
}

const times = <T>(count: number, make: (index: number) => T) =>
  Array.from({ length: count }, (_, index) => make(index));

export function seed(db: Database) {
  const pick = random(2026);
  const from = <T>(list: readonly T[]) => list[pick(list.length)]!;

  const products = times(48, (i) => {
    const [name, category] = PRODUCTS[i % PRODUCTS.length]!;
    return [
      i + 1,
      `SKU-${4000 + i * 3}`,
      `${name} ${["S", "M", "L"][pick(3)]}`,
      category,
      90 + pick(4000) + pick(4) * 0.25,
      pick(60),
    ];
  });

  db.transaction(() => {
    db.exec(SCHEMA);
    insert(
      db,
      "customers",
      times(96, (i) => [
        i + 1,
        from(NAMES),
        `customer${i + 1}@shop.test`,
        pick(3) ? `+420 555 ${100 + pick(900)} ${100 + pick(900)}` : null,
        from(CITIES),
        pick(5) ? 1 : 0,
        time(200_000 + i * 1900 + pick(900)),
      ])
    );
    insert(db, "products", products);
    insert(
      db,
      "orders",
      times(1240, (i) => [
        i + 1,
        1 + pick(96),
        from(STATUSES),
        120 + pick(24_000) + pick(4) * 0.25,
        pick(4) ? 1 : 0,
        [null, "post", "courier", "pickup", "post"][i % 5]!,
        pick(3) ? null : from(NOTES),
        time((1240 - i) * 95 + pick(60)),
        pick(4)
          ? JSON.stringify({
              source: from(["web", "app", "b2b"]),
              coupon: pick(3) ? null : "WINTER10",
            })
          : null,
      ])
    );
    insert(
      db,
      "order_items",
      times(1240, (i) =>
        times(1 + (i % 3), (line) => {
          const product = products[(i * 7 + line * 5) % products.length]!;
          return [i + 1, product[0]!, 1 + pick(6), product[4]!];
        })
      ).flat()
    );
    insert(
      db,
      "audit_log",
      times(180, (i) => [
        time(i * 47 + pick(40)),
        from(["jana@shop.test", "petr@shop.test", "import-job"]),
        from(["insert", "update", "delete"]),
        from(["orders", "customers", "products"]),
        pick(3) ? JSON.stringify({ id: 1 + pick(1240) }) : null,
      ])
    );
  });
}
