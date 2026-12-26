import dayjs, { Dayjs } from "dayjs";
import { Cond, Condition } from "./Condition";
import {
  Expression,
  ExpressionValue,
  FunctionExpression,
  OperationExpression,
} from "./Expression";
import { DATE_DIFF_UNITS, DateDiffUnit } from "./date-diff";
import { Q } from "./Query";

const formatDayjs = (d: Dayjs | string) =>
  dayjs(d).format("YYYY-MM-DD HH:mm:ss");

const ifFn = (
  condition: Condition,
  trueValue: ExpressionValue,
  falseValue: ExpressionValue
) => {
  return new FunctionExpression("IF", condition, trueValue, falseValue);
};

const dateAddFn = (
  date: ExpressionValue,
  value: ExpressionValue,
  interval: "year" | "month" | "day"
) => {
  return new FunctionExpression(
    "DATEADD",
    date,
    Q.value(value),
    Q.value(interval)
  );
};

export const Function = {
  count: (column: ExpressionValue) => {
    return new FunctionExpression("COUNT", column);
  },
  add: (...columns: ExpressionValue[]) => {
    return new OperationExpression("+", ...columns);
  },
  subtract: (...columns: ExpressionValue[]) => {
    return new OperationExpression("-", ...columns);
  },
  divide: (...columns: ExpressionValue[]) => {
    return new OperationExpression("/", ...columns);
  },
  multiply: (...columns: ExpressionValue[]) => {
    return new OperationExpression("*", ...columns);
  },
  sum: (column: ExpressionValue) => {
    return new FunctionExpression("SUM", column);
  },
  year: (column: ExpressionValue) => {
    return new FunctionExpression("YEAR", column);
  },
  month: (column: ExpressionValue) => {
    return new FunctionExpression("MONTH", column);
  },
  min: (column: ExpressionValue) => {
    return new FunctionExpression("MIN", column);
  },
  max: (column: ExpressionValue) => {
    return new FunctionExpression("MAX", column);
  },
  avg: (column: ExpressionValue) => {
    return new FunctionExpression("AVG", column);
  },
  abs: (column: ExpressionValue) => {
    return new FunctionExpression("ABS", column);
  },
  /**
   * Difference from start to end in the given unit, positive when end is later.
   * `year` and `day` compare calendar years and days. The other units count
   * whole elapsed units, so 90 minutes is 1 hour.
   */
  dateDiff: (
    interval: DateDiffUnit,
    start: ExpressionValue,
    end: ExpressionValue
  ) => {
    if (!DATE_DIFF_UNITS.includes(interval)) {
      throw new Error(`Invalid DATEDIFF unit: ${interval}`);
    }
    // Like MySQL's DATEDIFF, the serialized call subtracts its second date from
    // the first, so queries serialized by older versions keep their result.
    if (interval === "day") {
      return new FunctionExpression("DATEDIFF", end, start);
    }
    // Months have always quoted strings as column names, never as expressions.
    const [from, to] = [start, end].map((date) =>
      interval === "month" && typeof date === "string"
        ? Q.expr(Expression.escapeColumn(date))
        : date
    );
    return new FunctionExpression("DATEDIFF", to, from, Q.value(interval));
  },
  formatDate: (date: Dayjs) => {
    return Q.expr(`'${formatDayjs(date)}'`);
  },
  substring: (
    string: string,
    start: ExpressionValue,
    length: ExpressionValue
  ) => {
    return new FunctionExpression(
      "SUBSTRING",
      string,
      Q.value(start),
      Q.value(length)
    );
  },
  string: (value: string) => {
    const str = `${value}`;
    // The `&...&` encoding cannot contain "#", use a typed literal instead.
    return str.includes("#")
      ? Q.value(str)
      : Q.expr(Expression.escapeString(str));
  },
  null: () => {
    return Q.expr(`NULL`);
  },
  ifnull: (name: ExpressionValue, value: ExpressionValue) => {
    return new FunctionExpression("IFNULL", name, value);
  },
  concat: (...values: ExpressionValue[]) => {
    return new FunctionExpression("CONCAT", ...values);
  },
  if: ifFn,
  dateAdd: dateAddFn,
  dateRangeSumField: ({
    dateColumn,
    valueColumn,
    start,
    end,
  }: {
    dateColumn: string;
    valueColumn: string;
    start: Dayjs | string;
    end: Dayjs | string;
  }) => {
    return new FunctionExpression(
      "SUM",
      new FunctionExpression(
        "IF",
        Cond.between(dateColumn, [dayjs(start), dayjs(end)]),
        valueColumn,
        Q.value(0)
      )
    );
  },

  priceCurrentAndPreviousDiffField: ({
    thisYearColumn,
    lastYearColumn,
  }: {
    thisYearColumn: ExpressionValue;
    lastYearColumn: ExpressionValue;
  }) =>
    ifFn(
      Cond.and([Cond.equal(thisYearColumn, 0), Cond.equal(lastYearColumn, 0)]),
      Q.expr(`+0`),
      ifFn(
        Cond.equal(lastYearColumn, 0),
        Q.expr("NULL"),
        ifFn(
          Cond.equal(thisYearColumn, 0),
          Q.expr(`-1`),
          new OperationExpression(
            "/",
            new OperationExpression("-", thisYearColumn, lastYearColumn),
            new FunctionExpression("ABS", lastYearColumn)
          )
        )
      )
    ),
};

export { Function as Fn };
