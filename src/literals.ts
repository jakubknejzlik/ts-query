import {
  Expression,
  ExpressionBase,
  ExpressionValue,
  RawExpression,
  ValueExpression,
} from "./Expression";

/** The value of a literal built by Q.value or Q.S, undefined for any other expression. */
export function literalValue(value: ExpressionValue): unknown {
  const expression = ExpressionBase.deserialize(value);
  if (expression instanceof ValueExpression) return expression.value;
  if (
    expression instanceof Expression &&
    !(expression instanceof RawExpression) &&
    typeof expression.value === "string"
  ) {
    return /^&([^#&]*)&$/.exec(expression.value)?.[1];
  }
  return undefined;
}

/** Like literalValue, for numbers and text that contains one. */
export function literalNumber(value: ExpressionValue): number | undefined {
  const literal = literalValue(value);
  if (typeof literal === "string" && literal.trim() === "") return undefined;
  if (!["number", "bigint", "string"].includes(typeof literal)) return undefined;
  const number = Number(literal);
  return Number.isNaN(number) ? undefined : number;
}
