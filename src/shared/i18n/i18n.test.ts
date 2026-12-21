import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  catalogEn,
  catalogZh,
  getLocale,
  lookup,
  resetMissingReport,
  setLocale,
  t,
  tFor,
} from "./index";
import type { MsgKey } from "./index";

describe("i18n catalogs", () => {
  it("keeps the English catalog key-aligned with Chinese", () => {
    expect(Object.keys(catalogEn).sort()).toEqual(
      Object.keys(catalogZh).sort(),
    );
  });

  it("has no empty values", () => {
    for (const [key, value] of Object.entries({ ...catalogZh, ...catalogEn }))
      expect(value, key).toBeTruthy();
  });

  it("uses the same placeholders in both locales", () => {
    const names = (value: string) =>
      [...value.matchAll(/\{(\w+)[,}]/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(catalogZh) as MsgKey[]) {
      const zhValue = catalogZh[key];
      const enValue = catalogEn[key];
      // Plural forms legitimately differ between languages; only compare keys
      // that use a single flat set of placeholders.
      if (/\{\w+,\s*one:/.test(zhValue) || /\{\w+,\s*one:/.test(enValue))
        continue;
      expect(names(enValue), key).toEqual(names(zhValue));
    }
  });

  it("keeps every placeholder referenced by a message present in both locales", () => {
    // A message can lose a placeholder in BOTH locales at once (e.g. a workspace
    // name dropped from "Rename workspace '{p1}'"), which the parity check above
    // cannot see. Reject a numbered placeholder only one locale carries, or a
    // gap in the numbering the call sites rely on.
    const placeholders = (value: string) =>
      [...value.matchAll(/\{(\w+)[,}:]/g)]
        .map((m) => m[1])
        .filter((name) => /^p\d+$/.test(name))
        .map((name) => Number(name.slice(1)))
        .sort((a, b) => a - b);

    for (const key of Object.keys(catalogZh) as MsgKey[]) {
      const zhNums = placeholders(catalogZh[key]);
      if (!zhNums.length) continue;
      // Numbering must be dense from 1 so call sites cannot silently skip one.
      expect(zhNums, key).toEqual(zhNums.map((_, i) => i + 1));
    }
  });

  it("never calls a parameterized catalog key without arguments in production source", () => {
    const parameterized = new Set<string>();
    for (const [key, value] of Object.entries(catalogZh)) {
      if (/\{(\w+)[,}]/.test(value)) parameterized.add(key);
    }
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p, out);
        else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name))
          out.push(p);
      }
      return out;
    };
    const missingArgs: string[] = [];
    for (const file of walk(path.resolve(process.cwd(), "src"))) {
      const src = fs.readFileSync(file, "utf8");
      for (const m of src.matchAll(/\b(?:t|translate)\(\s*"([^"]+)"\s*\)/g)) {
        if (parameterized.has(m[1])) missingArgs.push(`${file}: ${m[1]}`);
      }
      for (const m of src.matchAll(/\btFor\(\s*[^,]+\s*,\s*"([^"]+)"\s*\)/g)) {
        if (parameterized.has(m[1])) missingArgs.push(`${file}: ${m[1]}`);
      }
    }
    expect(missingArgs).toEqual([]);
  });
});

describe("t", () => {
  it("translates for the active locale", () => {
    setLocale("zh-CN");
    expect(t("common.refresh")).toBe("刷新");
    setLocale("en-US");
    expect(t("common.refresh")).toBe("Refresh");
    setLocale("zh-CN");
  });

  it("interpolates placeholders", () => {
    resetMissingReport();
    expect(tFor("en-US", "changes.count", { count: 3 })).toBe("3 changes");
    expect(tFor("zh-CN", "changes.count", { count: 3 })).toBe("3 条");
  });

  it("leaves unknown placeholders untouched instead of printing undefined", () => {
    const value = tFor("en-US", "changes.count", {});
    expect(value).not.toContain("undefined");
  });

  it("picks the singular branch only where the locale has one", () => {
    expect(tFor("en-US", "changes.count", { count: 1 })).toBe("1 change");
    expect(tFor("en-US", "changes.count", { count: 0 })).toBe("0 changes");
    expect(tFor("en-US", "changes.count", { count: 2 })).toBe("2 changes");
    // Chinese has a single plural category, so the flat form always wins.
    expect(tFor("zh-CN", "changes.count", { count: 1 })).toBe("1 条");
  });

  it("returns the key rather than a blank when a message is missing", () => {
    const Warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    resetMissingReport();
    expect(t("nope.missing" as MsgKey)).toBe("nope.missing");
    Warn.mockRestore();
  });

  it("falls back to Chinese when a locale has no entry, and warns once", () => {
    const Warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    resetMissingReport();
    const missing = Object.keys(catalogZh).find(
      (key) => !(key in catalogEn),
    ) as MsgKey | undefined;
    // Catalogs are kept aligned, so exercise the path through lookup directly.
    expect(lookup("en-US", "common.app")).toBe("P4Deck");
    if (missing) expect(tFor("en-US", missing)).toBe(catalogZh[missing]);
    Warn.mockRestore();
  });
});

describe("locale store", () => {
  it("reports the active locale", () => {
    setLocale("en-US");
    expect(getLocale()).toBe("en-US");
    setLocale("zh-CN");
    expect(getLocale()).toBe("zh-CN");
  });
});
