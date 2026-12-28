import { ISequelizableOptions } from "../interfaces";
import dayjs from "dayjs";
import {
  Expression,
  ExpressionBase,
  ExpressionRawValue,
  ExpressionValue,
  FunctionExpression,
  OperationExpression,
} from "../Expression";
import { DateDiffArguments, parseDateDiff } from "../date-diff";
import { literalNumber, literalValue } from "../literals";
import { ISQLFlavor } from "../Flavor";
import { UnionType } from "../Query";

import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";

dayjs.extend(utc);
dayjs.extend(timezone);

type FlavorOptions = {
  timezone?: string;
};

export class DefaultFlavor implements ISQLFlavor {
  bindValue?: (value: unknown) => string;
  protected columnQuotes = "`";
  protected stringQuotes = `"`;
  /** Whether the database treats a backslash in a string literal as an escape. */
  protected backslashEscapes = false;
  /** Whether the database drops the decimal part when it divides integers. */
  protected integerDivision = false;
  /**
   * Whether dividing by zero always returns NULL. MySQL does so in SELECT, but
   * fails in INSERT and UPDATE.
   */
  protected divisionByZeroIsNull = false;
  /** Whether SUBSTRING counts a negative start from the end of the text. */
  protected negativeSubstringStart = false;

  constructor(public options?: FlavorOptions) {
    this.options = options;
  }

  protected quoteIdentifier(name: string): string {
    const quote = this.columnQuotes;
    return `${quote}${name.split(quote).join(quote + quote)}${quote}`;
  }

  escapeColumn(name: string, legacyParsing?: boolean): string {
    if (name === "NULL") {
      return name;
    }
    if (legacyParsing) {
      // Handle unary minus prefix: -column_name → -`column_name`
      const unaryMinusMatch = name.match(/^-([a-zA-Z_][a-zA-Z0-9_.]*\*?)$/);
      if (unaryMinusMatch) {
        return `-${this.escapeColumn(unaryMinusMatch[1], legacyParsing)}`;
      }

      const columnMatch = name.match(/^[\.a-zA-Z0-9_*]+$/);
      if (columnMatch) {
        return name
          .split(".")
          .map((part) =>
            part === "*"
              ? "*"
              : `${this.columnQuotes}${part.replace(
                  new RegExp(`/${this.columnQuotes}/`, "g"),
                  `${this.columnQuotes}${this.columnQuotes}`
                )}${this.columnQuotes}`
          )
          .join(".");
      }
      // In legacy mode, allow through values that appear to be:
      // - Already escaped (contains column quotes)
      // - Complex expressions (parentheses, operators, spaces)
      // - String literals (already quoted with string quotes)
      // - Special values like *, +0, -1, TRUE, FALSE
      if (
        name.includes(this.columnQuotes) ||
        name.includes(this.stringQuotes) ||
        name.includes("(") ||
        name.includes(")") ||
        name.includes(" ") ||
        name.includes(",") ||
        /^[+\-]?\d+$/.test(name) ||
        /^[*]$/.test(name) ||
        name === "TRUE" ||
        name === "FALSE"
      ) {
        return `${name}`;
      }
      // Escape the column name to prevent SQL injection
      return `${this.columnQuotes}${name
        .replace(
          new RegExp(this.columnQuotes, "g"),
          `${this.columnQuotes}${this.columnQuotes}`
        )
        .split(".")
        .join(`${this.columnQuotes}.${this.columnQuotes}`)}${
        this.columnQuotes
      }`;
    }
    return name
      .split(".")
      .map((part) => (part === "*" ? "*" : this.quoteIdentifier(part)))
      .join(".");
  }

  escapeTable(table: string): string {
    if (table.indexOf("-") !== -1) {
      return this.quoteIdentifier(table);
    }
    return this.escapeColumn(table);
  }

  escapeRawValue(value: ExpressionRawValue): string {
    return `${value}`;
  }

  formatDateValue(value: Date): string {
    return dayjs(value)
      .tz(this.options?.timezone)
      .format("YYYY-MM-DD HH:mm:ss");
  }

  escapeValue(value: ExpressionValue): string {
    if (value === null) {
      return "NULL";
    }
    if (value instanceof Date) {
      return this.escapeValue(this.formatDateValue(value));
    }
    if (typeof value === "string") {
      const str = this.backslashEscapes ? value.replace(/\\/g, "\\\\") : value;
      return `${this.stringQuotes}${str.replace(
        new RegExp(`${this.stringQuotes}`, "g"),
        `${this.stringQuotes}${this.stringQuotes}`
      )}${this.stringQuotes}`;
    }
    if (typeof value === "object") {
      // Arrays and plain objects would otherwise be stringified unquoted.
      throw new TypeError(
        "Arrays and objects cannot be rendered as an inline SQL value; serialize them first or use toSQLWithBindings()"
      );
    }
    return `${value}`;
  }

