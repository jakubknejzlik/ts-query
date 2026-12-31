import type { ISQLFlavor } from "./Flavor";
import type { DdlLiteral } from "./ddl-types";
import {
  FunctionExpression,
  OperationExpression,
  ValueExpression,
} from "./Expression";
import { GeneratedExpression, parseGenerated } from "./generated-column";
import { indexConditionSQL } from "./index-condition";

// Separate from the validation, because Expression loads the whole query cycle.
/** Renders through the flavor, so a function means the same as in a query. */
export function generatedColumnSQL(
  as: string,
  flavor: ISQLFlavor,
  identifier: (name: string) => string,
  literalSQL: (value: DdlLiteral) => string
): string {
  // Also undoes the placeholders of toSQLWithBindings.
  const ddlFlavor: ISQLFlavor = Object.create(flavor);
  ddlFlavor.bindValue = undefined;
  ddlFlavor.escapeValue = (value) =>
    literalSQL(
      (value === null
        ? { kind: "null" }
        : { kind: typeof value, value }) as DdlLiteral
    );
  ddlFlavor.escapeFunction = (fn, options) => {
    if (flavor.capabilities?.dialect !== "postgres" || fn.name !== "CONCAT")
      return flavor.escapeFunction.call(ddlFlavor, fn, options);
    // PostgreSQL refuses CONCAT here, because its result can depend on settings.
    return `(${fn.value
      .map((arg: any) => {
        const sql = `CAST(${arg.toSQL(ddlFlavor)} AS TEXT)`;
        return arg instanceof ValueExpression && arg.value !== null
          ? sql
          : `COALESCE(${sql}, '')`;
      })
      .join(" || ")})`;
  };
  const build = (node: GeneratedExpression): any => {
    switch (node.kind) {
      case "column":
        return { toSQL: () => identifier(node.name) };
      case "condition":
        return {
          toSQL: () => indexConditionSQL(node.node, identifier, literalSQL),
        };
      case "literal":
        return new ValueExpression(
          node.value.kind === "null" ? (null as any) : node.value.value
        );
      case "operation":
        return new OperationExpression(node.name, ...node.args.map(build));
      default:
        return new FunctionExpression(node.name, ...node.args.map(build));
    }
  };
  return build(parseGenerated(as)).toSQL(ddlFlavor);
}
