import { describe, expect, it } from "vitest";
import type { Message } from "zca-js";
import { DirectMessageAlert, describeMessage, type FirstContactStore } from "../../src/zalo/directMessageAlert.js";

function dm(msgType: string, content: unknown): Message {
    return { type: 0, threadId: "u1", isSelf: false, data: { msgType, content, uidFrom: "u1" } } as unknown as Message;
}

/** Kho giả trong bộ nhớ, cùng hợp đồng với kho MongoDB: claim true đúng một lần mỗi cuộc. */
function memoryStore(): FirstContactStore & { seen: Set<string> } {
    const seen = new Set<string>();
    return {
        seen,
        async claim(threadId) {
            if (seen.has(threadId)) return false;
            seen.add(threadId);
            return true;
        },
    };
}

function textDm(threadId: string, text: string): Message {
    return {
        type: 1,
        threadId,
        isSelf: false,
        data: { msgType: "webchat", content: text, uidFrom: threadId, dName: `Khách ${threadId}`, ts: "1764570000000" },
    } as unknown as Message;
}

describe("DirectMessageAlert — mỗi cuộc trò chuyện chỉ báo một lần", () => {
    it("báo tin đầu tiên, KHÔNG báo các tin sau của cùng người dù cách bao lâu", async () => {
        const sent: string[] = [];
        let counted = 0;
        const alert = new DirectMessageAlert((text) => void sent.push(text), memoryStore(), async () => {
            counted += 1;
        });

        await alert.handle(textDm("u1", "chào bạn"));
        await alert.handle(textDm("u1", "phòng còn không"));
        await alert.handle(textDm("u1", "giá bao nhiêu"));

        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain("chào bạn");
        expect(counted).toBe(1);
    });

    it("người khác thì vẫn báo", async () => {
        const sent: string[] = [];
        const alert = new DirectMessageAlert((text) => void sent.push(text), memoryStore(), async () => undefined);

        await alert.handle(textDm("u1", "a"));
        await alert.handle(textDm("u2", "b"));

        expect(sent).toHaveLength(2);
    });

    it("kho đã nhớ cuộc trò chuyện (agent khởi động lại) thì không báo", async () => {
        const sent: string[] = [];
        const store = memoryStore();
        store.seen.add("u1");
        const alert = new DirectMessageAlert((text) => void sent.push(text), store, async () => undefined);

        await alert.handle(textDm("u1", "em hỏi lại phòng"));

        expect(sent).toHaveLength(0);
    });
});

describe("describeMessage", () => {
    it("giữ nguyên tin chữ ngắn", () => {
        expect(describeMessage(dm("webchat", "Phòng còn không ạ"))).toBe("Phòng còn không ạ");
    });

    it("cắt tin chữ quá dài", () => {
        const text = describeMessage(dm("webchat", "a".repeat(500)));
        expect(text.length).toBe(300);
        expect(text.endsWith("…")).toBe(true);
    });

    it("gắn nhãn ảnh và sticker", () => {
        expect(describeMessage(dm("chat.photo", { href: "https://cdn/a.jpg", thumb: "" }))).toBe("[Ảnh]");
        expect(describeMessage(dm("chat.sticker", { id: 1 }))).toBe("[Sticker]");
        expect(describeMessage(dm("chat.voice", { href: "https://cdn/a.aac" }))).toBe("[Tin nhắn thoại]");
    });
});
