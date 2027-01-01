import { describe, expect, test } from "bun:test";
import { MemoryStorage } from "./property-testing";
import { resolveStorage } from "./storage";

describe("resolveStorage", () => {
  test("uses explicit storage, falls back to global localStorage, and returns null when unavailable", () => {
    const explicit = new MemoryStorage();
    expect(resolveStorage(explicit)).toBe(explicit);
    expect(resolveStorage(null)).toBeNull();
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    try {
      const globalStore = new MemoryStorage();
      Object.defineProperty(globalThis, "localStorage", { value: globalStore, configurable: true, writable: true });
      expect(resolveStorage()).toBe(globalStore);
      Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true, writable: true });
      expect(resolveStorage()).toBeNull();
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() {
          throw new Error("SecurityError");
        },
      });
      expect(resolveStorage()).toBeNull();
    } finally {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
});
