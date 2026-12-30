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
  protected integerDivision = true;
  protected divisionByZeroIsNull = true;
  protected negativeSubstringStart = true;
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
      return `CAST(strftime('%m', ${renderArgs().join(", ")}) AS INTEGER)`;
    }
    if (name === "YEAR") {
      return `CAST(strftime('%Y', ${renderArgs().join(", ")}) AS INTEGER)`;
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
      const date = renderArgs()[0];
      const modifier = (amount: number, unit: string) => {
        const text = `${amount >= 0 ? "+" + amount : amount} ${unit}`;
        return this.bindValue ? this.bindValue(text) : `'${text}'`;
      };
      const added = `DateTime(${date}, ${modifier(interval, intervalType)})`;
      if (!/^(year|month)s?$/.test(intervalType)) return added;
      // SQLite moves a day that does not exist into the next month, so take the
      // last day of the target month when that is earlier.
      const months = intervalType.startsWith("year") ? interval * 12 : interval;
      return `MIN(${added}, DateTime(${date}, 'start of month', ${modifier(
        months + 1,
        "month"
      )}, '-1 day', time(${date})))`;
    }
    return super.escapeFunction(fn, options);
  }
  /** The function CONCAT needs SQLite 3.44, the operator works in every version. */
  protected escapeConcat(fn: FunctionExpression, args: string[]): string {
    const texts = this.nullsAsText(fn, args);
    // Joining with an empty text turns a single value into text too.
    return `(${(texts.length > 1 ? texts : ["''", ...texts]).join(" || ")})`;
  }
  protected escapeDateDiff(
    { date1, date2, unit }: DateDiffArguments,
    options?: ISequelizableOptions
  ): string {
    const [a, b] = [date1, date2].map((date) => date.toSQL(this, options));
    if (unit === "year") {
      return `(strftime('%Y', ${a}) - strftime('%Y', ${b}))`;
    }
    if (unit === "day") {
      return `CAST(julianday(date(${a})) - julianday(date(${b})) AS INTEGER)`;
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
