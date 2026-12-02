import { List, ActionPanel, Action, Icon, showToast, Toast, Clipboard, useState, useEffect, useNavigation, useLocale } from "@ztools/declarative-ui";
import { parseTimeInput } from "./logic.js";
import { t } from "./i18n.js";
import WorldClockCommand, { detectLocalTimeZone, worldTime, zoneLabel } from "./world-clock.js";
import { resolveErrorMessage } from "./error-i18n.js";
export { detectLocalTimeZone, getDayDiff, formatDayDiffLabel, searchWorldZones, getTimePeriod, isDaylightSavingTime, parseZonedDateTime, parseWorldReferenceInput, formatMeetingSummary, FAVORITES_STORAGE_KEY } from "./world-clock.js";
export function tzWorld() {
    const { push } = useNavigation();
    return WorldClockCommand({
        onSwitchToTimestamp: () => push(TimestampCommand)
    });
}
function buildFilterSummary(parsed, isLive, now) {
    if (isLive) {
        const localZone = detectLocalTimeZone();
        const offset = zoneLabel(worldTime(new Date(now), localZone).offsetMinutes, true);
        return t("summaryLive", { offset });
    }
    if (!parsed.valid) {
        return t("formatErrorAcc");
    }
    switch (parsed.detectedPrecision) {
        case "seconds":
            return t("summaryPrecisionSeconds");
        case "milliseconds":
            return t("summaryPrecisionMs");
        case "microseconds":
            return t("summaryPrecisionUs");
        case "nanoseconds":
            return t("summaryPrecisionNs");
        case "expression":
            return t("summaryPrecisionExpr", { expr: parsed.expressionLabel || "" });
        default:
            return t("summaryPrecisionDate");
    }
}
function renderParsedResultItems(parsed, renderTimeActions) {
    return [
        List.Item({
            id: "item-seconds",
            title: String(parsed.unixSeconds),
            subtitle: t("secondsSubtitle"),
            icon: Icon.Key,
            accessories: [{ text: t("secondsAcc") }],
            actions: renderTimeActions("unixSeconds", t("copySeconds"), t("labelSeconds"))
        }),
        List.Item({
            id: "item-ms",
            title: String(parsed.unixMilliseconds),
            subtitle: t("msSubtitle"),
            icon: Icon.Key,
            accessories: [{ text: t("msAcc") }],
            actions: renderTimeActions("unixMilliseconds", t("copyMs"), t("labelMs"))
        }),
        List.Item({
            id: "item-us",
            title: String(parsed.unixMicroseconds || ""),
            subtitle: t("usSubtitle"),
            icon: Icon.Key,
            accessories: [{ text: t("usAcc") }],
            actions: renderTimeActions("unixMicroseconds", t("copyUs"), t("labelUs"))
        }),
        List.Item({
            id: "item-ns",
            title: String(parsed.unixNanoseconds || ""),
            subtitle: t("nsSubtitle"),
            icon: Icon.Key,
            accessories: [{ text: t("nsAcc") }],
            actions: renderTimeActions("unixNanoseconds", t("copyNs"), t("labelNs"))
        }),
        List.Item({
            id: "item-local",
            title: parsed.localDateTime || "",
            subtitle: t("localSubtitle", { dayOfWeek: parsed.dayOfWeek || "" }),
            icon: Icon.Calendar,
            accessories: [{ text: parsed.dayOfWeek || t("localAccFallback") }],
            actions: renderTimeActions("localDateTime", t("copyLocal"), t("labelLocal"))
        }),
        List.Item({
            id: "item-beijing",
            title: parsed.beijingDateTime || "",
            subtitle: t("beijingSubtitle"),
            icon: Icon.Globe,
            accessories: [{ text: "UTC+8" }],
            actions: renderTimeActions("beijingDateTime", t("copyBeijing"), t("labelBeijing"))
        }),
        List.Item({
            id: "item-utc",
            title: parsed.utcIso || "",
            subtitle: t("utcSubtitle"),
            icon: Icon.Document,
            accessories: [{ text: "ISO 8601" }],
            actions: renderTimeActions("utcIso", t("copyUtc"), t("labelUtc"))
        }),
        List.Item({
            id: "item-compact",
            title: parsed.compactDateTime || "",
            subtitle: t("compactSubtitle"),
            icon: Icon.Tag,
            accessories: [{ text: t("compactAcc") }],
            actions: renderTimeActions("compactDateTime", t("copyCompact"), t("labelCompact"))
        }),
        List.Item({
            id: "item-relative",
            title: parsed.relativeTime || "",
            subtitle: t("relativeSubtitle"),
            icon: Icon.Clock,
            accessories: [{ text: t("relativeAcc") }],
            actions: renderTimeActions("relativeTime", t("copyRelative"), t("labelRelative"))
        })
    ];
}
export default function TimestampCommand() {
    useLocale();
    const { push, pop } = useNavigation();
    const [searchText, setSearchText] = useState("");
    // 留空时展示的“当前时间”与输入内容的相对时间都依赖 now：每秒推进一次，卸载时清理
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, []);
    const isLive = !searchText.trim();
    const parsed = parseTimeInput(searchText, new Date(now));
    // 留空时按下动作那一刻重新取当前时间，避免复制到最多 1 秒前的旧值
    const pick = (key) => (isLive ? parseTimeInput("", new Date()) : parsed)[key];
    const openWorldClock = () => {
        push(() => WorldClockCommand({
            onSwitchToTimestamp: () => pop()
        }));
    };
    const handleCopy = async (key, label) => {
        const val = String(pick(key) ?? "");
        await Clipboard.copy(val);
        await showToast(Toast.Style.Success, t("copiedToast", { label, val }));
    };
    const handlePaste = async (key, label) => {
        const val = String(pick(key) ?? "");
        try {
            await Clipboard.paste(val);
            await showToast(Toast.Style.Success, t("pastedToast", { label, val }));
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("pasteFailedToast"), resolveErrorMessage(err, t("pasteFailedToast")));
        }
    };
    const handleParseClipboard = async () => {
        let text = "";
        try {
            text = String((await Clipboard.readText()) ?? "").trim();
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("readClipboardFailedToast"), resolveErrorMessage(err, t("readClipboardFailedToast")));
            return;
        }
        if (!text) {
            await showToast(Toast.Style.Failure, t("clipboardEmptyToast"));
            return;
        }
        const probe = parseTimeInput(text, new Date());
        if (!probe.valid) {
            await showToast(Toast.Style.Failure, t("clipboardInvalidToast"), resolveErrorMessage(probe, t("parseErrorFallback")));
            return;
        }
        setSearchText(text);
        await showToast(Toast.Style.Success, t("clipboardParsedToast"), text);
    };
    const resetToNow = async () => {
        const wasLive = isLive;
        setSearchText("");
        setNow(Date.now());
        await showToast(Toast.Style.Success, wasLive ? t("refreshedLiveToast") : t("resetLiveToast"));
    };
    const renderTimeActions = (key, copyTitle, label) => ActionPanel({ title: t("actionsTitle") }, [
        Action({
            title: copyTitle,
            icon: Icon.CopyClipboard,
            onAction: () => handleCopy(key, label)
        }),
        Action({
            title: t("pasteToActive"),
            icon: Icon.ArrowRight,
            shortcut: { modifiers: ["ctrl"], key: "return" },
            onAction: () => handlePaste(key, label)
        }),
        Action({
            title: t("refreshNow"),
            icon: Icon.Repeat,
            shortcut: { modifiers: ["ctrl"], key: "r" },
            onAction: resetToNow
        }),
        Action({
            title: t("worldClockAction"),
            icon: Icon.Globe,
            onAction: openWorldClock
        })
    ]);
    return List({
        navigationTitle: t("navTitle"),
        filterBar: {
            summaryText: buildFilterSummary(parsed, isLive, now),
            actions: [
                {
                    id: "parse-clipboard",
                    label: t("parseClipboardBtn"),
                    title: t("parseClipboardAction"),
                    icon: Icon.Clipboard,
                    style: "primary",
                    onAction: () => {
                        void handleParseClipboard();
                    }
                },
                {
                    id: "switch-world-clock",
                    label: t("worldClockBtn"),
                    title: t("worldClockAction"),
                    icon: Icon.Globe,
                    style: "secondary",
                    onAction: openWorldClock
                }
            ]
        },
        actions: ActionPanel({}, [
            Action({
                title: t("parseClipboardAction"),
                icon: Icon.Clipboard,
                shortcut: { modifiers: ["ctrl", "shift"], key: "v" },
                onAction: handleParseClipboard
            }),
            Action({
                title: t("worldClockAction"),
                icon: Icon.Globe,
                onAction: openWorldClock
            }),
            Action({
                title: t("refreshNow"),
                icon: Icon.Repeat,
                shortcut: { modifiers: ["ctrl"], key: "r" },
                onAction: resetToNow
            })
        ]),
        searchBarPlaceholder: t("searchPlaceholder"),
        searchText,
        onSearchTextChange: (text) => setSearchText(text)
    }, [
        parsed.valid
            ? List.Section({ title: isLive ? t("sectionLive") : t("sectionParsed") }, renderParsedResultItems(parsed, renderTimeActions))
            : List.Section({ title: t("sectionError") }, [
                List.Item({
                    id: "item-error",
                    title: resolveErrorMessage(parsed, t("parseErrorFallback")),
                    subtitle: searchText,
                    icon: Icon.ExclamationMark,
                    accessories: [{ text: t("formatErrorAcc") }],
                    actions: ActionPanel({ title: t("actionsTitle") }, [
                        Action({
                            title: t("clearAndReset"),
                            icon: Icon.Repeat,
                            onAction: resetToNow
                        })
                    ])
                })
            ])
    ]);
}