  escapeLimitAndOffset(limit?: number, offset?: number): string {
    let str = "";
    if (limit !== undefined) {
      str += ` LIMIT ${limit}`;
    }
    if (offset !== undefined) {
      str += ` OFFSET ${offset}`;
    }
    return str;
  }
  escapeFunction(
    fn: FunctionExpression,
    options?: ISequelizableOptions
  ): string {
    const name = fn.name.toUpperCase();
    const dateDiff = parseDateDiff(fn);
    if (dateDiff) return this.escapeDateDiff(dateDiff, options);
    const args = fn.value
      .map((x) => Expression.deserialize(x))
      .map((x) => x.toSQL(this, options));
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
      // MySQL supports: YEAR, MONTH, DAY, HOUR, MINUTE, SECOND, WEEK, QUARTER
      const validIntervalTypes = [
        "year",
        "month",
        "day",
        "hour",
        "minute",
        "second",
        "week",
        "quarter",
      ];
      if (!validIntervalTypes.includes(intervalType)) {
        throw new Error(`Invalid DATEADD interval type: ${intervalType}`);
      }
      return `DATE_ADD(${args[0]}, INTERVAL ${
        this.bindValue ? this.bindValue(interval) : interval
      } ${intervalType.toUpperCase()})`;
    }
    if (name === "CONCAT") return this.escapeConcat(fn, args);
    if (name === "SUBSTRING") return this.escapeSubstring(fn, args);
    return `${fn.name}(${args.join(",")})`;
  }
  /** CONCAT skips NULL, which MySQL and Timestream would return instead. */
  protected escapeConcat(fn: FunctionExpression, args: string[]): string {
    return `${fn.name}(${this.nullsAsText(fn, args).join(",")})`;
  }
  protected nullsAsText(fn: FunctionExpression, args: string[]): string[] {
    return args.map((arg, i) =>
      (literalValue(fn.value[i]) ?? null) === null ? `COALESCE(${arg},'')` : arg
    );
  }
  /**
   * The first character is 1 and a negative start counts from the end. Characters
   * before the text are empty, so the last 4 characters of "abc" are "abc".
   */
  protected escapeSubstring(fn: FunctionExpression, args: string[]): string {
    if (fn.value.length !== 3) return `${fn.name}(${args.join(",")})`;
    const start = literalNumber(fn.value[1]);
    const length = literalNumber(fn.value[2]);
    const position = (value: number | undefined, arg: string) =>
      value === undefined ? arg : this.escapeInteger(value);
    if (start === 0) {
      throw new Error(
        "Invalid SUBSTRING start: 0. The first character is 1, and a negative start counts from the end"
      );
    }
    if (length !== undefined && length < 0) {
      throw new Error(`Invalid SUBSTRING length: ${length}`);
    }
    if (start === undefined || start > 0 || this.negativeSubstringStart) {
      return `${fn.name}(${args[0]},${position(start, args[1])},${position(
        length,
        args[2]
      )})`;
    }
    if (length === undefined) {
      throw new Error("SUBSTRING with a negative start needs a literal length");
    }
    // Count from the end by reading the reversed text from its beginning.
    const fromEnd = -start;
    const count = Math.min(length, fromEnd);
    return `REVERSE(${fn.name}(REVERSE(${args[0]}),${this.escapeInteger(
      fromEnd - count + 1
    )},${this.escapeInteger(count)}))`;
  }
  /** A number where the database must not guess the type of a placeholder. */
  protected escapeInteger(value: number): string {
    return this.escapeValue(value);
  }
  protected escapeDateDiff(
    { date1, date2, unit }: DateDiffArguments,
    options?: ISequelizableOptions
  ): string {
    const [a, b] = [date1, date2].map((date) => date.toSQL(this, options));
    if (unit === "year") {
      // YEAR is unsigned, so MySQL rejects a negative difference without casts.
      return `(CAST(YEAR(${a}) AS SIGNED) - CAST(YEAR(${b}) AS SIGNED))`;
    }
    // TIMESTAMPDIFF subtracts its first date from the second.
    return unit === "day"
      ? `DATEDIFF(${a},${b})`
      : `TIMESTAMPDIFF(${unit.toUpperCase()}, ${b}, ${a})`;
  }
  escapeOperation(
    fn: OperationExpression,
    options?: ISequelizableOptions
  ): string {
    return this.joinOperands(
      fn,
      fn.value.map((x) => Expression.deserialize(x).toSQL(this, options))
    );
  }
  protected joinOperands(fn: OperationExpression, operands: string[]): string {
    if (fn.operation === "/") {
      operands = operands.map((operand, i) => {
        if (i > 0) {
          if (this.divisionByZeroIsNull) return operand;
          const divisor = literalNumber(fn.value[i]);
          if (divisor === undefined) return `NULLIF(${operand}, 0)`;
          return divisor === 0 ? "NULL" : operand;
        }
        // Unlike a cast, this keeps the precision of decimal operands.
        return this.integerDivision && operands.length > 1
          ? `${operand} * 1.0`
          : operand;
      });
    }
    return `(${operands.join(` ${fn.operation} `)})`;
  }
  escapeUnion(unionType: UnionType, leftSQL: string, rightSQL: string): string {
    return `(${leftSQL}) ${unionType} (${rightSQL})`;
  }
  escapeLikeCondition(
    column: string,
    pattern: string,
    isLike: boolean,
    caseInsensitive: boolean
  ): string {
    const notPrefix = isLike ? "" : "NOT ";
    if (caseInsensitive) {
      // MySQL/SQLite: use LOWER() wrapper
      return `LOWER(${column}) ${notPrefix}LIKE LOWER(${pattern})`;
    }
    return `${column} ${notPrefix}LIKE ${pattern}`;
  }
}
