import { FlavorCapabilities, flavorCapabilities } from "../capabilities";
import { ISequelizableOptions } from "../interfaces";
import {
  ExpressionBase,
  ExpressionValue,
  FunctionExpression,
  OperationExpression,
  ValueExpression,
} from "../Expression";
import {
  DATE_DIFF_SECONDS,
  DateDiffArguments,
  isDateLiteral,
  parseDateDiff,
} from "../date-diff";
import { DefaultFlavor } from "./default";

export class PostgresFlavor extends DefaultFlavor {
  readonly capabilities: FlavorCapabilities = flavorCapabilities.postgres;
  /** @internal Installed on the per-render flavor by the binding renderer. */
  onBindingCast?: (placeholder: string, cast: string) => void;

  parameterPlaceholder(index: number): string {
    return `$${index}`;
  }

  escapeBoundValue(placeholder: string, value: unknown): string {
    if (typeof value === "number" && !Number.isInteger(value)) {
      const sql = `${placeholder}::numeric`;
      this.onBindingCast?.(placeholder, sql);
      return sql;
    }
    return placeholder;
  }

  protected columnQuotes = '"';
  protected stringQuotes = "'";
  protected integerDivision = true;

  private escapeTypedLiteral(
    expression: ExpressionBase,
    options?: ISequelizableOptions
  ): string {
    if (!this.bindValue || !(expression instanceof ValueExpression)) {
      return expression.toSQL(this, options);
    }
    const value =
      expression.value instanceof Date
        ? this.formatDateValue(expression.value)
        : expression.value;
    let type: string;
    if (typeof value === "string") type = "TEXT";
    else if (typeof value === "boolean") type = "boolean";
    else if (typeof value === "bigint") type = "bigint";
    else if (typeof value === "number") {
      type = Number.isInteger(value)
        ? value >= -2147483648 && value <= 2147483647
          ? "integer"
          : "bigint"
        : "numeric";
    } else {
      // Leave null and nested expressions to their context.
      return expression.toSQL(this, options);
    }
    // Bind explicitly typed literals directly so the general hook cannot add
    // another cast around the same placeholder.
    const placeholder = this.bindValue(value);
    const sql =
      type === "TEXT"
        ? `CAST(${placeholder} AS TEXT)`
        : `${placeholder}::${type}`;
    this.onBindingCast?.(placeholder, sql);
    return sql;
  }

  /** With untyped positions, PostgreSQL picks SUBSTRING with a text pattern. */
  protected escapeInteger(value: number): string {
    return this.escapeTypedLiteral(new ValueExpression(value));
  }

  private renderArguments(
    values: ExpressionValue[],
    options?: ISequelizableOptions,
    variadicAny = false
  ): string[] {
    const args = values.map((value) => ExpressionBase.deserialize(value));
    // A non-literal sibling supplies context; CONCAT's "any" arguments do not.
    const typeLiterals =
      this.bindValue &&
      (variadicAny || args.every((arg) => arg instanceof ValueExpression));
    return args.map((arg) =>
      typeLiterals
        ? this.escapeTypedLiteral(arg, options)
        : arg.toSQL(this, options)
    );
  }

  escapeSelectField(
    field: ExpressionBase,
    options?: ISequelizableOptions
  ): string {
    return this.escapeTypedLiteral(field, options);
  }

  escapeOperation(
    fn: OperationExpression,
    options?: ISequelizableOptions
  ): string {
    return this.joinOperands(
      fn,
      this.renderArguments(fn.value, options)
    );
  }

