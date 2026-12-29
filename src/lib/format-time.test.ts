import { describe, expect, test } from "bun:test";
import { formatTime } from "./format-time";

describe("formatTime", () => {
  test("formats whole and fractional seconds", () => {
    expect(formatTime(0)).toBe("0:00");
    expect(formatTime(0.9)).toBe("0:00");
    expect(formatTime(5)).toBe("0:05");
    expect(formatTime(59.99)).toBe("0:59");
    expect(formatTime(60)).toBe("1:00");
    expect(formatTime(61.99)).toBe("1:01");
    expect(formatTime(3599.9)).toBe("59:59");
    expect(formatTime(3600)).toBe("60:00");
    expect(formatTime(7265)).toBe("121:05");
  });

  test("clamps invalid input to zero", () => {
    expect(formatTime(-1)).toBe("0:00");
    expect(formatTime(-0.01)).toBe("0:00");
    expect(formatTime(Number.NaN)).toBe("0:00");
    expect(formatTime(Number.POSITIVE_INFINITY)).toBe("0:00");
    expect(formatTime(Number.NEGATIVE_INFINITY)).toBe("0:00");
  });

  test("handles minute and hour boundaries without floating-point drift", () => {
    expect(formatTime(119.999999)).toBe("1:59");
    expect(formatTime(599.999)).toBe("9:59");
    expect(formatTime(600)).toBe("10:00");
    expect(formatTime(359999.9)).toBe("5999:59");
    expect(formatTime(360000)).toBe("6000:00");
  });
});
