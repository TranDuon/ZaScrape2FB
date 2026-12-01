import { GoogleGenAI, type Schema } from "@google/genai";
import { env } from "../config/env.js";
import { backoffDelay, sleep } from "../utils/delay.js";
import { childLogger } from "../utils/logger.js";
import { callOpenAiCompat, ProviderHttpError, type OpenAiCompatConfig } from "./openAiCompatProvider.js";

const log = childLogger("llm:gemini");

const MAX_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;

/**
 * Model dự phòng. BẮT BUỘC khác model chính, vì hạn ngạch gói miễn phí tính theo
 * `PerProjectPerModel` — đổi model là có hạn ngạch ngày riêng, không dùng chung.
 *
 * Trước đây đặt là `gemini-2.0-flash-lite`, nhưng model đó đã bị Google gỡ (trả 404), nghĩa là
 * đường dự phòng thực chất chưa bao giờ dùng được. Kiểm chứng ngày 21/08/2026 bằng lệnh gọi thật:
 * 2.0-flash, 2.0-flash-lite, 2.5-flash, 2.5-flash-lite đều 404; 3.5-flash, 3.5-flash-lite,
 * 3.1-flash-lite còn sống. Xem mục "Gemini model availability" trong CLAUDE.md.
 */
const FALLBACK_MODEL = "gemini-3.5-flash-lite";

/** Sau bao nhiêu lần lỗi tạm thời liên tiếp thì chuyển sang lựa chọn kế tiếp (không tốn tiền hơn). */
const SWITCH_AFTER_TRANSIENT_COUNT = 2;

/** Lỗi tạm thời: quá tải, sự cố phía server, chạm trần theo phút — thử lại có ích. */
const RETRYABLE_STATUS = [429, 500, 502, 503, 504];

/**
 * Lỗi ở nhà cung cấp KHÔNG phải Gemini mà thử lại cùng bên là vô ích, nên bỏ sang bên kế tiếp:
 * 400/422 (schema không được chấp nhận, hoặc model trả sai schema), 404 (model không tồn tại),
 * 413 (request vượt trần token/phút — Groq gói miễn phí chỉ 8K, một lô trích xuất lớn là chạm).
 * Với Gemini thì giữ nguyên hành vi cũ: các lỗi đó là lỗi cấu hình, job hỏng ngay.
 */
const SKIP_PROVIDER_STATUS = [400, 404, 413, 422];

/**
 * Cặp (bên cung cấp, model) đã hết hạn ngạch NGÀY, kèm mốc được phép dùng lại. Khoá là
 * `bên:model` vì hạn ngạch tính theo từng project VÀ từng model: key miễn phí hết
 * `gemini-3.5-flash` không có nghĩa key trả phí cũng hết.
 *
 * Nằm ở cấp module (sống xuyên suốt tiến trình) để lần gọi sau không phí thêm một lượt nữa vào
 * cặp đã biết chắc là hết. Không có nó thì mỗi job lại ăn thêm một lần 429 + chuỗi backoff.
 */
const exhaustedUntil = new Map<string, number>();

/**
 * 429 vì hết hạn ngạch NGÀY hay chỉ vì chạm trần theo phút?
 *
 * Phân biệt được là quan trọng: chạm trần theo phút thì đợi vài giây là qua, còn hết hạn ngạch
 * ngày thì thử lại bao nhiêu lần cũng vô ích cho tới nửa đêm — mà chuỗi backoff vẫn tốn tới cả
 * phút mỗi job rồi cuối cùng vẫn hỏng. Google ghi rõ trong `quotaId`, ví dụ
 * `GenerateRequestsPerDayPerProjectPerModel-FreeTier`.
 */
function isDailyQuotaError(error: unknown): boolean {
    if (error instanceof ProviderHttpError) return error.dailyQuota;
    const message = error instanceof Error ? error.message : String(error);
    return /"quotaId"\s*:\s*"[^"]*PerDay[^"]*"/.test(message);
}

