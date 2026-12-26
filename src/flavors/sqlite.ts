import { FlavorCapabilities, flavorCapabilities } from "../capabilities";
import { ISequelizableOptions } from "../interfaces";
import { ExpressionBase, FunctionExpression } from "../Expression";
import { DATE_DIFF_SECONDS, DateDiffArguments } from "../date-diff";
import { MySQLFlavor } from "./mysql";

export class SQLiteFlavor extends MySQLFlavor {
  readonly capabilities: FlavorCapabilities = flavorCapabilities.sqlite;
  // protected columnQuotes: string = "'"
  protected stringQuotes: string = "'";
  protected backslashEscapes = false;
  escapeFunction(
    fn: FunctionExpression,
    options?: ISequelizableOptions
  ): string {
    const name = fn.name.toUpperCase();
    const renderArgs = () =>
      fn.value.map((arg) =>
        ExpressionBase.deserialize(arg).toSQL(this, options)
      );
    if (name === "MONTH") {
      return `strftime('%m', ${renderArgs().join(", ")}, 'localtime')`;
    }
    if (name === "YEAR") {
      return `strftime('%Y', ${renderArgs().join(", ")}, 'localtime')`;
    }
    if (name === "IF") {
      return `IIF(${renderArgs().join(", ")})`;
    }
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
      // SQLite supports: years, months, days, hours, minutes, seconds
      const validIntervalTypes = [
        "year",
        "month",
        "day",
        "hour",
        "minute",
        "second",
        "years",
        "months",
        "days",
        "hours",
        "minutes",
        "seconds",
      ];
      if (!validIntervalTypes.includes(intervalType)) {
        throw new Error(`Invalid DATEADD interval type: ${intervalType}`);
      }
      if (this.bindValue) {
        return `DateTime(${renderArgs()[0]}, ${this.bindValue(
          `${interval >= 0 ? "+" + interval : interval} ${intervalType}`
        )})`;
      }
      return `DateTime(${renderArgs()[0]}, '${
        interval >= 0 ? "+" + interval : interval
      } ${intervalType}')`;
    }
    return super.escapeFunction(fn, options);
  }
  protected escapeDateDiff(
    { date1, date2, unit }: DateDiffArguments,
    options?: ISequelizableOptions
  ): string {
    const [a, b] = [date1, date2].map((date) => date.toSQL(this, options));
    if (unit === "year") {
      return `(strftime('%Y', ${a}, 'localtime') - strftime('%Y', ${b}, 'localtime'))`;
    }
    if (unit === "day") {
      // Calendar days in local time, like YEAR and MONTH.
      return `CAST(julianday(date(${a}, 'localtime')) - julianday(date(${b}, 'localtime')) AS INTEGER)`;
    }
    if (unit === "month") {
      const months = (date: string) =>
        `strftime('%Y', ${date}) * 12 + strftime('%m', ${date})`;
      const rest = (date: string) => `strftime('%d %H:%M:%f', ${date})`;
      // Drop the last month when it is not complete, in either direction.
      return `(${months(a)} - (${months(
        b
      )}) - CASE WHEN julianday(${a}) >= julianday(${b}) THEN ${rest(
        a
      )} < ${rest(b)} ELSE -(${rest(a)} > ${rest(b)}) END)`;
    }
    // Dates have millisecond precision; integer division drops the remainder.
    return `(CAST(ROUND((julianday(${a}) - julianday(${b})) * 86400000) AS INTEGER) / ${
      DATE_DIFF_SECONDS[unit]! * 1000
    })`;
  }
  escapeTable(table: string): string {
    return super.escapeTable(table.substring(table.indexOf("@") + 1));
  }
}
