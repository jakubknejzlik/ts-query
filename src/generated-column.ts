import type { DdlLiteral } from "./ddl-types";
import {
  ddlIdentifier,
  ddlObject,
  invalidDdl,
  validateLiteral,
} from "./ddl-types";
import { ddlConditionSQL } from "./ddl-condition";

export type GeneratedColumnStorage = "virtual" | "stored";
export type GeneratedExpression =
  | { kind: "column"; name: string }
  | { kind: "literal"; value: DdlLiteral }
  | { kind: "condition"; node: object }
  | {
      kind: "function" | "operation";
      name: string;
      args: GeneratedExpression[];
    };

/** Allowed functions with their lowest and highest number of arguments. */
const FUNCTIONS = new Map<string, [number, number]>([
  ["ABS", [1, 1]],
  ["CONCAT", [1, Infinity]],
  ["IF", [3, 3]],
  ["IFNULL", [2, 2]],
  ["MONTH", [1, 1]],
  ["SUBSTRING", [3, 3]],
  ["YEAR", [1, 1]],
]);
const OPERATIONS = ["+", "-", "*", "/"];

function parseJSON(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return invalidDdl("Malformed expression in a generated column");
  }
}
function literal(value: unknown): GeneratedExpression {
  const result =
    value === null ? { kind: "null" } : { kind: typeof value, value };
  validateLiteral(result);
  return { kind: "literal", value: result };
}
/**
 * Parses the serialized form of an expression. DDL cannot take bound parameters,
 * so only plain columns, literals and the functions above are accepted.
 */
export function parseGenerated(
  wire: unknown,
  position?: "condition"
): GeneratedExpression {
  if (typeof wire !== "string")
    invalidDdl("Use Q.value for a literal in a generated column");
  const text = wire as string;
  if (position === "condition") {
    if (!text.startsWith("{"))
      invalidDdl("Fn.if in a generated column requires a condition");
    const node = parseJSON(text);
    ddlConditionSQL(node);
    return { kind: "condition", node };
  }
  // "NULL" is Fn.null() and the other form is Q.null().
  if (text === "NULL" || text === '!!"NULL"!!') return literal(null);
  if (text.startsWith("!!!")) return literal(parseJSON(text.slice(3)));
  const string = /^&([^#]*)&$/.exec(text);
  if (string) return literal(string[1]);
  const isFunction = text.startsWith("FN(");
  if ((isFunction || text.startsWith("OP(")) && text.endsWith(")")) {
    const parts = parseJSON(text.slice(3, -1));
    if (!Array.isArray(parts) || typeof parts[0] !== "string")
      invalidDdl("Malformed expression in a generated column");
    const [name, ...args] = parts;
    if (!isFunction) {
      if (!OPERATIONS.includes(name) || args.length < 2)
        invalidDdl("Invalid operation in a generated column");
      return {
        kind: "operation",
        name,
        args: args.map((arg: any) => parseGenerated(arg)),
      };
    }
    const upper = name.toUpperCase();
    const arity = FUNCTIONS.get(upper);
    if (!arity)
      invalidDdl(`Function not supported in a generated column: ${name}`);
    if (args.length < arity![0] || args.length > arity![1])
      invalidDdl(`Wrong number of arguments in a generated column: ${name}`);
    const parsed = args.map((arg: any, i: number) =>
      parseGenerated(arg, upper === "IF" && i === 0 ? "condition" : undefined)
    );
    if (upper === "SUBSTRING") {
      const [start, length] = parsed
        .slice(1)
        .map((arg: any) =>
          arg.kind === "literal" && arg.value.kind === "number"
            ? arg.value.value
            : NaN
        );
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(length) ||
        start === 0 ||
        length < 0
      )
        invalidDdl(
          "Fn.substring in a generated column requires a whole-number start other than 0 and a length"
        );
    }
    return { kind: "function", name: upper, args: parsed };
  }
  // Q.column("name") is encoded as #name#.
  const name = text.replace(/^#([^#]+)#$/, "$1");
  try {
    ddlIdentifier(name);
  } catch {
    invalidDdl(
      "A generated column accepts only column names, literals and supported Fn functions"
    );
  }
  return { kind: "column", name };
}

/** Validates the option and returns it with the expression in its serialized form. */
export function generatedColumn(value: any): {
  readonly as: string;
  readonly storage: GeneratedColumnStorage;
} {
  ddlObject(value, ["as", "storage"]);
  if (value.storage !== "virtual" && value.storage !== "stored")
    invalidDdl("generated.storage must be virtual or stored");
  let as = value.as;
  if (typeof as !== "string") {
    try {
      as = as.serialize();
    } catch {
      invalidDdl("generated.as expects a column name or an expression");
    }
  }
  parseGenerated(as);
  return Object.freeze({ as, storage: value.storage });
}

/** Columns that the serialized expression reads. */
export function generatedColumnReferences(as: string): string[] {
  const names = new Set<string>();
  const visit = (node: GeneratedExpression): void => {
    if (node.kind === "column") names.add(node.name);
    else if (node.kind === "condition")
      ddlConditionSQL(node.node, (name) => {
        names.add(name);
        return name;
      });
    else if (node.kind !== "literal") node.args.forEach(visit);
  };
  visit(parseGenerated(as));
  return Array.from(names);
}
