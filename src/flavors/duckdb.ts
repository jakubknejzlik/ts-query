import {
  ExpressionBase,
  ExpressionValue,
  FunctionExpression,
} from "../Expression";
import { ISequelizableOptions } from "../interfaces";
import { flavorCapabilities } from "../capabilities";
import { DateDiffArguments, isDateLiteral, parseDateDiff } from "../date-diff";
import { DefaultFlavor } from "./default";

/** DuckDB uses one-based $n parameters and ANSI quoted identifiers. */
export class DuckDBFlavor extends DefaultFlavor {
  readonly capabilities = flavorCapabilities.duckdb;
  protected columnQuotes = '"';
  protected stringQuotes = "'";
  protected negativeSubstringStart = true;
  onBindingCast?: (placeholder: string, cast: string) => void;
  parameterPlaceholder(index: number): string {
    return `$${index}`;
  }
  escapeColumn(name: string, legacyParsing?: boolean): string {
    if (legacyParsing) return super.escapeColumn(name, true);
    return name
      .split(".")
      .map((part) => (part === "*" ? "*" : `"${part.replace(/"/g, '""')}"`))
      .join(".");
  }
  escapeTable(name: string): string {
    return this.escapeColumn(name);
  }
  escapeBoundValue(placeholder: string, value: unknown): string {
    if (value instanceof Date) {
      const sql = `CAST(${placeholder} AS TIMESTAMP)`;
      this.onBindingCast?.(placeholder, sql);
      return sql;
    }
    return placeholder;
  }
  escapeValue(value: ExpressionValue): string {
    return value instanceof Date
      ? `TIMESTAMP '${this.formatDateValue(value)}'`
      : super.escapeValue(value);
  }
  escapeFunction(
    fn: FunctionExpression,
    options?: ISequelizableOptions
  ): string {
    const name = fn.name.toUpperCase();
    const args = () =>
      fn.value.map((arg) =>
        ExpressionBase.deserialize(arg).toSQL(this, options)
      );
    if (name === "DATEADD") {
      const amount = Number(ExpressionBase.deserializeValue(fn.value[1]).value);
      const unit = String(
        ExpressionBase.deserializeValue(fn.value[2]).value
      ).toLowerCase();
      if (!Number.isSafeInteger(amount))
        throw new Error("Invalid DATEADD interval");
      if (
        !["year", "month", "day", "hour", "minute", "second", "week"].includes(
          unit
        )
      )
        throw new Error("Invalid DATEADD interval type");
      const date = this.escapeDate(fn.value[0], options);
      if (this.bindValue) {
        const placeholder = this.bindValue(`${amount} ${unit}`);
        const sql = `CAST(${placeholder} AS INTERVAL)`;
        this.onBindingCast?.(placeholder, sql);
        return `(${date} + ${sql})`;
      }
      return `(${date} + INTERVAL '${amount} ${unit}')`;
    }
    const dateDiff = parseDateDiff(fn);
    if (dateDiff) return this.escapeDateDiff(dateDiff, options);
    if (name === "YEAR" || name === "MONTH")
      return `EXTRACT(${name} FROM ${this.escapeDate(fn.value[0], options)})`;
    if (name === "IF") {
      const [condition, thenValue, elseValue] = args();
      return `CASE WHEN ${condition} THEN ${thenValue} ELSE ${elseValue} END`;
    }
    if (name === "IFNULL") return `COALESCE(${args().join(",")})`;
    if (name === "SUBSTRING") return this.escapeSubstring(fn, args());
    return `${fn.name}(${args().join(",")})`;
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
    const [a, b] = [date1, date2].map((date) => this.escapeDate(date, options));
    if (unit === "year") {
      return `(EXTRACT(YEAR FROM ${a}) - EXTRACT(YEAR FROM ${b}))`;
    }
    if (unit === "month") {
      // DATE_SUB would count January 31 to February 29 as a month.
      const age = `AGE(CAST(${a} AS TIMESTAMP), CAST(${b} AS TIMESTAMP))`;
      return `CAST(EXTRACT(YEAR FROM ${age}) * 12 + EXTRACT(MONTH FROM ${age}) AS INTEGER)`;
    }
    // Both functions subtract their first date from the second: DATE_DIFF counts
    // calendar boundaries, DATE_SUB whole elapsed units.
    return unit === "day"
      ? `DATE_DIFF('day', ${b}, ${a})`
      : `DATE_SUB('${unit}', ${b}, ${a})`;
  }
  escapeLikeCondition(
    column: string,
    pattern: string,
    isLike: boolean,
    caseInsensitive: boolean
  ): string {
    return `${column} ${isLike ? "" : "NOT "}${
      caseInsensitive ? "ILIKE" : "LIKE"
    } ${pattern}`;
  }
}