/**
 * 429 vì HẾT TIỀN trong tài khoản trả trước, không phải hết hạn ngạch.
 *
 * Đây là loại 429 thứ ba, và là loại vô vọng nhất: hạn ngạch ngày thì sang model khác vẫn chạy
 * được (mỗi model một hạn mức riêng), còn hết credit thì cả dự án dừng — đổi model không giúp
 * gì, chờ tới nửa đêm cũng không giúp gì, chỉ nạp tiền mới xong. Nếu không nhận ra loại này,
 * mã cũ coi nó là 429 tạm thời rồi đốt 5 lượt backoff trên model chính, đổi sang model dự
 * phòng, đốt tiếp 5 lượt nữa — mất khoảng hai phút mỗi job để đi tới đúng kết luận ban đầu.
 * Google không đặt `quotaId` cho lỗi này nên phải nhận dạng bằng chính câu thông báo.
 */
function isCreditsDepletedError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /credits are depleted/i.test(message);
}

/**
 * Mốc hạn ngạch ngày được cấp lại: nửa đêm theo giờ Thái Bình Dương (Google reset theo mốc này),
 * không phải nửa đêm giờ Việt Nam.
 */
function nextQuotaResetMs(): number {
    const now = new Date();
    const pacificNow = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
    const pacificMidnight = new Date(pacificNow);
    pacificMidnight.setHours(24, 0, 0, 0);
    return now.getTime() + (pacificMidnight.getTime() - pacificNow.getTime());
}

/** Nửa đêm UTC kế tiếp — mốc Cloudflare cấp lại 10.000 neuron miễn phí mỗi ngày (7h sáng giờ VN). */
function nextUtcMidnightMs(): number {
    const now = new Date();
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}

/** Tác vụ gọi LLM. `ALT_LLM_TASKS` quyết định tác vụ nào được phép rơi sang Groq/Cloudflare. */
export type LlmTask = "extract" | "compose";

/**
 * Sự kiện để bên ngoài theo dõi chi tiêu LLM (`llm/llmUsage.ts`: cộng dồn vào daily_metrics và báo
 * Telegram khi một bên hết hạn mức). Phát qua một "sink" do `index.ts` gắn vào, thay vì import thẳng
 * MongoDB/Telegram ở đây: test và `npm run check:llm` (chỉ đọc) không gắn sink nên không ghi gì.
 */
export type LlmEvent =
    | {
          type: "usage";
          provider: LlmProviderId;
          model: string;
          task: LlmTask;
          /** Số tin/phòng trong lô của lần gọi này — "token đó làm được gì". */
          items: number;
          usage: GenerateJsonResult["usage"];
      }
    | {
          type: "exhausted";
          provider: LlmProviderId;
          model: string;
          /** daily = hết hạn mức ngày; credits = hết tiền trả trước; key = key hỏng/bị thu hồi. */
          reason: "daily" | "credits" | "key";
          /** Mốc dùng lại được; null = không tự hồi (hết credit — phải nạp tiền). */
          resetAt: Date | null;
          /** Bên sẽ gánh tiếp; null = không còn bên nào, job sẽ hỏng và thử lại sau. */
          next: { provider: LlmProviderId; model: string } | null;
      };

let eventSink: ((event: LlmEvent) => void) | null = null;

export function setLlmEventSink(sink: ((event: LlmEvent) => void) | null): void {
    eventSink = sink;
}

/** Sink lỗi thì chỉ ghi log — theo dõi chi tiêu không bao giờ được làm hỏng một lần gọi LLM. */
function emit(event: LlmEvent): void {
    try {
        eventSink?.(event);
    } catch (error) {
        log.warn({ err: error, event: event.type }, "Sink sự kiện LLM lỗi");
    }
}

interface InvokeRequest {
    systemInstruction: string;
    parts: ContentPart[];
    responseSchema: Schema;
    temperature: number;
}

interface InvokeResult {
    raw: string;
    usage: GenerateJsonResult["usage"];
}

/**
 * Một nơi có thể gửi request. Thứ tự trong `getProviders()` là thứ tự ưu tiên:
 *
 *   gemini-free → groq → cloudflare → gemini-paid
 *
 * Mọi bên MIỄN PHÍ được dùng hết trước khi tốn đồng nào. Gemini miễn phí đứng đầu vì chất lượng
 * tiếng Việt tốt nhất và đã được kiểm chứng với prompt hiện tại; Groq/Cloudflare là bên khác
 * công ty, mỗi bên một tài khoản miễn phí — hợp lệ, không phải lách hạn ngạch của cùng một bên.
 */
