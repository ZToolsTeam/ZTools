import { getLocale } from "@ztools/declarative-ui";
import { ZH_YMD_REGEX_PREFIX } from "./world-clock.zh-data.js";
/**
 * ZTools 时间戳助手核心转换逻辑 (纯函数)
 */
const LOGIC_STRINGS = {
    "zh-CN": {
        justNow: "刚刚",
        nowJustNow: "现在 (刚刚)",
        weekdays: ["周日", "周一", "周二", "周三", "周四", "周五", "周六"],
        secFuture: (n) => `${n} 秒后`,
        secPast: (n) => `${n} 秒前`,
        minFuture: (n) => `${n} 分钟后`,
        minPast: (n) => `${n} 分钟前`,
        hourFuture: (n) => `${n} 小时后`,
        hourPast: (n) => `${n} 小时前`,
        dayFuture: (n) => `${n} 天后`,
        dayPast: (n) => `${n} 天前`,
        monthFuture: (n) => `${n} 个月后`,
        monthPast: (n) => `${n} 个月前`,
        yearFuture: (n) => `${n} 年后`,
        yearPast: (n) => `${n} 年前`,
        errOverflow: "时间戳数值超出安全表示范围",
        errInvalidDate: (text) => `「${text}」不是一个存在的日期或时间`,
        errUnparseable: (text) => `无法解析的时间内容: "${text}"，支持 10/13/16/19 位时间戳、标准日期（ISO 8601 / RFC 2822）或偏移算式（如 now + 7d）`,
        errYearRange: (year) => `年份超出合理范围 (${year})，请检查时间戳位数是否混淆`
    },
    "en-US": {
        justNow: "Just now",
        nowJustNow: "Now (Just now)",
        weekdays: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
        secFuture: (n) => `in ${n}s`,
        secPast: (n) => `${n}s ago`,
        minFuture: (n) => `in ${n}m`,
        minPast: (n) => `${n}m ago`,
        hourFuture: (n) => `in ${n}h`,
        hourPast: (n) => `${n}h ago`,
        dayFuture: (n) => `in ${n}d`,
        dayPast: (n) => `${n}d ago`,
        monthFuture: (n) => `in ${n}mo`,
        monthPast: (n) => `${n}mo ago`,
        yearFuture: (n) => `in ${n}y`,
        yearPast: (n) => `${n}y ago`,
        errOverflow: "Timestamp value exceeds safe numeric range",
        errInvalidDate: (text) => `"${text}" is not a valid calendar date or time`,
        errUnparseable: (text) => `Unable to parse "${text}". Supports 10/13/16/19-digit Unix timestamps, standard dates (ISO 8601 / RFC 2822), or offsets (e.g. now + 7d)`,
        errYearRange: (year) => `Year (${year}) is out of supported range (1970-2200); check timestamp digit precision`
    }
};
function currentStrings() {
    const loc = getLocale();
    return LOGIC_STRINGS[loc] ?? LOGIC_STRINGS["en-US"];
}
function pad(n) {
    return n < 10 ? "0" + n : String(n);
}
export function formatDateTime(d) {
    const y = d.getFullYear();
    const m = pad(d.getMonth() + 1);
    const day = pad(d.getDate());
    const h = pad(d.getHours());
    const min = pad(d.getMinutes());
    const s = pad(d.getSeconds());
    return `${y}-${m}-${day} ${h}:${min}:${s}`;
}
export function formatCompactDateTime(d) {
    const y = d.getFullYear();
    const m = pad(d.getMonth() + 1);
    const day = pad(d.getDate());
    const h = pad(d.getHours());
    const min = pad(d.getMinutes());
    const s = pad(d.getSeconds());
    return `${y}${m}${day}_${h}${min}${s}`;
}
export function formatBeijingTime(d) {
    // 只读 UTC 字段，避免本地 DST 偏移在加八小时后发生变化。
    return new Date(d.getTime() + 3600000 * 8).toISOString().slice(0, 19).replace("T", " ");
}
export function getRelativeTime(d, now = new Date()) {
    const s = currentStrings();
    const diffSec = Math.round((d.getTime() - now.getTime()) / 1000);
    const absSec = Math.abs(diffSec);
    const isFuture = diffSec > 0;
    if (absSec < 5)
        return s.justNow;
    if (absSec < 60)
        return isFuture ? s.secFuture(absSec) : s.secPast(absSec);
    const diffMin = Math.round(absSec / 60);
    if (diffMin < 60)
        return isFuture ? s.minFuture(diffMin) : s.minPast(diffMin);
    const diffHour = Math.round(diffMin / 60);
    if (diffHour < 24)
        return isFuture ? s.hourFuture(diffHour) : s.hourPast(diffHour);
    const diffDay = Math.round(diffHour / 24);
    if (diffDay < 30)
        return isFuture ? s.dayFuture(diffDay) : s.dayPast(diffDay);
    const diffMonth = Math.round(diffDay / 30);
    if (diffMonth < 12)
        return isFuture ? s.monthFuture(diffMonth) : s.monthPast(diffMonth);
    const diffYear = Math.round(diffDay / 365);
    return isFuture ? s.yearFuture(diffYear) : s.yearPast(diffYear);
}
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = "(?:mon|tue|wed|thu|fri|sat|sun)";
const MONTH_NAMES = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)";
const ZONE = "(z|utc|gmt|ut|[+-]\\d{2}:?\\d{2})";
// 年-月-日[ 时:分[:秒[.毫秒]]][时区]：- / . 年月日 分隔，日期与时间之间用空格或 T（ISO 8601）
const YMD_RE = new RegExp(ZH_YMD_REGEX_PREFIX + ZONE + "?$", "i");
// 美式 月/日/年[ 时:分[:秒]]
const US_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/;
// RFC 2822 / Date#toUTCString：[Tue, ]14 Nov 2023 22:13[:20] [GMT|+0800]
const RFC_RE = new RegExp("^(?:" + WEEKDAYS + ",?\\s+)?(\\d{1,2})\\s+" + MONTH_NAMES + "\\s+(\\d{4})\\s+(\\d{1,2}):(\\d{2})(?::(\\d{2}))?\\s*" + ZONE + "?$", "i");
// Date#toString：Tue Nov 14 2023 22:13:20 GMT+0800 (中国标准时间)
const JS_DATE_RE = new RegExp("^" + WEEKDAYS + "\\s+" + MONTH_NAMES + "\\s+(\\d{1,2})\\s+(\\d{4})\\s+(\\d{1,2}):(\\d{2}):(\\d{2})\\s+GMT([+-]\\d{4})(?:\\s+\\(.*\\))?$", "i");
function toInt(v) {
    return v ? parseInt(v, 10) : 0;
}
/** "Z"/"UTC"/"+08:00"/"-0500" → 偏移分钟；未写时区返回 null；格式合法但数值越界返回 NaN */
function parseOffset(zone) {
    if (!zone)
        return null;
    const z = zone.toLowerCase();
    if (z === "z" || z === "utc" || z === "gmt" || z === "ut")
        return 0;
    const m = z.match(/^([+-])(\d{2}):?(\d{2})$/);
    if (!m)
        return NaN;
    const h = parseInt(m[2], 10);
    const min = parseInt(m[3], 10);
    if (h > 23 || min > 59)
        return NaN;
    return (m[1] === "-" ? -1 : 1) * (h * 60 + min);
}
function fractionToMs(frac) {
    return frac ? parseInt((frac + "00").slice(0, 3), 10) : 0;
}
function withOffset(f, zone) {
    const off = parseOffset(zone);
    if (off !== null && isNaN(off))
        return { ...f, offsetMinutes: 0, badOffset: true };
    return { ...f, offsetMinutes: off };
}
/** 识别受支持的日期写法；不在白名单内返回 null */
function matchDateFields(text) {
    let m = text.match(YMD_RE);
    if (m) {
        return withOffset({
            year: toInt(m[1]), month: toInt(m[2]), day: toInt(m[3]),
            hour: toInt(m[4]), minute: toInt(m[5]), second: toInt(m[6]), millisecond: fractionToMs(m[7])
        }, m[8]);
    }
    m = text.match(US_RE);
    if (m) {
        return {
            year: toInt(m[3]), month: toInt(m[1]), day: toInt(m[2]),
            hour: toInt(m[4]), minute: toInt(m[5]), second: toInt(m[6]), millisecond: 0, offsetMinutes: null
        };
    }
    m = text.match(RFC_RE);
    if (m) {
        return withOffset({
            year: toInt(m[3]), month: MONTHS.indexOf(m[2].toLowerCase()) + 1, day: toInt(m[1]),
            hour: toInt(m[4]), minute: toInt(m[5]), second: toInt(m[6]), millisecond: 0
        }, m[7]);
    }
    m = text.match(JS_DATE_RE);
    if (m) {
        return withOffset({
            year: toInt(m[3]), month: MONTHS.indexOf(m[1].toLowerCase()) + 1, day: toInt(m[2]),
            hour: toInt(m[4]), minute: toInt(m[5]), second: toInt(m[6]), millisecond: 0
        }, m[7]);
    }
    return null;
}
/** 按字段构造日期；不存在的日期/时间（2 月 30 日、25 点、夏令时跳过的时刻）返回 null，不顺延 */
function buildExactDate(f) {
    if (f.badOffset)
        return null;
    if (f.offsetMinutes === null) {
        const local = new Date(f.year, f.month - 1, f.day, f.hour, f.minute, f.second, f.millisecond);
        const exact = local.getFullYear() === f.year && local.getMonth() === f.month - 1 && local.getDate() === f.day &&
            local.getHours() === f.hour && local.getMinutes() === f.minute && local.getSeconds() === f.second;
        return exact ? local : null;
    }
    const wall = new Date(Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second, f.millisecond));
    const exact = wall.getUTCFullYear() === f.year && wall.getUTCMonth() === f.month - 1 && wall.getUTCDate() === f.day &&
        wall.getUTCHours() === f.hour && wall.getUTCMinutes() === f.minute && wall.getUTCSeconds() === f.second;
    return exact ? new Date(wall.getTime() - f.offsetMinutes * 60000) : null;
}
/**
 * 解析纯数字 Unix 时间戳，按位数自动识别秒 (<=11位) / 毫秒 (12-14位) / 微秒 (15-16位) / 纳秒 (18-19位)。
 * 使用 BigInt 保证 16 位微秒与 19 位纳秒零精度丢失。
 */
