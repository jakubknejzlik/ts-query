import {
  Expression,
  ExpressionBase,
  ExpressionValue,
  FunctionExpression,
  ValueExpression,
} from "./Expression";

export const DATE_DIFF_UNITS = [
  "year",
  "month",
  "day",
  "hour",
  "minute",
  "second",
] as const;

export type DateDiffUnit = (typeof DATE_DIFF_UNITS)[number];

export interface DateDiffArguments {
  /** The first date, as passed to Fn.dateDiff. The result is date1 - date2. */
  date1: ExpressionBase;
  date2: ExpressionBase;
  unit: DateDiffUnit;
}

/** Seconds in the units that are measured as elapsed time. */
export const DATE_DIFF_SECONDS: Partial<Record<DateDiffUnit, number>> = {
  hour: 3600,
  minute: 60,
  second: 1,
};

/**
 * Read a DATEDIFF call built by Fn.dateDiff: two arguments mean days, other
 * units are a literal third argument. Returns undefined for any other call, so
 * that a database's own DATEDIFF signature is rendered unchanged.
 */
export function parseDateDiff(
  fn: FunctionExpression
): DateDiffArguments | undefined {
  if (fn.name.toUpperCase() !== "DATEDIFF") return undefined;
  if (fn.value.length !== 2 && fn.value.length !== 3) return undefined;
  const [date1, date2, unitArgument] = fn.value.map((arg) =>
    ExpressionBase.deserialize(arg)
  );
  if (!unitArgument) return { date1, date2, unit: "day" };
  if (!(unitArgument instanceof ValueExpression)) return undefined;
  const unit = DATE_DIFF_UNITS.find((x) => x === unitArgument.value);
  return unit && { date1, date2, unit };
}

/** Whether the argument renders as a literal, which has no date type in SQL. */
export function isDateLiteral(value: ExpressionValue): boolean {
  const expression = ExpressionBase.deserialize(value);
  if (expression instanceof ValueExpression) {
    return (
      typeof expression.value === "string" || expression.value instanceof Date
    );
  }
  return (
    expression instanceof Expression &&
    typeof expression.value === "string" &&
    /^&[^#&]*&$/.test(expression.value)
  );
}