interface Provider {
    id: "gemini-free" | "groq" | "cloudflare" | "gemini-paid";
    paid: boolean;
    /** Có đọc được ảnh đính kèm không. Không đọc được thì request có ảnh bỏ qua bên này. */
    vision: boolean;
    /** true = Gemini (dùng model theo tác vụ + model dự phòng); false = bên khác, một model cố định. */
    gemini: boolean;
    models(primaryModel: string): string[];
    invoke(model: string, request: InvokeRequest): Promise<InvokeResult>;
    quotaResetMs(): number;
}

function geminiProvider(id: "gemini-free" | "gemini-paid", apiKey: string): Provider {
    const client = new GoogleGenAI({ apiKey });
    return {
        id,
        paid: id === "gemini-paid",
        vision: true,
        gemini: true,
        models: (primary) => (primary === FALLBACK_MODEL ? [primary] : [primary, FALLBACK_MODEL]),
        quotaResetMs: nextQuotaResetMs,
        async invoke(model, request) {
            const response = await client.models.generateContent({
                model,
                contents: [{ role: "user", parts: request.parts }],
                config: {
                    systemInstruction: request.systemInstruction,
                    responseMimeType: "application/json",
                    responseSchema: request.responseSchema,
                    temperature: request.temperature,
                },
            });

            const raw = response.text;
            if (!raw || raw.trim().length === 0) {
                // Thường do model bị chặn bởi bộ lọc an toàn hoặc cụt output.
                throw new Error("Gemini trả về nội dung rỗng");
            }
            return {
                raw,
                usage: {
                    input_tokens: response.usageMetadata?.promptTokenCount ?? null,
                    output_tokens: response.usageMetadata?.candidatesTokenCount ?? null,
                    thinking_tokens: response.usageMetadata?.thoughtsTokenCount ?? null,
                },
            };
        },
    };
}

function openAiCompatProvider(id: "groq" | "cloudflare", config: OpenAiCompatConfig): Provider {
    return {
        id,
        paid: false,
        vision: false,
        gemini: false,
        models: () => [config.model],
        quotaResetMs: config.quotaResetMs,
        invoke: (_model, request) =>
            callOpenAiCompat(config, {
                systemInstruction: request.systemInstruction,
                // Request có ảnh không bao giờ tới đây (vision: false), nên chỉ còn phần chữ.
                text: request.parts.map((part) => ("text" in part ? part.text : "")).join("\n\n"),
                responseSchema: request.responseSchema,
                temperature: request.temperature,
            }),
    };
}

let providers: Provider[] | null = null;

function getProviders(): Provider[] {
    if (providers) return providers;
    const list: Provider[] = [];
    if (env.GEMINI_FREE_API_KEY.length > 0) list.push(geminiProvider("gemini-free", env.GEMINI_FREE_API_KEY));
    if (env.GROQ_API_KEY.length > 0) {
        list.push(
            openAiCompatProvider("groq", {
                id: "groq",
                baseUrl: "https://api.groq.com/openai/v1",
                apiKey: env.GROQ_API_KEY,
                model: env.GROQ_MODEL,
                strict: true,
                maxOutputTokens: null,
                // Groq thường gửi kèm retry-after; không có thì thử lại sau một giờ.
                quotaResetMs: () => Date.now() + 60 * 60_000,
            }),
        );
    }
    if (env.CLOUDFLARE_ACCOUNT_ID.length > 0 && env.CLOUDFLARE_API_TOKEN.length > 0) {
        list.push(
            openAiCompatProvider("cloudflare", {
                id: "cloudflare",
                baseUrl: `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/v1`,
                apiKey: env.CLOUDFLARE_API_TOKEN,
                model: env.CLOUDFLARE_MODEL,
                // Cloudflare chỉ có "JSON mode" không bảo đảm khớp schema — zod phía sau là chốt chặn.
                strict: false,
                // Mặc định của Workers AI chỉ 256 — cụt giữa JSON. Lô trích xuất 10 tin ra ~3.500
                // token; 8192 còn dư mà vẫn nằm trong cửa sổ 24K của llama-3.3-70b-fp8-fast.
                maxOutputTokens: 8192,
                quotaResetMs: nextUtcMidnightMs,
            }),
        );
    }
    if (env.GEMINI_API_KEY.length > 0) list.push(geminiProvider("gemini-paid", env.GEMINI_API_KEY));
    if (list.length === 0) {
        throw new Error("Chưa cấu hình nhà cung cấp LLM nào (GEMINI_FREE_API_KEY / GROQ_API_KEY / ... / GEMINI_API_KEY)");
    }
    providers = list;
    return list;
}