function parseNumericTimestamp(text) {
    const s = currentStrings();
    const isNegative = text.startsWith("-");
    const digits = isNegative ? text.slice(1) : text;
    const digitCount = digits.length;
    // 17 位或 >=20 位不属于标准秒/毫秒/微秒/纳秒位数，直接拒绝
    if (digitCount === 17 || digitCount >= 20) {
        return { ok: false, error: s.errOverflow };
    }
    let big;
    try {
        big = BigInt(text);
    }
    catch {
        return { ok: false, error: s.errOverflow };
    }
    if (digitCount <= 11) {
        const msBig = big * 1000n;
        const ms = Number(msBig);
        if (!Number.isSafeInteger(ms))
            return { ok: false, error: s.errOverflow };
        return {
            ok: true,
            data: {
                date: new Date(ms),
                precision: "seconds",
                unixMicroseconds: (msBig * 1000n).toString(),
                unixNanoseconds: (msBig * 1000000n).toString()
            }
        };
    }
    if (digitCount <= 14) {
        const ms = Number(big);
        if (!Number.isSafeInteger(ms))
            return { ok: false, error: s.errOverflow };
        return {
            ok: true,
            data: {
                date: new Date(ms),
                precision: "milliseconds",
                unixMicroseconds: (big * 1000n).toString(),
                unixNanoseconds: (big * 1000000n).toString()
            }
        };
    }
    if (digitCount <= 16) {
        const msBig = big / 1000n;
        const ms = Number(msBig);
        if (!Number.isSafeInteger(ms))
            return { ok: false, error: s.errOverflow };
        return {
            ok: true,
            data: {
                date: new Date(ms),
                precision: "microseconds",
                unixMicroseconds: big.toString(),
                unixNanoseconds: (big * 1000n).toString()
            }
        };
    }
    // 18-19 digits: nanoseconds
    const msBig = big / 1000000n;
    const usBig = big / 1000n;
    const ms = Number(msBig);
    if (!Number.isSafeInteger(ms))
        return { ok: false, error: s.errOverflow };
    return {
        ok: true,
        data: {
            date: new Date(ms),
            precision: "nanoseconds",
            unixMicroseconds: usBig.toString(),
            unixNanoseconds: big.toString()
        }
    };
}
function normalizeOffsetUnit(raw) {
    const u = raw.toLowerCase();
    if (u === "ms" || u === "msec" || u === "millisecond" || u === "milliseconds")
        return "ms";
    if (u === "s" || u === "sec" || u === "secs" || u === "second" || u === "seconds")
        return "s";
    if (u === "m" || u === "min" || u === "mins" || u === "minute" || u === "minutes")
        return "m";
    if (u === "h" || u === "hr" || u === "hrs" || u === "hour" || u === "hours")
        return "h";
    if (u === "d" || u === "day" || u === "days")
        return "d";
    if (u === "w" || u === "wk" || u === "wks" || u === "week" || u === "weeks")
        return "w";
    if (u === "mo" || u === "mon" || u === "month" || u === "months")
        return "mo";
    if (u === "y" || u === "yr" || u === "yrs" || u === "year" || u === "years")
        return "y";
    return null;
}
/** 按日历月份安全加减月数（如 1 月 31 日 + 1mo → 2 月 28/29 日，不跨月溢出） */
function addCalendarMonths(base, deltaMonths) {
    const year = base.getFullYear();
    const month = base.getMonth() + deltaMonths;
    const day = base.getDate();
    const targetYear = year + Math.floor(month / 12);
    const targetMonth = ((month % 12) + 12) % 12;
    const maxDay = new Date(targetYear, targetMonth + 1, 0).getDate();
    return new Date(targetYear, targetMonth, Math.min(day, maxDay), base.getHours(), base.getMinutes(), base.getSeconds(), base.getMilliseconds());
}
function applyOffsetTokens(base, tokens) {
    let current = new Date(base.getTime());
    for (const token of tokens) {
        const signed = token.sign * token.amount;
        switch (token.unit) {
            case "ms":
                current = new Date(current.getTime() + signed);
                break;
            case "s":
                current = new Date(current.getTime() + signed * 1000);
                break;
            case "m":
                current = new Date(current.getTime() + signed * 60000);
                break;
            case "h":
                current = new Date(current.getTime() + signed * 3600000);
                break;
            case "d":
                current = new Date(current.getTime() + signed * 86400000);
                break;
            case "w":
                current = new Date(current.getTime() + signed * 7 * 86400000);
                break;
            case "mo":
                current = addCalendarMonths(current, signed);
                break;
            case "y":
                current = addCalendarMonths(current, signed * 12);
                break;
        }
    }
    return current;
}
const OFFSET_UNIT_PATTERN = "(?:milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|months?|mon|mo|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|years?|yrs?|y)";
const OFFSET_TERM_RE = new RegExp(`([+-])\\s*(\\d+)\\s*(${OFFSET_UNIT_PATTERN})`, "gi");
const OFFSET_TAIL_RE = new RegExp(`^\\s*(?:[+-]\\s*\\d+\\s*${OFFSET_UNIT_PATTERN}\\s*)+$`, "i");
function parseOffsetTerms(tail) {
    if (!OFFSET_TAIL_RE.test(tail))
        return null;
    const tokens = [];
    for (const match of tail.matchAll(OFFSET_TERM_RE)) {
        const amount = Number(match[2]);
        const unit = normalizeOffsetUnit(match[3]);
        if (!Number.isSafeInteger(amount) || !unit)
            return null;
        tokens.push({
            sign: match[1] === "-" ? -1 : 1,
            amount,
            unit
        });
    }
    return tokens.length > 0 ? tokens : null;
}
/**
 * 解析日期加减偏移算式：
 * - "now"
 * - "+7d" / "-3h" / "+1d -2h"
 * - "now + 7d" / "now - 3h" / "now + 1mo - 2d"
 * - "<时间戳或日期> + 7d" / "<时间戳或日期> - 3h"
 */
