import {
  DdlLiteral,
  ddlIdentifier,
  ddlObject,
  invalidDdl,
  validateLiteral,
} from "./ddl-types";

/**
 * Renders the condition of a partial index from its serialized form.
 *
 * DDL cannot take bound parameters, so unlike a query condition this accepts only
 * plain columns and literals. Functions, raw SQL, subqueries, LIKE and Dates are
 * rejected. Validation is the same walk with its output ignored.
 */
export function indexConditionSQL(
  node: any,
  identifier: (name: string) => string = (name) => name,
  literal: (value: DdlLiteral) => string = () => ""
): string {
  const column = (value: unknown): string => {
    // Q.column("name") is encoded as #name#.
    const name =
      typeof value === "string" ? value.replace(/^#([^#]+)#$/, "$1") : value;
    ddlIdentifier(name);
    return identifier(name);
  };
  const constant = (value: unknown): string => {
    if (typeof value !== "string" || !value.startsWith("!!!"))
      invalidDdl("Index conditions accept only string, number, boolean values");
    let parsed: unknown;
    try {
      parsed = JSON.parse((value as string).slice(3));
    } catch {
      invalidDdl("Invalid literal in index condition");
    }
    if (parsed === null)
      invalidDdl("Use Cond.isNull or Cond.isNotNull to compare with NULL");
    const result = { kind: typeof parsed, value: parsed } as DdlLiteral;
    validateLiteral(result);
    return literal(result);
  };
  const operator = (value: any, allowed: string[]): string => {
    if (!allowed.includes(value)) invalidDdl("Invalid operator");
    return value;
  };
  const comparisons = ["=", "!=", ">", "<", ">=", "<="];
  const list = (value: any): any[] => {
    if (!Array.isArray(value) || !value.length)
      invalidDdl("Expected a non-empty array in index condition");
    return Array.from(value);
  };
  const render = (value: any): string => {
    switch (value?.type) {
      case "NullCondition":
        ddlObject(value, ["type", "key", "isNull"]);
        if (typeof value.isNull !== "boolean") invalidDdl("Expected boolean");
        return `${column(value.key)} IS ${value.isNull ? "" : "NOT "}NULL`;
      case "BinaryCondition":
        ddlObject(value, ["type", "key", "value", "operator"]);
        return `${column(value.key)} ${operator(
          value.operator,
          comparisons
        )} ${constant(value.value)}`;
      case "ColumnComparisonCondition":
        ddlObject(value, ["type", "leftKey", "rightKey", "operator"]);
        return `${column(value.leftKey)} ${operator(
          value.operator,
          comparisons
        )} ${column(value.rightKey)}`;
      case "BetweenCondition":
        ddlObject(value, ["type", "key", "from", "to"]);
        return `${column(value.key)} BETWEEN ${constant(
          value.from
        )} AND ${constant(value.to)}`;
      case "InCondition":
      case "NotInCondition":
        ddlObject(value, ["type", "key", "values"]);
        return `${column(value.key)} ${
          value.type === "InCondition" ? "IN" : "NOT IN"
        } (${list(value.values).map(constant).join(", ")})`;
      case "LogicalCondition":
        ddlObject(value, ["type", "conditions", "operator"]);
        return `(${list(value.conditions)
          .map(render)
          .join(` ${operator(value.operator, ["AND", "OR"])} `)})`;
      case "NotCondition":
        ddlObject(value, ["type", "condition"]);
        return `NOT (${render(value.condition)})`;
      default:
        return invalidDdl("Unsupported condition in a partial index");
    }
  };
  return render(node);
}