/** Có ít nhất một nhà cung cấp LLM được cấu hình (tên giữ nguyên để không phải đổi nơi gọi). */
export function isGeminiConfigured(): boolean {
    return (
        env.GEMINI_FREE_API_KEY.length > 0 ||
        env.GEMINI_API_KEY.length > 0 ||
        env.GROQ_API_KEY.length > 0 ||
        (env.CLOUDFLARE_ACCOUNT_ID.length > 0 && env.CLOUDFLARE_API_TOKEN.length > 0)
    );
}

/** Một lựa chọn để gọi: bên nào, model nào. */
interface Candidate {
    provider: Provider;
    model: string;
}

function candidateId(candidate: Candidate): string {
    return `${candidate.provider.id}:${candidate.model}`;
}

function markExhausted(candidate: Candidate, until: number): void {
    exhaustedUntil.set(candidateId(candidate), until);
    log.error(
        {
            provider: candidate.provider.id,
            model: candidate.model,
            reset_at: new Date(until).toLocaleString("vi-VN", { timeZone: env.TZ }),
        },
        "Model đã HẾT HẠN NGẠCH NGÀY ở bên này — chuyển sang lựa chọn kế tiếp cho tới khi được cấp lại",
    );
}

function isExhausted(candidate: Candidate): boolean {
    const id = candidateId(candidate);
    const until = exhaustedUntil.get(id);
    if (until === undefined) return false;
    if (Date.now() >= until) {
        exhaustedUntil.delete(id);
        return false;
    }
    return true;
}

export type LlmProviderId = Provider["id"];

/** Các bên đã cấu hình, theo đúng thứ tự ưu tiên — cho `npm run check:llm`. */
export function configuredProviders(): LlmProviderId[] {
    return getProviders().map((provider) => provider.id);
}

/**
 * CHỈ dùng cho `npm run check:llm`: ép mọi lời gọi đi đúng MỘT bên (bỏ qua `ALT_LLM_TASKS`,
 * không chuyển bên), để thấy từng bên tự nó có chạy được với prompt + schema thật không. `null`
 * trả về hành vi bình thường. Agent không bao giờ gọi hàm này.
 */
let probeOnly: LlmProviderId | null = null;
export function restrictToProviderForProbe(id: LlmProviderId | null): void {
    probeOnly = id;
}

/**
 * Mọi cặp (bên, model) theo thứ tự thử. Bên không phải Gemini chỉ góp mặt khi tác vụ nằm trong
 * `ALT_LLM_TASKS` và request không kèm ảnh (Groq/Cloudflare ở đây không đọc ảnh).
 */
function buildCandidates(primaryModel: string, task: LlmTask, hasImages: boolean): Candidate[] {
    return getProviders()
        .filter((provider) =>
            probeOnly !== null
                ? provider.id === probeOnly
                : provider.gemini || (env.ALT_LLM_TASKS.includes(task) && (provider.vision || !hasImages)),
        )
        .flatMap((provider) => provider.models(primaryModel).map((model) => ({ provider, model })));
}

function candidateAt(candidates: Candidate[], index: number): Candidate {
    const candidate = candidates[index];
    if (!candidate) throw new Error(`Không có lựa chọn LLM ở vị trí ${index}`);
    return candidate;
}

/** Vị trí đầu tiên SAU `from` thoả `accept` và còn hạn ngạch, -1 nếu không có. */
function nextWhere(candidates: Candidate[], from: number, accept: (candidate: Candidate) => boolean): number {
    for (let i = from + 1; i < candidates.length; i++) {
        const candidate = candidateAt(candidates, i);
        if (accept(candidate) && !isExhausted(candidate)) return i;
    }
    return -1;
}

/**
 * Key sai, bị thu hồi, hoặc project không được phép dùng model — lỗi nằm ở KEY, không ở request.
 * Với bên miễn phí thì đây là lý do để rơi sang bên kế tiếp thay vì làm hỏng job.
 */
function isKeyUnusableError(status: number | null, error: unknown): boolean {
    if (status === 401 || status === 403) return true;
    const message = error instanceof Error ? error.message : String(error);
    return status === 400 && /API_KEY_INVALID|API key not valid|API key expired/i.test(message);
}