function parseOffsetExpression(text, referenceNow) {
    if (/^now$/i.test(text)) {
        return { date: new Date(referenceNow.getTime()), label: "now" };
    }
    // 1. 纯偏移简写：+7d / -3h / +1d -30m
    if (/^[+-]/.test(text)) {
        const tokens = parseOffsetTerms(text);
        if (!tokens)
            return null;
        return { date: applyOffsetTokens(referenceNow, tokens), label: text };
    }
    // 2. "now +/- ..."
    const nowMatch = text.match(/^now\s*([+-][\s\S]+)$/i);
    if (nowMatch) {
        const tokens = parseOffsetTerms(nowMatch[1]);
        if (!tokens)
            return null;
        return { date: applyOffsetTokens(referenceNow, tokens), label: text };
    }
    // 3. "<base> +/- <offset>"：从右向左寻找合法的偏移尾部，避免破坏日期中的 "-" 或时区偏移 "+08:00"
    const splitRegex = new RegExp(`\\s+([+-]\\s*\\d+\\s*${OFFSET_UNIT_PATTERN}(?:\\s*[+-]\\s*\\d+\\s*${OFFSET_UNIT_PATTERN})*)$`, "i");
    const splitMatch = text.match(splitRegex);
    if (!splitMatch || splitMatch.index === undefined)
        return null;
    const baseRaw = text.slice(0, splitMatch.index).trim();
    const tailRaw = splitMatch[1].trim();
    if (!baseRaw)
        return null;
    const tokens = parseOffsetTerms(tailRaw);
    if (!tokens)
        return null;
    const baseDate = parseBaseTimeOnly(baseRaw, referenceNow);
    if (!baseDate)
        return null;
    return { date: applyOffsetTokens(baseDate, tokens), label: text };
}
function parseBaseTimeOnly(baseText, referenceNow) {
    if (/^now$/i.test(baseText))
        return new Date(referenceNow.getTime());
    if (/^-?\d+$/.test(baseText)) {
        const numRes = parseNumericTimestamp(baseText);
        return numRes.ok ? numRes.data.date : null;
    }
    const fields = matchDateFields(baseText);
    if (!fields)
        return null;
    return buildExactDate(fields);
}
function buildSuccessResult(date, referenceNow, precision, options) {
    const s = currentStrings();
    const ms = date.getTime();
    const msBig = BigInt(ms);
    return {
        valid: true,
        date,
        detectedPrecision: precision,
        expressionLabel: options?.expressionLabel,
        unixSeconds: Math.floor(ms / 1000),
        unixMilliseconds: ms,
        unixMicroseconds: options?.unixMicroseconds ?? (msBig * 1000n).toString(),
        unixNanoseconds: options?.unixNanoseconds ?? (msBig * 1000000n).toString(),
        localDateTime: formatDateTime(date),
        beijingDateTime: formatBeijingTime(date),
        compactDateTime: formatCompactDateTime(date),
        utcIso: date.toISOString(),
        relativeTime: options?.isLive ? s.nowJustNow : getRelativeTime(date, referenceNow),
        dayOfWeek: s.weekdays[date.getDay()]
    };
}
/**
 * 解析用户输入的时间戳、日期字符串或偏移算式
 */