  escapeFunction(
    fn: FunctionExpression,
    options?: ISequelizableOptions
  ): string {
    const name = fn.name.toUpperCase();
    const renderArgs = () =>
      this.renderArguments(fn.value, options, name === "CONCAT");

    if (name === "DATEADD") {
      // Only interval operands are literals; the date may be a nested expression.
      const intervalValue = ExpressionBase.deserializeValue(fn.value[1]).value;
      const interval = parseInt(intervalValue.toString(), 10);
      if (isNaN(interval)) {
        throw new Error(`Invalid DATEADD interval: ${intervalValue}`);
      }
      const intervalType = ExpressionBase.deserializeValue(fn.value[2])
        .value.toString()
        .toLowerCase();
      const validIntervalTypes = [
        "year",
        "month",
        "day",
        "hour",
        "minute",
        "second",
        "week",
      ];
      if (!validIntervalTypes.includes(intervalType)) {
        throw new Error(`Invalid DATEADD interval type: ${intervalType}`);
      }
      const date = this.escapeDate(fn.value[0], options);
      if (this.bindValue) {
        const placeholder = this.bindValue(`${interval} ${intervalType}`);
        const sql = `CAST(${placeholder} AS INTERVAL)`;
        this.onBindingCast?.(placeholder, sql);
        return `(${date} + ${sql})`;
      }
      return `(${date} + INTERVAL '${interval} ${intervalType}')`;
    }

    const dateDiff = parseDateDiff(fn);
    if (dateDiff) return this.escapeDateDiff(dateDiff, options);

    if (name === "YEAR" || name === "MONTH") {
      // EXTRACT returns NUMERIC, which drivers return as a string.
      const date = this.escapeDate(fn.value[0], options);
      return `CAST(EXTRACT(${name} FROM ${date}) AS INTEGER)`;
    }

    if (name === "IF") {
      const condition = ExpressionBase.deserialize(fn.value[0]).toSQL(
        this,
        options
      );
      const [thenValue, elseValue] = this.renderArguments(
        fn.value.slice(1),
        options
      );
      return `CASE WHEN ${condition} THEN ${thenValue} ELSE ${elseValue} END`;
    }

    if (name === "IFNULL") {
      return `COALESCE(${renderArgs().join(",")})`;
    }

    if (name === "SUBSTRING") return this.escapeSubstring(fn, renderArgs());

    return `${fn.name}(${renderArgs().join(",")})`;
  }

  /** Untyped literals would not resolve to a date function or operator. */
  private escapeDate(
    date: ExpressionValue,
    options?: ISequelizableOptions
  ): string {
    const sql = ExpressionBase.deserialize(date).toSQL(this, options);
    return isDateLiteral(date) ? `CAST(${sql} AS TIMESTAMP)` : sql;
  }

  protected escapeDateDiff(
    { date1, date2, unit }: DateDiffArguments,
    options?: ISequelizableOptions
  ): string {
    if (unit === "day") {
      const [a, b] = [date1, date2].map((date) => date.toSQL(this, options));
      return `(CAST(${a} AS DATE) - CAST(${b} AS DATE))`;
    }
    const [a, b] = [date1, date2].map((date) => this.escapeDate(date, options));
    if (unit === "year") {
      return `(EXTRACT(YEAR FROM ${a}) - EXTRACT(YEAR FROM ${b}))`;
    }
    if (unit === "month") {
      const age = `AGE(CAST(${a} AS TIMESTAMP), CAST(${b} AS TIMESTAMP))`;
      return `CAST(EXTRACT(YEAR FROM ${age}) * 12 + EXTRACT(MONTH FROM ${age}) AS INTEGER)`;
    }
    // Adding an interval turns DATE into a timestamp, while TIMESTAMPTZ keeps
    // its zone, so daylight saving changes do not distort the elapsed time.
    return `CAST(TRUNC(EXTRACT(EPOCH FROM (${a} + INTERVAL '0 seconds' - ${b})) / ${
      DATE_DIFF_SECONDS[unit]
    }) AS BIGINT)`;
  }

  escapeLikeCondition(
    column: string,
    pattern: string,
    isLike: boolean,
    caseInsensitive: boolean
  ): string {
    const notPrefix = isLike ? "" : "NOT ";
    if (caseInsensitive) {
      // PostgreSQL: use native ILIKE
      return `${column} ${notPrefix}ILIKE ${pattern}`;
    }
    return `${column} ${notPrefix}LIKE ${pattern}`;
  }
}
