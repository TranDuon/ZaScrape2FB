import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/db/mongoClient.js", () => ({ getDb: () => ({}) }));
vi.mock("../../src/utils/logger.js", () => {
    const noop = () => undefined;
    return { childLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }) };
});

const { backupsToDelete } = await import("../../src/maintenance/dbBackup.js");

describe("backupsToDelete", () => {
    it("giữ N bản MỚI nhất theo tên (tên là mốc thời gian ISO), xoá phần còn lại", () => {
        const names = ["2026-11-28T09-00-00", "2026-12-01T09-00-00", "2026-11-30T09-00-00", "2026-11-29T09-00-00"];
        expect(backupsToDelete(names, 2)).toEqual(["2026-11-29T09-00-00", "2026-11-28T09-00-00"]);
    });

    it("ít hơn N bản thì không xoá gì", () => {
        expect(backupsToDelete(["2026-12-01T09-00-00"], 7)).toEqual([]);
    });
});