export interface ImagePart {
    mimeType: string;
    /** Dữ liệu ảnh đã mã hoá base64. */
    data: string;
}

/** Một mảnh nội dung gửi cho model: hoặc chữ, hoặc ảnh nhúng thẳng vào request. */
export type ContentPart = { text: string } | { inlineData: { mimeType: string; data: string } };

export interface GenerateJsonOptions {
    /** Model Gemini cho tác vụ này. Bên khác dùng model riêng của nó (GROQ_MODEL, CLOUDFLARE_MODEL). */
    model: string;
    /** Quyết định có được rơi sang Groq/Cloudflare hay không — xem `ALT_LLM_TASKS`. */
    task: LlmTask;
    /** Số tin/phòng trong lô, chỉ để thống kê "token làm được gì". Mặc định 1. */
    items?: number;
    systemInstruction: string;
    /** Prompt dạng đơn giản: một khối chữ, ảnh (nếu có) nối vào sau. */
    prompt?: string;
    images?: ImagePart[];
    /**
     * Prompt dạng xen kẽ, dùng khi thứ tự chữ/ảnh mang ý nghĩa — ví dụ gom nhiều tin vào một
     * lần gọi, ảnh của tin nào phải nằm ngay sau phần chữ của tin đó. Đặt `parts` thì
     * `prompt`/`images` bị bỏ qua.
     */
    parts?: ContentPart[];
    responseSchema: Schema;
    /** Mặc định 0: cần kết quả ổn định, không cần sáng tạo khi trích xuất dữ liệu. */
    temperature?: number;
}

export interface GenerateJsonResult {
    raw: string;
    /**
     * `thinking_tokens` tách riêng vì `output_tokens` (candidatesTokenCount) KHÔNG gồm phần suy
     * nghĩ, trong khi Google vẫn tính tiền nó theo giá đầu ra. Đo ngày 19/10/2026 trên
     * gemini-3.5-flash: một câu trả lời 8 token kèm 344 token suy nghĩ — thiếu trường này thì log
     * chỉ thấy một phần nhỏ chi phí thật.
     */
    usage: { input_tokens: number | null; output_tokens: number | null; thinking_tokens: number | null };
    duration_ms: number;
    /** Bên đã thực sự trả lời — để log/DB biết bài nào do Groq viết, bài nào do Gemini. */
    provider: Provider["id"];
    /**
     * `bên:model`, ví dụ `gemini-free:gemini-3.5-flash`, `groq:openai/gpt-oss-120b`. Được ghi vào
     * `listings.extraction_meta.model` và `listings.composed_post.model`, nên có tiền tố bên để tra
     * được trong MongoDB tin nào đã tốn tiền (`gemini-paid:`). Bản ghi trước 19/10/2026 chỉ có tên model.
     */
    model_used: string;
}

function statusOf(error: unknown): number | null {
    if (typeof error !== "object" || error === null) return null;
    const candidate = error as { status?: unknown; code?: unknown };
    for (const value of [candidate.status, candidate.code]) {
        if (typeof value === "number") return value;
    }
    // SDK thường gói mã lỗi vào chuỗi message dạng "got status: 503 ...".
    const message = error instanceof Error ? error.message : "";
    const match = message.match(/\b(4\d{2}|5\d{2})\b/);
    return match ? Number(match[1]) : null;
}

/**
 * Gọi LLM và trả về chuỗi JSON thô — Gemini miễn phí trước, rồi Groq, Cloudflare, cuối cùng mới
 * Gemini trả phí (xem `Provider`).
 *
 * Việc kiểm tra nội dung JSON có đúng schema hay không thuộc về nơi gọi (zod),
 * hàm này chỉ lo phần mạng: thử lại khi lỗi tạm thời, chuyển bên khi một bên hết hạn ngạch hoặc
 * không phục vụ được request, dừng ngay khi lỗi cấu hình vì thử lại cũng vô ích.
 *
 * Mọi lần chuyển đều tiến về PHÍA SAU trong danh sách, nên vòng lặp luôn dừng: tối đa
 * (số lựa chọn × MAX_ATTEMPTS) lần gọi.
 */
