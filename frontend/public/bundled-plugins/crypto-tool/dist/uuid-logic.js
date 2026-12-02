import { getLocale } from "@ztools/declarative-ui";
export const UUID_VERSIONS = ["v4", "v7", "v1", "ulid", "nanoid"];
export const UUID_FORMATS = ["standard", "uppercase", "no-dash", "no-dash-upper"];
export const MAX_UUID_BATCH_COUNT = 1000;
const MAX_ATTEMPTS_PER_UUID = 10;
const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const NANOID_ALPHABET = "_-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const DEFAULT_NANOID_SIZE = 21;
const GREGORIAN_OFFSET = 122192928000000000n;
const CROCKFORD_DECODE_MAP = (() => {
    const map = {};
    for (let i = 0; i < CROCKFORD_ALPHABET.length; i += 1) {
        const ch = CROCKFORD_ALPHABET[i];
        map[ch] = i;
        map[ch.toLowerCase()] = i;
    }
    return map;
})();
const UUID_ERRORS = {
    "zh-CN": {
        noSecureRandom: "当前环境不支持安全随机数",
        invalidCount: `数量必须是 1 到 ${MAX_UUID_BATCH_COUNT} 的整数`,
        unsupportedVersion: (v) => `不支持的 ID 类型: ${v}`,
        invalidTimestamp: "当前系统时间戳超出编码范围",
        invalidNanoIdSize: "NanoID 长度必须是 1 到 256 的整数",
        batchUniqueFailed: "批量生成 ID 唯一性校验失败"
    },
    "en-US": {
        noSecureRandom: "Secure random generation is not supported in this environment",
        invalidCount: `Count must be an integer between 1 and ${MAX_UUID_BATCH_COUNT}`,
        unsupportedVersion: (v) => `Unsupported ID type: ${v}`,
        invalidTimestamp: "Timestamp is out of range for encoding",
        invalidNanoIdSize: "NanoID size must be an integer between 1 and 256",
        batchUniqueFailed: "Failed to guarantee uniqueness in ID batch"
    }
};
function uuidErrors() {
    const locale = getLocale();
    return UUID_ERRORS[locale] ?? UUID_ERRORS["en-US"];
}
function randomBytes(length) {
    const cryptoApi = globalThis.crypto;
    if (!cryptoApi || typeof cryptoApi.getRandomValues !== "function") {
        throw new Error(uuidErrors().noSecureRandom);
    }
    const bytes = new Uint8Array(length);
    cryptoApi.getRandomValues(bytes);
    return bytes;
}
function bytesToHex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function formatHexAsUuid(hex) {
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
/** 生成标准小写 UUID v4（RFC 9562 随机） */
export function generateUuidV4() {
    const bytes = randomBytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return formatHexAsUuid(bytesToHex(bytes));
}
/** 生成标准小写 UUID v7（RFC 9562 Unix 毫秒时间有序） */
export function generateUuidV7(nowMs = Date.now()) {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || BigInt(nowMs) > 0xffffffffffffn) {
        throw new Error(uuidErrors().invalidTimestamp);
    }
    const bytes = randomBytes(16);
    let timestamp = BigInt(nowMs);
    for (let i = 5; i >= 0; i -= 1) {
        bytes[i] = Number(timestamp & 0xffn);
        timestamp >>= 8n;
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return formatHexAsUuid(bytesToHex(bytes));
}
/** 生成标准小写 UUID v1（RFC 9562 100ns Gregorian 纪元时间戳 + 随机组播节点） */
export function generateUuidV1(nowMs = Date.now()) {
    if (!Number.isSafeInteger(nowMs)) {
        throw new Error(uuidErrors().invalidTimestamp);
    }
    const randomFields = randomBytes(4);
    const subMs = BigInt(((randomFields[0] << 8) | randomFields[1]) % 10000);
    const timestamp = BigInt(nowMs) * 10000n + GREGORIAN_OFFSET + subMs;
    if (timestamp < 0n || timestamp >= 1n << 60n) {
        throw new Error(uuidErrors().invalidTimestamp);
    }
    const timeLow = Number(timestamp & 0xffffffffn);
    const timeMid = Number((timestamp >> 32n) & 0xffffn);
    const timeHi = Number((timestamp >> 48n) & 0x0fffn) | 0x1000;
    const clockSeq = (((randomFields[2] << 8) | randomFields[3]) & 0x3fff) | 0x8000;
    const node = randomBytes(6);
    node[0] = node[0] | 0x01;
    return [
        timeLow.toString(16).padStart(8, "0"),
        timeMid.toString(16).padStart(4, "0"),
        timeHi.toString(16).padStart(4, "0"),
        clockSeq.toString(16).padStart(4, "0"),
        bytesToHex(node)
    ].join("-");
}
/** 生成 26 位标准 ULID（48-bit Unix 毫秒时间戳 + 80-bit 安全随机，Crockford Base32） */
export function generateUlid(nowMs = Date.now()) {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || BigInt(nowMs) > 0xffffffffffffn) {
        throw new Error(uuidErrors().invalidTimestamp);
    }
    const timeChars = new Array(10);
    let ts = BigInt(nowMs);
    for (let i = 9; i >= 0; i -= 1) {
        timeChars[i] = CROCKFORD_ALPHABET[Number(ts & 31n)];
        ts >>= 5n;
    }
    // 80-bit 随机 = 10 字节 -> 16 个 5-bit Base32 字符
    const randBytes = randomBytes(10);
    let randBits = 0n;
    for (let i = 0; i < 10; i += 1) {
        randBits = (randBits << 8n) | BigInt(randBytes[i]);
    }
    const randChars = new Array(16);
    for (let i = 15; i >= 0; i -= 1) {
        randChars[i] = CROCKFORD_ALPHABET[Number(randBits & 31n)];
        randBits >>= 5n;
    }
    return timeChars.join("") + randChars.join("");
}
/** 生成 URL 安全 NanoID（默认 21 位，64 字符集，每字节低 6 位无模偏差） */
export function generateNanoId(size = DEFAULT_NANOID_SIZE) {
    if (!Number.isSafeInteger(size) || size < 1 || size > 256) {
        throw new Error(uuidErrors().invalidNanoIdSize);
    }
    const bytes = randomBytes(size);
    let out = "";
    for (let i = 0; i < size; i += 1) {
        out += NANOID_ALPHABET[bytes[i] & 63];
    }
    return out;
}
/** 将 ID 按指定格式输出（ULID 支持大小写，NanoID 保留区分大小写的原始值） */
export function formatUuid(id, format, version) {
    if (version === "nanoid") {
        return id;
    }
    if (version === "ulid") {
        return format === "no-dash" ? id.toLowerCase() : id.toUpperCase();
    }
    const raw = id.toLowerCase();
    switch (format) {
        case "standard":
            return raw;
        case "uppercase":
            return raw.toUpperCase();
        case "no-dash":
            return raw.replace(/-/g, "");
        case "no-dash-upper":
            return raw.replace(/-/g, "").toUpperCase();
        default:
            return raw;
    }
}
export function isUuidVersion(value) {
    return value === "v4" || value === "v7" || value === "v1" || value === "ulid" || value === "nanoid";
}
export function isUuidFormat(value) {
    return value === "standard" || value === "uppercase" || value === "no-dash" || value === "no-dash-upper";
}
/** 批量生成去重后的 UUID / ULID / NanoID */
export function generateUuidBatch(options = {}) {
    const errs = uuidErrors();
    const version = options.version ?? "v4";
    const format = options.format ?? (version === "ulid" ? "uppercase" : "standard");
    const rawCount = options.count ?? 5;
    let count;
    if (typeof rawCount === "string") {
        const trimmed = rawCount.trim();
        if (!/^\d+$/.test(trimmed))
            throw new Error(errs.invalidCount);
        count = Number(trimmed);
    }
    else {
        count = rawCount;
    }
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_UUID_BATCH_COUNT) {
        throw new Error(errs.invalidCount);
    }
    const generators = {
        v4: generateUuidV4,
        v7: generateUuidV7,
        v1: generateUuidV1,
        ulid: generateUlid,
        nanoid: generateNanoId
    };
    const gen = generators[version];
    if (!gen) {
        throw new Error(errs.unsupportedVersion(String(version)));
    }
    const results = [];
    const seen = new Set();
    const maxAttempts = count * MAX_ATTEMPTS_PER_UUID;
    let attempts = 0;
    while (results.length < count && attempts < maxAttempts) {
        attempts += 1;
        const raw = gen();
        if (seen.has(raw))
            continue;
        seen.add(raw);
        results.push(formatUuid(raw, format, version));
    }
    if (results.length !== count) {
        throw new Error(errs.batchUniqueFailed);
    }
    return results;
}
const UUID_DASHED_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_COMPACT_RE = /^[0-9a-f]{32}$/i;
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;
const NANOID_STANDARD_RE = /^[A-Za-z0-9_-]{21}$/;
function describeUuidVariant(variantNibble) {
    if ((variantNibble & 0x8) === 0)
        return "NCS (0xxx)";
    if ((variantNibble & 0xc) === 0x8)
        return "RFC 4122 / 9562 (10xx)";
    if ((variantNibble & 0xe) === 0xc)
        return "Microsoft (110x)";
    return "Future Reserved (111x)";
}
/** 自动识别并解析 UUID (v7/v4/v1 等)、ULID、NanoID；无法识别返回 null */
export function parseIdentifier(rawInput) {
    const trimmed = (rawInput ?? "").trim();
    if (!trimmed)
        return null;
    // 1. UUID (标准带连字符或 32 位无连字符)
    if (UUID_DASHED_RE.test(trimmed) || UUID_COMPACT_RE.test(trimmed)) {
        const hex = trimmed.replace(/-/g, "").toLowerCase();
        const canonical = formatHexAsUuid(hex);
        if (hex === "00000000000000000000000000000000") {
            return { kind: "uuid", label: "Nil UUID", canonical, version: "nil", variant: "Nil" };
        }
        if (hex === "ffffffffffffffffffffffffffffffff") {
            return { kind: "uuid", label: "Max UUID", canonical, version: "max", variant: "Max" };
        }
        const verNibble = parseInt(hex[12], 16);
        const varNibble = parseInt(hex[16], 16);
        const variant = describeUuidVariant(varNibble);
        if (verNibble === 7) {
            const ms = Number(BigInt("0x" + hex.slice(0, 12)));
            const date = new Date(ms);
            return {
                kind: "uuid",
                label: "UUID v7",
                canonical,
                version: "v7",
                variant,
                timestampMs: ms,
                timestampIso: Number.isNaN(date.getTime()) ? undefined : date.toISOString(),
                entropyBits: 74
            };
        }
        if (verNibble === 1) {
            const timeLow = BigInt("0x" + hex.slice(0, 8));
            const timeMid = BigInt("0x" + hex.slice(8, 12));
            const timeHi = BigInt("0x" + hex.slice(13, 16));
            const ticks = (timeHi << 48n) | (timeMid << 32n) | timeLow;
            const unixMsBig = (ticks - GREGORIAN_OFFSET) / 10000n;
            const ms = Number(unixMsBig);
            const date = new Date(ms);
            const nodeHex = hex.slice(20, 32).match(/.{2}/g)?.join(":") ?? hex.slice(20, 32);
            return {
                kind: "uuid",
                label: "UUID v1",
                canonical,
                version: "v1",
                variant,
                timestampMs: Number.isSafeInteger(ms) ? ms : undefined,
                timestampIso: Number.isNaN(date.getTime()) ? undefined : date.toISOString(),
                node: nodeHex
            };
        }
        if (verNibble === 4) {
            return {
                kind: "uuid",
                label: "UUID v4",
                canonical,
                version: "v4",
                variant,
                entropyBits: 122
            };
        }
        return {
            kind: "uuid",
            label: `UUID v${verNibble}`,
            canonical,
            version: `v${verNibble}`,
            variant
        };
    }
    // 2. ULID (26 位 Crockford Base32，首位 0-7 防止 48-bit 溢出)
    if (ULID_RE.test(trimmed)) {
        const upper = trimmed.toUpperCase();
        let ts = 0n;
        for (let i = 0; i < 10; i += 1) {
            const val = CROCKFORD_DECODE_MAP[upper[i]];
            if (val === undefined)
                return null;
            ts = (ts << 5n) | BigInt(val);
        }
        const ms = Number(ts);
        const date = new Date(ms);
        return {
            kind: "ulid",
            label: "ULID",
            canonical: upper,
            timestampMs: ms,
            timestampIso: Number.isNaN(date.getTime()) ? undefined : date.toISOString(),
            entropyBits: 80
        };
    }
    // 3. NanoID (标准 21 位 URL-safe 字符串，排除纯数字避免与数量输入冲突)
    if (NANOID_STANDARD_RE.test(trimmed) && !/^\d+$/.test(trimmed)) {
        return {
            kind: "nanoid",
            label: "NanoID (21 chars)",
            canonical: trimmed,
            entropyBits: 126
        };
    }
    return null;
}