export function parseTimeInput(rawInput, referenceNow = new Date()) {
    const text = (rawInput || "").trim();
    const s = currentStrings();
    // 空输入默认当前时间
    if (!text) {
        return buildSuccessResult(referenceNow, referenceNow, "live", { isLive: true });
    }
    let date = null;
    let precision = "date";
    let unixMicroseconds;
    let unixNanoseconds;
    let expressionLabel;
    // 1. 纯数字时间戳判断（自动识别 10位秒 / 13位毫秒 / 16位微秒 / 19位纳秒）
    if (/^-?\d+$/.test(text)) {
        const parsedNum = parseNumericTimestamp(text);
        if (!parsedNum.ok) {
            return { valid: false, error: parsedNum.error };
        }
        date = parsedNum.data.date;
        precision = parsedNum.data.precision;
        unixMicroseconds = parsedNum.data.unixMicroseconds;
        unixNanoseconds = parsedNum.data.unixNanoseconds;
    }
    else {
        // 2. 先尝试严格白名单日期解析（避免干扰 ISO 8601 时区偏移如 +08:00）
        const fields = matchDateFields(text);
        if (fields) {
            date = buildExactDate(fields);
            if (!date) {
                return { valid: false, error: s.errInvalidDate(text) };
            }
            precision = "date";
        }
        else {
            // 3. 尝试日期加减偏移算式（如 now + 7d / now - 3h / +2h / 1700000000 + 30m）
            const expr = parseOffsetExpression(text, referenceNow);
            if (expr) {
                date = expr.date;
                precision = "expression";
                expressionLabel = expr.label;
            }
        }
    }
    if (!date || isNaN(date.getTime())) {
        return {
            valid: false,
            error: s.errUnparseable(text)
        };
    }
    // 边界保护：检查年份合理范围 (1970 ~ 2200)
    const fullYear = date.getUTCFullYear();
    if (fullYear < 1970 || fullYear > 2200) {
        return {
            valid: false,
            error: s.errYearRange(fullYear)
        };
    }
    return buildSuccessResult(date, referenceNow, precision, {
        unixMicroseconds,
        unixNanoseconds,
        expressionLabel
    });
}