export async function generateJson(options: GenerateJsonOptions): Promise<GenerateJsonResult> {
    const parts: ContentPart[] = options.parts ?? [
        { text: options.prompt ?? "" },
        ...(options.images ?? []).map((image) => ({
            inlineData: { mimeType: image.mimeType, data: image.data },
        })),
    ];

    if (parts.length === 0) throw new Error("generateJson cần ít nhất một phần nội dung (prompt hoặc parts)");

    const hasImages = parts.some((part) => "inlineData" in part);
    const candidates = buildCandidates(options.model, options.task, hasImages);
    const request: InvokeRequest = {
        systemInstruction: options.systemInstruction,
        parts,
        responseSchema: options.responseSchema,
        temperature: options.temperature ?? 0,
    };

    // Cặp nào đã hết hạn ngạch ngày từ lần gọi trước thì bỏ qua luôn, khỏi phí thêm một lượt để
    // nhận lại đúng lỗi 429 đó.
    let current = nextWhere(candidates, -1, () => true);
    if (current === -1) {
        throw new Error("Mọi nhà cung cấp và model đều đang hết hạn ngạch ngày — chờ tới mốc cấp lại");
    }

    let lastError: unknown = null;
    let attemptsHere = 0;
    let consecutiveTransient = 0;

    /** Chuyển sang lựa chọn `next`; trả false nếu không còn gì để chuyển. */
    const switchTo = (next: number, reason: string): boolean => {
        if (next === -1) return false;
        const from = candidateAt(candidates, current);
        const to = candidateAt(candidates, next);
        log.warn(
            { from: from.provider.id, from_model: from.model, to: to.provider.id, to_model: to.model },
            reason,
        );
        current = next;
        attemptsHere = 0;
        consecutiveTransient = 0;
        return true;
    };

    /** Báo ra ngoài rằng một BÊN (không chỉ một model của nó) đã không dùng được nữa. */
    const reportExhausted = (
        candidate: Candidate,
        reason: "daily" | "credits" | "key",
        resetAt: number | null,
        next: number,
    ): void => {
        const nextCandidate = next === -1 ? null : candidateAt(candidates, next);
        emit({
            type: "exhausted",
            provider: candidate.provider.id,
            model: candidate.model,
            reason,
            resetAt: resetAt === null ? null : new Date(resetAt),
            next: nextCandidate ? { provider: nextCandidate.provider.id, model: nextCandidate.model } : null,
        });
    };

    for (;;) {
        const startedAt = Date.now();
        const candidate = candidateAt(candidates, current);
        const { provider, model } = candidate;

        try {
            const result = await provider.invoke(model, request);

            if (current !== 0) {
                log.info({ provider: provider.id, model_used: model }, "Thành công với lựa chọn dự phòng");
            }

            emit({ type: "usage", provider: provider.id, model, task: options.task, items: options.items ?? 1, usage: result.usage });

            return {
                ...result,
                duration_ms: Date.now() - startedAt,
                provider: provider.id,
                model_used: `${provider.id}:${model}`,
            };
        } catch (error) {
            lastError = error;
            const status = statusOf(error);

            // Hết credit: thử lại hay đổi model trên cùng key đều vô ích (credit tính cho cả
            // project). Chỉ còn đường sang bên KHÁC, nếu có; không thì dừng ngay để job hỏng nhanh
            // và người dùng thấy đúng nguyên nhân, thay vì chờ hai phút backoff vô nghĩa.
            if (status === 429 && isCreditsDepletedError(error)) {
                log.error(
                    { provider: provider.id, model },
                    "Tài khoản Gemini đã HẾT CREDIT trả trước — nạp thêm tại https://ai.studio/projects. " +
                        "Đổi model hay thử lại trên key này đều không giải quyết được.",
                );
                const next = nextWhere(candidates, current, (c) => c.provider !== provider);
                reportExhausted(candidate, "credits", null, next);
                if (switchTo(next, "Chuyển bên vì hết credit")) continue;
                break;
            }

            // Hết hạn ngạch NGÀY: thử lại cùng cặp là vô ích tới tận mốc cấp lại. Ghi nhận rồi
            // chuyển ngay sang lựa chọn kế tiếp — model dự phòng cùng bên trước, rồi tới bên sau.
            if (status === 429 && isDailyQuotaError(error)) {
                const retryAfter = error instanceof ProviderHttpError ? error.retryAfterMs : null;
                const until = retryAfter !== null ? Date.now() + retryAfter : provider.quotaResetMs();
                markExhausted(candidate, until);
                const next = nextWhere(candidates, current, () => true);
                // Chỉ báo khi CẢ BÊN cạn (mọi model của nó), không phải từng model: Gemini miễn phí
                // hết flash nhưng còn flash-lite thì vẫn là miễn phí, chưa có gì đáng báo.
                if (candidates.every((c) => c.provider !== provider || isExhausted(c))) {
                    reportExhausted(candidate, "daily", until, next);
                }
                const reason =
                    next !== -1 && candidateAt(candidates, next).provider !== provider
                        ? `${provider.id} đã hết hạn ngạch ngày ở mọi model — chuyển sang ${candidateAt(candidates, next).provider.id}`
                        : "Model hết hạn ngạch ngày, chuyển sang model dự phòng";
                if (switchTo(next, reason)) continue;

                log.error({ model }, "Mọi nhà cung cấp và model đều hết hạn ngạch ngày — không còn đường nào để thử");
                break;
            }

            const otherProvider = nextWhere(candidates, current, (c) => c.provider !== provider);

            // Key hỏng (sai, bị thu hồi, không có quyền): tạm bỏ cả bên này tới mốc cấp lại rồi
            // sang bên kế tiếp. Không còn bên nào sau nó thì để nhánh bên dưới báo lỗi như cũ.
            if (isKeyUnusableError(status, error) && otherProvider !== -1) {
                log.error({ err: error, status, provider: provider.id }, "API key không dùng được — tạm bỏ bên này");
                const until = provider.quotaResetMs();
                for (const c of candidates) if (c.provider === provider) exhaustedUntil.set(candidateId(c), until);
                reportExhausted(candidate, "key", until, otherProvider);
                switchTo(otherProvider, "Chuyển sang bên kế tiếp vì key hiện tại không dùng được");
                continue;
            }

            // Bên không phải Gemini không phục vụ được ĐÚNG request này (schema bị từ chối, trả sai
            // schema, request quá lớn): không đánh dấu hết hạn ngạch — request sau nhỏ hơn có thể
            // vẫn qua — chỉ chuyển bên cho lần này.
            if (!provider.gemini && status !== null && SKIP_PROVIDER_STATUS.includes(status) && otherProvider !== -1) {
                log.warn({ err: error, status, provider: provider.id }, "Bên này không xử lý được request, chuyển bên kế tiếp");
                switchTo(otherProvider, "Chuyển bên vì request không phù hợp");
                continue;
            }

            const retryable = status === null || RETRYABLE_STATUS.includes(status);
            attemptsHere++;

            if (!retryable) {
                log.error({ err: error, status, attempt: attemptsHere, provider: provider.id, model }, "Gọi LLM thất bại");
                break;
            }

            // Lỗi tạm thời lặp lại → sang model khác CÙNG BÊN, hoặc một bên MIỄN PHÍ phía sau.
            // Không bao giờ nhảy sang bên trả phí vì quá tải: đó là sự cố tạm thời, không phải
            // hết hạn ngạch, và trả tiền cũng không làm model bớt quá tải.
            consecutiveTransient++;
            if (consecutiveTransient >= SWITCH_AFTER_TRANSIENT_COUNT) {
                const next = nextWhere(candidates, current, (c) => c.provider === provider || !c.provider.paid);
                if (switchTo(next, "Lỗi tạm thời lặp lại, chuyển sang lựa chọn kế tiếp không tốn tiền hơn")) continue;
            }

            if (attemptsHere >= MAX_ATTEMPTS) {
                log.error({ err: error, status, attempt: attemptsHere, provider: provider.id, model }, "Gọi LLM thất bại");
                break;
            }

            const retryAfter = error instanceof ProviderHttpError ? error.retryAfterMs : null;
            const delay =
                retryAfter !== null && retryAfter <= MAX_BACKOFF_MS
                    ? retryAfter
                    : backoffDelay(attemptsHere, BASE_BACKOFF_MS, MAX_BACKOFF_MS);
            log.warn(
                { status, attempt: attemptsHere, delay_ms: delay, provider: provider.id, model },
                "LLM lỗi tạm thời, sẽ thử lại",
            );
            await sleep(delay);
        }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
