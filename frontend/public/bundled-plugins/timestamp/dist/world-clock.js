import { List, Form, ActionPanel, Action, Icon, Clipboard, LocalStorage, getLocale, showToast, Toast, useState, useEffect, useNavigation, useLocale } from "@ztools/declarative-ui";
import { parseTimeInput } from "./logic.js";
import { t } from "./i18n.js";
import { resolveErrorMessage } from "./error-i18n.js";
import { CITY_NAMES_ZH, WORLD_CITIES } from "./world-clock.zh-data.js";
const CITY_NAMES_EN = {
    "Asia/Shanghai": "Beijing / Shanghai", "Asia/Hong_Kong": "Hong Kong", "Asia/Tokyo": "Tokyo", "Asia/Seoul": "Seoul",
    "Asia/Singapore": "Singapore", "Asia/Kolkata": "New Delhi", "Asia/Dubai": "Dubai", "Europe/London": "London",
    "Europe/Paris": "Paris", "Europe/Berlin": "Berlin", "Europe/Moscow": "Moscow", "America/New_York": "New York",
    "America/Los_Angeles": "Los Angeles", "America/Chicago": "Chicago", "America/Toronto": "Toronto",
    "America/Sao_Paulo": "Sao Paulo", "Australia/Sydney": "Sydney", "Pacific/Auckland": "Auckland", "Africa/Cairo": "Cairo", "UTC": "UTC"
};
const CITY_NAMES_BY_LOCALE = {
    "zh-CN": CITY_NAMES_ZH,
    "en-US": CITY_NAMES_EN
};
const DEFAULT_FALLBACK_TIMEZONE = "Asia/Shanghai";
export const FAVORITES_STORAGE_KEY = "world-clock:favorites:v1";
// 按 IANA 时区索引城市库，避免每次渲染线性扫描
const CITIES_BY_ZONE = new Map();
for (const city of WORLD_CITIES) {
    const bucket = CITIES_BY_ZONE.get(city.tz);
    if (bucket)
        bucket.push(city);
    else
        CITIES_BY_ZONE.set(city.tz, [city]);
}
const formatters = new Map();
export function worldTime(date, zone) {
    const locale = getLocale();
    const cacheKey = `${locale}|${zone}`;
    let formatter = formatters.get(cacheKey);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat(locale, {
            timeZone: zone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23",
            numberingSystem: "latn"
        });
        formatters.set(cacheKey, formatter);
    }
    const parts = formatter.formatToParts(date);
    const value = (type) => parts.find(part => part.type === type)?.value || "";
    const hourStr = value("hour");
    const time = `${value("year")}-${value("month")}-${value("day")} ${hourStr}:${value("minute")}:${value("second")}`;
    const offsetMinutes = Math.round((Date.parse(time.replace(" ", "T") + "Z") - Math.floor(date.getTime() / 1000) * 1000) / 60000);
    return { time, offsetMinutes, hour: Number(hourStr) };
}
/** ascii=true 时用普通减号：复制出去的文本要能被其它程序当作时区偏移解析，U+2212 减号不行 */
export function zoneLabel(minutes, ascii = false) {
    const abs = Math.abs(minutes);
    return `${minutes < 0 ? (ascii ? "-" : "−") : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}
export function isValidTimeZone(zone) {
    if (!zone || typeof zone !== "string")
        return false;
    try {
        new Intl.DateTimeFormat("en", { timeZone: zone });
        return true;
    }
    catch (err) {
        return err === null;
    }
}
/** 自动检测本机系统时区；取不到或不是合法 IANA 时区时才降级到 Asia/Shanghai */
export function detectLocalTimeZone(fallback = DEFAULT_FALLBACK_TIMEZONE) {
    try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (tz && isValidTimeZone(tz)) {
            return tz;
        }
    }
    catch (err) {
        if (err !== undefined) {
            return fallback;
        }
    }
    return fallback;
}
/** 计算目标时区相对参考时区的自然日差（如 -1 / 0 / +1） */
export function getDayDiff(date, zone, referenceZone) {
    const toDayIndex = (z) => {
        const [y, m, d] = worldTime(date, z).time.slice(0, 10).split("-").map(Number);
        return Date.UTC(y, m - 1, d) / 86400000;
    };
    return toDayIndex(zone) - toDayIndex(referenceZone);
}
/** 将跨日差值格式化为本地化短标签（+1天 / -1天 / +1d / -1d；同日返回空串） */
export function formatDayDiffLabel(dayDiff) {
    if (!dayDiff)
        return "";
    const days = Math.abs(dayDiff);
    return dayDiff > 0 ? t("wcDayDiffPlus", { days }) : t("wcDayDiffMinus", { days });
}
/**
 * 判断当地小时数所属时段：
 * - 09:00–17:59: work (办公时段)
 * - 06:00–08:59 / 18:00–21:59: day (白天)
 * - 22:00–05:59: night (夜间)
 */
export function getTimePeriod(hour) {
    if (hour >= 9 && hour < 18)
        return "work";
    if ((hour >= 6 && hour < 9) || (hour >= 18 && hour < 22))
        return "day";
    return "night";
}
function getPeriodMeta(period) {
    if (period === "work") {
        return { label: t("wcPeriodWork"), tooltip: t("wcPeriodWorkTooltip") };
    }
    if (period === "day") {
        return { label: t("wcPeriodDay"), tooltip: t("wcPeriodDayTooltip") };
    }
    return { label: t("wcPeriodNight"), tooltip: t("wcPeriodNightTooltip") };
}
/**
 * 精准判断目标 IANA 时区在给定时刻是否处于夏令时 (DST)。
 * 同时兼容北半球（纽约/伦敦）与南半球（悉尼/奥克兰），无夏令时地区恒返回 false。
 */
export function isDaylightSavingTime(date, zone) {
    const year = date.getUTCFullYear();
    const janOffset = worldTime(new Date(Date.UTC(year, 0, 1, 12, 0, 0)), zone).offsetMinutes;
    const julOffset = worldTime(new Date(Date.UTC(year, 6, 1, 12, 0, 0)), zone).offsetMinutes;
    if (janOffset === julOffset)
        return false;
    const standardOffset = Math.min(janOffset, julOffset);
    return worldTime(date, zone).offsetMinutes > standardOffset;
}
function getZonedDateTimeParts(date, tz) {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
        numberingSystem: "latn"
    }).formatToParts(date);
    const get = (type) => Number(parts.find(part => part.type === type)?.value ?? Number.NaN);
    return {
        year: get("year"),
        month: get("month"),
        day: get("day"),
        hour: get("hour"),
        minute: get("minute"),
        second: get("second")
    };
}
/**
 * 将不带偏移量的当地日期时间（YYYY-MM-DDTHH:MM[:SS]）按指定 IANA 时区解释为绝对时间。
 * - 夏令时秋季回拨产生两个候选时确定性地取较早一次；
 * - 夏令时春季跳过不存在的无效时段（如 America/New_York 2026-03-08 02:30）返回 null。
 */
export function parseZonedDateTime(value, tz) {
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!match)
        return null;
    const expected = {
        year: Number(match[1]),
        month: Number(match[2]),
        day: Number(match[3]),
        hour: Number(match[4]),
        minute: Number(match[5]),
        second: Number(match[6] ?? 0)
    };
    const wallClockUtc = Date.UTC(expected.year, expected.month - 1, expected.day, expected.hour, expected.minute, expected.second);
    const validated = new Date(wallClockUtc);
    if (validated.getUTCFullYear() !== expected.year ||
        validated.getUTCMonth() + 1 !== expected.month ||
        validated.getUTCDate() !== expected.day ||
        validated.getUTCHours() !== expected.hour ||
        validated.getUTCMinutes() !== expected.minute ||
        validated.getUTCSeconds() !== expected.second) {
        return null;
    }
    if (!isValidTimeZone(tz))
        return null;
    const offsets = new Set();
    for (const delta of [-86400000, 0, 86400000]) {
        const sample = new Date(wallClockUtc + delta);
        const parts = getZonedDateTimeParts(sample, tz);
        offsets.add(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - sample.getTime());
    }
    const candidates = [...offsets]
        .map(offset => new Date(wallClockUtc - offset))
        .filter(candidate => {
        const parts = getZonedDateTimeParts(candidate, tz);
        return (parts.year === expected.year &&
            parts.month === expected.month &&
            parts.day === expected.day &&
            parts.hour === expected.hour &&
            parts.minute === expected.minute &&
            parts.second === expected.second);
    })
        .sort((a, b) => a.getTime() - b.getTime());
    return candidates[0] ?? null;
}
/**
 * 解析世界时钟换算表单输入：
 * - 纯当地时间（如 "09:30" 或 "2026-03-08 02:30"）按参考时区 referenceZone 做 DST 严格解析；
 * - 其余（时间戳、偏移算式、带时区 ISO/RFC 日期）走 parseTimeInput。
 */
export function parseWorldReferenceInput(raw, referenceZone, now = new Date()) {
    const text = raw.trim().replace(/\s+/g, " ");
    if (!text)
        return { ok: false, error: t("wcFormRequired") };
    const pad2 = (s) => s.padStart(2, "0");
    // 1. 仅输入时间 HH:MM[:SS] -> 取参考时区当天
    const timeOnly = text.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (timeOnly) {
        const today = worldTime(now, referenceZone).time.slice(0, 10);
        const normalized = `${today}T${pad2(timeOnly[1])}:${timeOnly[2]}${timeOnly[3] ? ":" + timeOnly[3] : ""}`;
        const resolved = parseZonedDateTime(normalized, referenceZone);
        if (!resolved) {
            return { ok: false, error: t("wcFormDstInvalid", { ref: resolveZoneLabel(referenceZone) }) };
        }
        return { ok: true, date: resolved };
    }
    // 2. 不带时区后缀的 YYYY-MM-DD HH:MM[:SS] / YYYY/MM/DD HH:MM[:SS] -> 按参考时区做 DST 校验
    const zonedWall = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (zonedWall) {
        const normalized = `${zonedWall[1]}-${pad2(zonedWall[2])}-${pad2(zonedWall[3])}T${pad2(zonedWall[4])}:${zonedWall[5]}${zonedWall[6] ? ":" + zonedWall[6] : ""}`;
        const resolved = parseZonedDateTime(normalized, referenceZone);
        if (!resolved) {
            return { ok: false, error: t("wcFormDstInvalid", { ref: resolveZoneLabel(referenceZone) }) };
        }
        return { ok: true, date: resolved };
    }
    // 3. 其它标准时间戳、带偏移日期、日期偏移算式
    const parsed = parseTimeInput(text, now);
    if (!parsed.valid || !parsed.date) {
        return { ok: false, error: resolveErrorMessage(parsed, t("parseErrorFallback")) };
    }
    return { ok: true, date: parsed.date };
}
/** 根据当前语言解析某 IANA 时区的友好显示名称 */
export function resolveZoneLabel(zone, locale = getLocale()) {
    const isZh = locale === "zh-CN";
    const presets = CITY_NAMES_BY_LOCALE[locale] ?? CITY_NAMES_BY_LOCALE["en-US"];
    if (presets[zone])
        return presets[zone];
    const cities = CITIES_BY_ZONE.get(zone);
    if (cities && cities.length > 0) {
        return isZh ? cities[0].name : cities[0].en;
    }
    return zone;
}
/**
 * 生成便于直接粘贴进跨国会议邀请的多时区时间对照汇总文案。
 */
export function formatMeetingSummary(date, entries, referenceZone, locale = getLocale()) {
    const refLabel = resolveZoneLabel(referenceZone, locale);
    const header = t("wcSummaryHeader", { ref: refLabel });
    const lines = entries.map(({ zone, title }) => {
        const info = worldTime(date, zone);
        const dst = isDaylightSavingTime(date, zone);
        const period = getPeriodMeta(getTimePeriod(info.hour)).label;
        const dayLabel = formatDayDiffLabel(getDayDiff(date, zone, referenceZone));
        const offsetStr = `UTC${zoneLabel(info.offsetMinutes, true)}${dst ? ` ${t("wcDstTag")}` : ""}`;
        const timeShort = info.time.slice(0, 16);
        const dayPart = dayLabel ? ` (${dayLabel})` : "";
        return `- ${title} (${zone}): ${timeShort}${dayPart} [${offsetStr} · ${period}]`;
    });
    return [header, ...lines].join("\n");
}
function parseStoredFavorites(raw) {
    let list = raw;
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed)
            return [];
        list = JSON.parse(trimmed);
    }
    if (!Array.isArray(list))
        return [];
    const deduped = [];
    const seen = new Set();
    for (const item of list) {
        if (typeof item !== "string")
            continue;
        const zone = item.trim();
        if (!zone || seen.has(zone) || !isValidTimeZone(zone))
            continue;
        seen.add(zone);
        deduped.push(zone);
    }
    return deduped;
}
function availableZones() {
    const intl = Intl;
    return [
        ...new Set([
            ...Object.keys(CITY_NAMES_ZH),
            ...WORLD_CITIES.map(city => city.tz),
            ...(intl.supportedValuesOf?.("timeZone") || [])
        ])
    ];
}
/**
 * 中英文城市 / 国家 / IANA 时区检索（按时区聚合去重，避免同时间刷屏）：
 * - 空查询返回常用主要时区列表；
 * - 有查询时同时检索 320+ 全球城市库（中/英文城市名、国家、IANA 时区）与宿主全部 IANA 时区。
 */
export function searchWorldZones(query, zones, locale = getLocale()) {
    const trimmed = query.trim().toLowerCase();
    const presets = CITY_NAMES_BY_LOCALE[locale] ?? CITY_NAMES_BY_LOCALE["en-US"];
    if (!trimmed) {
        return Object.keys(presets).map(zone => ({ zone, title: presets[zone] }));
    }
    const isZh = locale === "zh-CN";
    const matchedByZone = new Map();
    for (const city of WORLD_CITIES) {
        const matches = city.name.toLowerCase().includes(trimmed) ||
            city.en.toLowerCase().includes(trimmed) ||
            city.country.toLowerCase().includes(trimmed) ||
            city.tz.toLowerCase().includes(trimmed);
        if (!matches)
            continue;
        const label = isZh ? city.name : city.en;
        const list = matchedByZone.get(city.tz);
        if (list) {
            if (!list.includes(label))
                list.push(label);
        }
        else {
            matchedByZone.set(city.tz, [label]);
        }
    }
    const results = [];
    const seen = new Set();
    for (const [zone, labels] of matchedByZone) {
        seen.add(zone);
        results.push({ zone, title: labels.slice(0, 3).join(" / ") });
    }
    for (const zone of zones) {
        if (seen.has(zone))
            continue;
        const haystack = `${CITY_NAMES_ZH[zone] || ""} ${CITY_NAMES_EN[zone] || ""} ${zone}`.toLowerCase();
        if (!haystack.includes(trimmed))
            continue;
        seen.add(zone);
        results.push({ zone, title: resolveZoneLabel(zone, locale) });
    }
    return results;
}
function ReferenceTimeForm({ referenceZone, onSave }) {
    const locale = useLocale();
    const [text, setText] = useState("");
    const [error, setError] = useState(undefined);
    const { pop } = useNavigation();
    const refLabel = resolveZoneLabel(referenceZone, locale);
    return Form({
        navigationTitle: t("wcFormTitle"),
        actions: ActionPanel({}, [
            Action.SubmitForm({
                title: t("wcFormSubmit"),
                onSubmit: () => {
                    const result = parseWorldReferenceInput(text, referenceZone, new Date());
                    if (!result.ok) {
                        setError(result.error);
                        return;
                    }
                    onSave(result.date);
                    pop();
                }
            })
        ])
    }, [
        Form.TextField({
            id: "time",
            title: t("wcFormFieldTitle"),
            value: text,
            placeholder: "2026-03-08 09:30 / 2026-03-08T12:00:00+08:00 / now + 2h",
            error,
            onChange: value => {
                setText(value);
                setError(undefined);
            }
        }),
        Form.Description({ text: t("wcFormDesc", { ref: refLabel }) })
    ]);
}
function buildSummaryEntries(reference, favorites, filtered, locale) {
    const seen = new Set();
    const list = [];
    const addZone = (zone, title) => {
        if (seen.has(zone))
            return;
        seen.add(zone);
        list.push({ zone, title: title ?? resolveZoneLabel(zone, locale) });
    };
    if (favorites.length > 0) {
        addZone(reference);
        for (const fav of favorites) {
            addZone(fav);
        }
        return list;
    }
    addZone(reference);
    for (const entry of filtered) {
        if (list.length >= 6)
            break;
        addZone(entry.zone, entry.title);
    }
    return list;
}
function partitionWorldEntries(query, favorites, filtered, locale) {
    const favoriteSet = new Set(favorites);
    if (!query.trim()) {
        return {
            favoriteEntries: favorites.map(zone => ({ zone, title: resolveZoneLabel(zone, locale) })),
            remainingEntries: filtered.filter(entry => !favoriteSet.has(entry.zone))
        };
    }
    const matchedByZone = new Map(filtered.map(entry => [entry.zone, entry]));
    return {
        favoriteEntries: favorites
            .map(zone => matchedByZone.get(zone))
            .filter((entry) => entry !== undefined),
        remainingEntries: filtered.filter(entry => !favoriteSet.has(entry.zone))
    };
}
function renderWorldZoneItem(entry, ctx) {
    const { zone, title } = entry;
    const value = worldTime(ctx.date, zone);
    const dayLabel = formatDayDiffLabel(getDayDiff(ctx.date, zone, ctx.reference));
    const period = getTimePeriod(value.hour);
    const periodMeta = getPeriodMeta(period);
    const dst = isDaylightSavingTime(ctx.date, zone);
    const isFav = ctx.favoriteSet.has(zone);
    const isFirstFav = ctx.favorites[0] === zone;
    return List.Item({
        id: zone,
        title,
        subtitle: `${value.time} · UTC${zoneLabel(value.offsetMinutes)}${dst ? ` · ${t("wcDstTag")}` : ""}`,
        icon: isFav ? Icon.Star : period === "night" ? Icon.Moon : Icon.Clock,
        accessories: [
            ...(dayLabel ? [{ text: dayLabel }] : []),
            { tag: periodMeta.label, tooltip: periodMeta.tooltip },
            ...(dst ? [{ tag: t("wcDstTag"), tooltip: t("wcDstTooltip") }] : []),
            { text: t("wcOffsetAcc", { offset: zoneLabel(value.offsetMinutes - ctx.baseline) }) }
        ],
        actions: ActionPanel({}, [
            Action({
                title: t("wcCopyLocal"),
                icon: Icon.CopyClipboard,
                onAction: async () => {
                    const current = worldTime(new Date(ctx.fixed ?? Date.now()), zone);
                    await Clipboard.copy(`${current.time} UTC${zoneLabel(current.offsetMinutes, true)} (${zone})`);
                    await showToast(Toast.Style.Success, t("wcCopiedLocalToast"));
                }
            }),
            Action({
                title: isFav ? t("wcUnpinFavorite") : t("wcPinFavorite"),
                icon: isFav ? Icon.StarDisabled : Icon.Star,
                shortcut: { modifiers: ["ctrl"], key: "p" },
                onAction: () => ctx.onToggleFavorite(zone)
            }),
            ...(isFav && !isFirstFav
                ? [
                    Action({
                        title: t("wcMoveFavoriteTop"),
                        icon: Icon.ArrowUp,
                        onAction: () => ctx.onMoveFavoriteTop(zone)
                    })
                ]
                : []),
            ...(zone === ctx.reference
                ? []
                : [
                    Action({
                        title: t("wcSetRef"),
                        icon: Icon.Pin,
                        onAction: () => ctx.onSetReference(zone)
                    })
                ]),
            ...ctx.sharedActions
        ])
    });
}
export default function WorldClockCommand(props) {
    const locale = useLocale();
    const cityNames = CITY_NAMES_BY_LOCALE[locale] ?? CITY_NAMES_BY_LOCALE["en-US"];
    const [query, setQuery] = useState("");
    const [reference, setReference] = useState(() => detectLocalTimeZone());
    const [fixed, setFixed] = useState(null);
    const [now, setNow] = useState(() => Date.now());
    const [favorites, setFavorites] = useState([]);
    const [zones] = useState(availableZones);
    const { push, pop } = useNavigation();
    useEffect(() => {
        if (fixed !== null)
            return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [fixed]);
    useEffect(() => {
        let active = true;
        const load = async () => {
            try {
                const stored = await LocalStorage.getItem(FAVORITES_STORAGE_KEY);
                if (!active)
                    return;
                setFavorites(parseStoredFavorites(stored));
            }
            catch (err) {
                if (!active)
                    return;
                await showToast(Toast.Style.Failure, t("wcStorageReadFailedToast"), resolveErrorMessage(err, t("wcStorageReadFailedToast")));
            }
        };
        void load();
        return () => {
            active = false;
        };
    }, []);
    const persistFavorites = async (next, successMessage) => {
        const previous = favorites;
        setFavorites(next);
        try {
            await LocalStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(next));
            await showToast(Toast.Style.Success, successMessage);
        }
        catch (err) {
            setFavorites(previous);
            await showToast(Toast.Style.Failure, t("wcStorageWriteFailedToast"), resolveErrorMessage(err, t("wcStorageWriteFailedToast")));
        }
    };
    const toggleFavorite = async (zone) => {
        const cityLabel = resolveZoneLabel(zone, locale);
        if (favorites.includes(zone)) {
            await persistFavorites(favorites.filter(z => z !== zone), t("wcUnpinnedToast", { city: cityLabel }));
        }
        else {
            await persistFavorites([...favorites, zone], t("wcPinnedToast", { city: cityLabel }));
        }
    };
    const moveFavoriteToTop = async (zone) => {
        const cityLabel = resolveZoneLabel(zone, locale);
        await persistFavorites([zone, ...favorites.filter(z => z !== zone)], t("wcMovedTopToast", { city: cityLabel }));
    };
    const stepReferenceHours = async (deltaHours) => {
        const nextMs = (fixed ?? Date.now()) + deltaHours * 3600000;
        setFixed(nextMs);
        await showToast(Toast.Style.Success, t("wcSteppedToast", { delta: deltaHours > 0 ? `+${deltaHours}h` : `${deltaHours}h` }));
    };
    const date = new Date(fixed ?? now);
    const baseline = worldTime(date, reference).offsetMinutes;
    const refLabel = resolveZoneLabel(reference, locale);
    const filtered = searchWorldZones(query, zones, locale);
    const favoriteSet = new Set(favorites);
    const { favoriteEntries, remainingEntries } = partitionWorldEntries(query, favorites, filtered, locale);
    const handleCopyMeetingSummary = async () => {
        const entries = buildSummaryEntries(reference, favorites, filtered, locale);
        if (entries.length === 0) {
            await showToast(Toast.Style.Failure, t("wcSummaryEmptyToast"));
            return;
        }
        const summaryText = formatMeetingSummary(new Date(fixed ?? Date.now()), entries, reference, locale);
        await Clipboard.copy(summaryText);
        await showToast(Toast.Style.Success, t("wcCopiedSummaryToast", { count: entries.length }));
    };
    const handleSwitchToTimestamp = () => {
        if (props?.onSwitchToTimestamp) {
            props.onSwitchToTimestamp();
            return;
        }
        pop();
    };
    const sharedActions = [
        Action({
            title: t("wcCopySummaryAction"),
            icon: Icon.CopyClipboard,
            shortcut: { modifiers: ["ctrl", "shift"], key: "c" },
            onAction: handleCopyMeetingSummary
        }),
        Action({ title: t("wcStepForward1h"), icon: Icon.Plus, onAction: () => stepReferenceHours(1) }),
        Action({ title: t("wcStepBackward1h"), icon: Icon.Minus, onAction: () => stepReferenceHours(-1) }),
        Action({
            title: t("wcConvertAction"),
            icon: Icon.Calendar,
            onAction: () => push(() => ReferenceTimeForm({ referenceZone: reference, onSave: value => setFixed(value.getTime()) }))
        }),
        Action({
            title: t("wcResetAction"),
            icon: Icon.Repeat,
            onAction: () => {
                setFixed(null);
                setNow(Date.now());
            }
        })
    ];
    const referenceOptions = cityNames[reference] ? Object.keys(cityNames) : [...Object.keys(cityNames), reference];
    const refTimeShort = worldTime(date, reference).time.slice(0, 16);
    const itemCtx = {
        date,
        fixed,
        reference,
        baseline,
        favorites,
        favoriteSet,
        sharedActions,
        onToggleFavorite: toggleFavorite,
        onMoveFavoriteTop: moveFavoriteToTop,
        onSetReference: setReference
    };
    const sections = [
        ...(favoriteEntries.length > 0
            ? [
                List.Section({ title: t("wcSectionFavorites", { count: favoriteEntries.length }) }, favoriteEntries.map(entry => renderWorldZoneItem(entry, itemCtx)))
            ]
            : []),
        ...(remainingEntries.length > 0
            ? [
                List.Section({
                    title: favoriteEntries.length > 0
                        ? t("wcSectionMore", { ref: refLabel })
                        : fixed === null
                            ? t("wcSectionLive", { ref: refLabel })
                            : t("wcSectionFixed", { ref: refLabel })
                }, remainingEntries.map(entry => renderWorldZoneItem(entry, itemCtx)))
            ]
            : []),
        ...(favoriteEntries.length === 0 && remainingEntries.length === 0
            ? [List.EmptyView({ title: t("wcEmptyTitle"), description: t("wcEmptyDesc"), icon: Icon.Globe })]
            : [])
    ];
    return List({
        navigationTitle: t("wcNavTitle"),
        searchText: query,
        onSearchTextChange: setQuery,
        searchBarPlaceholder: t("wcSearchPlaceholder"),
        filterBar: {
            summaryText: fixed === null
                ? t("wcSummaryLive", { ref: refLabel, count: favorites.length })
                : t("wcSummaryFixed", { time: refTimeShort, ref: refLabel, count: favorites.length }),
            actions: [
                {
                    id: "copy-meeting-summary",
                    label: t("wcCopySummaryBtn"),
                    title: t("wcCopySummaryAction"),
                    icon: Icon.CopyClipboard,
                    style: "primary",
                    onAction: () => {
                        void handleCopyMeetingSummary();
                    }
                },
                {
                    id: "switch-timestamp",
                    label: t("wcSwitchTimestampBtn"),
                    title: t("wcSwitchTimestampBtn"),
                    icon: Icon.Clock,
                    style: "secondary",
                    onAction: handleSwitchToTimestamp
                }
            ]
        },
        searchBarAccessory: List.Dropdown({
            tooltip: t("wcRefTooltip"),
            value: reference,
            onChange: value => {
                if (zones.includes(value))
                    setReference(value);
            }
        }, referenceOptions.map(zone => List.Dropdown.Item({ value: zone, title: resolveZoneLabel(zone, locale) }))),
        actions: ActionPanel({}, sharedActions)
    }, sections);
}
