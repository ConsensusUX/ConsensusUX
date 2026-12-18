/**
 * Shared judgment value validation.
 *
 * Used by both the E2EE client (client-side defense-in-depth) and
 * the scoring module (server-side trust boundary).
 *
 * SECURITY: Server-side scoring MUST call this before incorporating
 * judgment values into scores. Client-side validation is
 * defense-in-depth, not the trust boundary.
 *
 * @throws {RangeError} if value is out of range for the given type
 */
export function validateJudgmentValue(
  value: number,
  type: "binary" | "degrees",
): void {
  if (type === "binary") {
    if (value !== 0 && value !== 1) {
      throw new RangeError(
        `Binary judgment value must be 0 or 1, got ${String(value)}`,
      );
    }
  } else {
    if (!Number.isInteger(value) || value < 1 || value > 10) {
      throw new RangeError(
        `Degrees judgment value must be integer 1-10, got ${String(value)}`,
      );
    }
  }
}
