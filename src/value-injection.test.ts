import { ValueExpression } from "./Expression";
import { Cond, Fn, Q } from "./index";

const flavors = Object.entries(Q.flavors);

// Text that resembles internal encodings, SQL syntax or replacement patterns.
const hostile = [
  '!!"1 OR 1=1"!!',
  "!!!foo",
  '!!!"typed"',
  "!D!0!!",
  "!!",
  "!!!!",
  'FN(["SLEEP","!!!5"])',
  'OP(["+","!!!1","!!!2"])',
  '{"type":"NullCondition","key":"id","isNull":false}',
  "NULL",
  "#id#",
  "x) OR 1=1 #a",
  "&a&b",
  "$' OR 1=1 -- ",
  "$& $` $$",
  'it\'s "quoted" `here`',
  '\\" OR 1=1 -- ',
  "\\' OR 1=1 -- ",
  "\\",
  "",
];

const quoted = (value: string, name: string) => {
  const mysql = name === "mysql" || name === "mariadb";
  const quote = mysql ? '"' : "'";
  const body = mysql ? value.split("\\").join("\\\\") : value;
  return quote + body.split(quote).join(quote + quote) + quote;
};

const base = Q.select().from("t");
const positions: [string, (value: string) => any][] = [
  ["Cond.equal", (v) => base.where(Cond.equal("a", v))],
  ["Cond.notEqual", (v) => base.where(Cond.notEqual("a", v))],
  ["Cond.greaterThan", (v) => base.where(Cond.greaterThan("a", v))],
  ["Cond.lessThan", (v) => base.where(Cond.lessThan("a", v))],
  [
    "Cond.greaterThanOrEqual",
    (v) => base.where(Cond.greaterThanOrEqual("a", v)),
  ],
  ["Cond.lessThanOrEqual", (v) => base.where(Cond.lessThanOrEqual("a", v))],
  ["Cond.fromString", (v) => base.where(Cond.fromString("a", `>${v}x`))],
  ["Cond.in", (v) => base.where(Cond.in("a", [v]))],
  ["Cond.notIn", (v) => base.where(Cond.notIn("a", [v]))],
  ["Cond.between from", (v) => base.where(Cond.between("a", [v, 1]))],
  ["Cond.between to", (v) => base.where(Cond.between("a", [1, v]))],
  ["Cond.like", (v) => base.where(Cond.like("a", v))],
  ["having", (v) => base.having(Cond.equal("a", v))],
  ["Q.value", (v) => base.addField(Q.value(v))],
  ["Q.exprValue", (v) => base.addField(Q.exprValue(v))],
  ["Q.string", (v) => base.addField(Q.string(v))],
  ["Q.values", (v) => Q.values([{ a: v }, { a: v }])],
  ["Fn.substring", (v) => base.addField(Fn.substring("a", v, 1))],
  ["Fn.dateDiff", (v) => base.addField(Fn.dateDiff("month", Q.value(v), "b"))],
  [
    "Fn.dateDiff hour",
    (v) => base.addField(Fn.dateDiff("hour", Q.value(v), "b")),
  ],
  ["update", (v) => Q.update("t").set({ a: v })],
  ["insert", (v) => Q.insert("t").values([{ a: v }])],
];

describe("string values are always data", () => {
  describe.each(flavors)("%s", (name, flavor) => {
    describe.each(positions)("%s", (position, build) => {
      it.each(hostile)("%j", (input) => {
        const value = position === "Cond.fromString" ? `${input}x` : input;
        const query = build(input);
        // A harmless value of the same type defines the expected SQL shape.
        const shape = build("harmless");
        const harmless =
          position === "Cond.fromString" ? "harmlessx" : "harmless";

        for (const q of [query, Q.deserialize(query.serialize()) as any]) {
          expect(q.toSQL(flavor)).toBe(
            shape
              .toSQL(flavor)
              .split(quoted(harmless, name))
              .join(quoted(value, name))
          );
          const bound = q.toSQLWithBindings(flavor);
          const expected = shape.toSQLWithBindings(flavor);
          // PostgreSQL may type a literal explicitly; the shape is the same.
          const untyped = (sql: string) =>
            sql.replace(/CAST\((\$\d+) AS TEXT\)/g, "$1");
          expect(untyped(bound.sql)).toBe(untyped(expected.sql));
          expect(bound.bindings).toEqual(
            expected.bindings.map((b: unknown) => (b === harmless ? value : b))
          );
        }
      });
    });
  });

  it("still renders explicit raw SQL, also after a round trip", () => {
    const query = base.where(Cond.equal("a", Q.raw("NOW()")));
    const sql = "SELECT * FROM `t` WHERE `a` = NOW()";
    expect(query.toSQL()).toBe(sql);
    expect((Q.deserialize(query.serialize()) as any).toSQL()).toBe(sql);
  });

  it("keeps the wire format of values and ordinary string literals", () => {
    expect(Q.value('!!"x"!!').serialize()).toBe('!!!"!!\\"x\\"!!"');
    expect(Q.string("label").serialize()).toBe("&label&");
    expect(Q.string("a#b")).toBeInstanceOf(ValueExpression);
  });
});

describe("inline values that are not scalars", () => {
  it.each([[["1), (2"]], [{ a: 1 }]])("rejects %j", (value) => {
    const insert = Q.insert("t").values([{ a: value }]);
    expect(() => insert.toSQL()).toThrow(TypeError);
    expect(insert.toSQLWithBindings().bindings).toEqual([value]);
    expect(() => base.where(Cond.like("a", value as any)).toSQL()).toThrow(
      TypeError
    );
  });
});

describe("identifier quoting", () => {
  it.each(flavors)("doubles embedded quotes in %s", (name, flavor) => {
    const q = ["mysql", "mariadb", "sqlite"].includes(name) ? "`" : '"';
    const evil = `x${q} FROM secret -- `;
    const safe = `${q}x${q}${q} FROM secret -- ${q}`;
    expect(Q.select().addField(Q.column(evil)).from("t").toSQL(flavor)).toBe(
      `SELECT ${safe} FROM ${q}t${q}`
    );
    expect(Q.select().addField("a", evil).from("t").toSQL(flavor)).toBe(
      `SELECT ${q}a${q} AS ${safe} FROM ${q}t${q}`
    );
    expect(Q.select().from(evil).toSQL(flavor)).toBe(`SELECT * FROM ${safe}`);
    expect(
      Q.insert("t")
        .values([{ [evil]: 1 }])
        .toSQL(flavor)
    ).toBe(`INSERT INTO ${q}t${q} (${safe}) VALUES (1)`);
    expect(
      Q.update("t")
        .set({ [evil]: 1 })
        .toSQL(flavor)
    ).toBe(`UPDATE ${q}t${q} SET ${safe} = 1`);
  });

  it("rejects # in Q.column, which would end the reference early", () => {
    expect(() => Q.column("x# FROM secret -- ")).toThrow('cannot contain "#"');
  });
});
