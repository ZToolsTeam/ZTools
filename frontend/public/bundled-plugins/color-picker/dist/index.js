import { List, ActionPanel, Action, Icon, showToast, showHUD, Toast, Clipboard, useState, useEffect, useLocale, confirmAlert } from "@ztools/declarative-ui";
import { t } from "./i18n.js";
import { parseColor, rgbToOklch, generateColorSwatchSvg, generateColorScale, generateCssScaleVariables, suggestAccessibleColor, pickScreenColor, isScreenRecordingPermissionError, getSavedPalette, saveColorToPalette, clearPalette, removeFromPalette, getColorHistory, saveColorHistory, clearColorHistory, calculateContrast, evaluateRating, splitColorInputs, generateContrastPreviewSvg } from "./converter.js";
export * from "./converter.js";
/**
 * 颜色详情面板：真实色块预览（SVG data URI）+ WCAG 对比度 + 50-950 色阶 + 配色方案 + CSS 变量
 */
function colorDetailMarkdown(color) {
    const h = color.harmonies;
    const scale = generateColorScale(color.rgb);
    const scaleRow1 = scale.slice(0, 6).map((s) => `\`${s.step}\` ${s.hex}`).join(" · ");
    const scaleRow2 = scale.slice(6).map((s) => `\`${s.step}\` ${s.hex}`).join(" · ");
    const suggestedWhite = suggestAccessibleColor(color.rgb, { r: 255, g: 255, b: 255 }, 4.5);
    return [
        `![${displayHex(color)}](${generateColorSwatchSvg(color.hex8)})`,
        "",
        ...(color.hasAlpha ? [t("detailAlpha", { alpha: Math.round(color.alpha * 100) }), ""] : []),
        t("detailWhiteContrast", { ratio: color.wcag.contrastOnWhite, rating: color.wcag.whiteRating }),
        "",
        t("detailBlackContrast", { ratio: color.wcag.contrastOnBlack, rating: color.wcag.blackRating }),
        "",
        t("detailRecommendedText", { color: color.wcag.recommendedText === "white" ? t("colorWhite") : t("colorBlack") }),
        ...(suggestedWhite
            ? ["", t("detailSuggestedAA", { hex: suggestedWhite.hex, ratio: suggestedWhite.ratio })]
            : []),
        "",
        "---",
        "",
        t("detailScaleTitle"),
        "",
        `- ${scaleRow1}`,
        `- ${scaleRow2}`,
        "",
        "---",
        "",
        t("detailHarmonyTitle"),
        "",
        t("harmonyComplementary", { val: h.complementary }),
        t("harmonyAnalogous", { val: h.analogous.join("`, `") }),
        t("harmonyTriadic", { val: h.triadic.join("`, `") }),
        t("harmonyMonochromatic", { val: h.monochromatic.join("` → `") }),
        "",
        "---",
        "",
        t("detailCssVarsTitle"),
        "",
        "```css",
        generateCssScaleVariables(color, scale),
        "```"
    ].join("\n");
}
function usageMarkdown() {
    return [
        t("usageTitle"),
        "",
        t("usageBody"),
        "",
        "- `#0A84FF`, `#0A84FF80`, `#abc`",
        "- `rgb(10, 132, 255)`, `hsl(210, 100%, 52%)`, `hsv(...)`",
        "- `oklch(62.8% 0.2577 29.23)`, `cmyk(96%, 48%, 0%, 0%)`",
        t("usageNamed")
    ].join("\n");
}
function errorText(err) {
    return err instanceof Error ? err.message : String(err);
}
/** macOS 只写 ⌘，Windows 写 Ctrl */
function modKey() {
    const nav = globalThis.navigator;
    return /Mac/i.test(String(nav?.platform || nav?.userAgent || "")) ? "⌘" : "Ctrl";
}
/** 半透明颜色以 8 位 HEX 作为代表写法，否则用 6 位 */
function displayHex(color) {
    return color.hasAlpha ? color.hex8 : color.hex;
}
function parseClipboardColorCandidate(raw) {
    if (typeof raw !== "string")
        return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 100 || /[\r\n]/.test(trimmed))
        return null;
    const parsed = parseColor(trimmed);
    return parsed.isValid ? trimmed : null;
}
function isAbortError(err) {
    return err instanceof Error && err.name === "AbortError";
}
function isUnavailableError(err) {
    return Boolean(err &&
        typeof err === "object" &&
        err.code === "SCREEN_PICKER_UNAVAILABLE");
}
async function pickScreenColorWithFeedback(onPicked, onHistory) {
    try {
        const picked = await pickScreenColor();
        await onPicked(picked);
        try {
            const nextHistory = await saveColorHistory(picked);
            onHistory?.(nextHistory);
        }
        catch (histErr) {
            await showToast(Toast.Style.Failure, t("readHistoryFailed"), errorText(histErr));
        }
        await Clipboard.copy(picked.hex);
        await showToast(Toast.Style.Success, t("pickSuccessToast", { hex: picked.hex }), t("pickCoordDesc", { x: picked.x, y: picked.y }));
    }
    catch (err) {
        if (isAbortError(err))
            return;
        if (isScreenRecordingPermissionError(err)) {
            await showToast(Toast.Style.Failure, t("pickPermTitle"), t("pickPermMsg"));
        }
        else if (isUnavailableError(err)) {
            await showToast(Toast.Style.Failure, t("pickFailedTitle"), t("pickUnavailableMsg"));
        }
        else {
            await showToast(Toast.Style.Failure, t("pickFailedTitle"), errorText(err));
        }
    }
}
function renderColorPickerWorkspace(autoPickOnMount) {
    useLocale();
    const [input, setInput] = useState("");
    const [palette, setPalette] = useState([]);
    const [history, setHistory] = useState([]);
    const [loaded, setLoaded] = useState(false);
    const copy = async (value) => {
        await Clipboard.copy(value);
        await showToast(Toast.Style.Success, t("copiedToast", { val: value }));
    };
    const handlePickScreenColor = () => pickScreenColorWithFeedback((picked) => {
        setInput(picked.hex);
    }, setHistory);
    const handleReadClipboard = async () => {
        try {
            const text = await Clipboard.readText();
            if (!text || !text.trim()) {
                await showToast(Toast.Style.Failure, t("clipboardEmptyToast"));
                return;
            }
            const candidate = parseClipboardColorCandidate(text);
            if (!candidate) {
                await showToast(Toast.Style.Failure, t("clipboardInvalidToast"));
                return;
            }
            const parsed = parseColor(candidate);
            setInput(candidate);
            await showToast(Toast.Style.Success, t("clipboardLoadedToast", { hex: displayHex(parsed) }));
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("clipboardReadFailed"), errorText(err));
        }
    };
    useEffect(() => {
        let cancelled = false;
        Promise.all([
            getSavedPalette()
                .then((items) => {
                if (!cancelled)
                    setPalette(items);
            })
                .catch((err) => {
                if (!cancelled)
                    void showToast(Toast.Style.Failure, t("readPaletteFailed"), errorText(err));
            }),
            getColorHistory()
                .then((items) => {
                if (!cancelled)
                    setHistory(items);
            })
                .catch((err) => {
                if (!cancelled)
                    void showToast(Toast.Style.Failure, t("readHistoryFailed"), errorText(err));
            })
        ]).finally(() => {
            if (!cancelled)
                setLoaded(true);
        });
        if (autoPickOnMount) {
            void handlePickScreenColor();
        }
        else if (typeof Clipboard.readText === "function") {
            Clipboard.readText()
                .then((text) => {
                if (cancelled)
                    return;
                const candidate = parseClipboardColorCandidate(text);
                if (candidate) {
                    setInput((prev) => (prev.trim() ? prev : candidate));
                }
            })
                .catch((err) => {
                // 启动时静默探测剪贴板，读取失败不打扰用户
                void err;
            });
        }
        return () => {
            cancelled = true;
        };
    }, []);
    const trimmed = input.trim();
    const color = trimmed ? parseColor(trimmed) : null;
    const valid = Boolean(color && color.isValid);
    const save = async (c) => {
        try {
            const hex = displayHex(c);
            setPalette(await saveColorToPalette(hex, hex));
            await showToast(Toast.Style.Success, t("savedToast", { hex }));
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("saveFailed"), errorText(err));
        }
    };
    const remove = async (item) => {
        const ok = await confirmAlert({
            title: t("removeConfirmTitle", { hex: item.hex }),
            message: t("removeConfirmMsg"),
            primaryAction: { title: t("removeConfirmBtn"), style: "destructive" },
            dismissAction: { title: t("cancel") }
        });
        if (!ok)
            return;
        try {
            setPalette(await removeFromPalette(item.id));
            await showToast(Toast.Style.Success, t("removedToast", { hex: item.hex }));
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("removeFailed"), errorText(err));
        }
    };
    const clearAllPalette = async () => {
        if (palette.length === 0)
            return;
        const ok = await confirmAlert({
            title: t("clearConfirmTitle", { count: palette.length }),
            message: t("clearConfirmMsg"),
            primaryAction: { title: t("clearConfirmBtn"), style: "destructive" },
            dismissAction: { title: t("cancel") }
        });
        if (!ok)
            return;
        try {
            await clearPalette();
            setPalette([]);
            await showToast(Toast.Style.Success, t("clearedToast"));
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("clearFailed"), errorText(err));
        }
    };
    const clearAllHistory = async () => {
        if (history.length === 0)
            return;
        const ok = await confirmAlert({
            title: t("clearHistoryConfirmTitle", { count: history.length }),
            message: t("clearHistoryConfirmMsg"),
            primaryAction: { title: t("clearHistoryConfirmBtn"), style: "destructive" },
            dismissAction: { title: t("cancel") }
        });
        if (!ok)
            return;
        try {
            await clearColorHistory();
            setHistory([]);
            await showToast(Toast.Style.Success, t("clearedHistoryToast"));
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("clearHistoryFailed"), errorText(err));
        }
    };
    const sections = [];
    if (color && valid) {
        const oklch = rgbToOklch(color.rgb);
        const cssScaleVars = generateCssScaleVariables(color);
        const detail = List.Item.Detail({ markdown: colorDetailMarkdown(color) });
        const formats = [
            ["hex", "HEX", color.hex],
            ["rgb", "RGB", color.hasAlpha ? color.cssRgba : color.cssRgb],
            ["hsl", "HSL", color.hasAlpha ? color.cssHsla : color.cssHsl],
            ["oklch", "OKLCH", oklch.css],
            ["hsv", "HSV", color.cssHsv],
            ["cmyk", "CMYK", color.cssCmyk],
            ["hex8", t("fmtHex8"), color.hex8],
            ["tailwind", t("fmtTailwind"), `bg-[${displayHex(color)}]`],
            ["css-var", t("fmtCssVar"), color.cssVar],
            ["css-scale", t("fmtCssScaleVars"), `--color-primary-50..950 (${displayHex(color)})`]
        ];
        sections.push(List.Section({
            title: color.outOfGamut
                ? t("sectionFormatsOutOfGamut", { hex: displayHex(color) })
                : t("sectionFormats", { hex: displayHex(color) })
        }, formats.map(([id, label, value]) => {
            const copyValue = id === "css-scale" ? cssScaleVars : value;
            return List.Item({
                id: `fmt-${id}`,
                title: value,
                subtitle: label,
                icon: Icon.Brush,
                detail,
                actions: ActionPanel({ title: label }, [
                    Action({ title: t("copyAction"), icon: Icon.CopyClipboard, onAction: () => copy(copyValue) }),
                    Action({ title: t("saveToPaletteAction"), icon: Icon.Star, onAction: () => save(color) }),
                    Action({ title: t("copyCssScaleAction"), icon: Icon.Code, onAction: () => copy(cssScaleVars) }),
                    Action({ title: t("pickScreenAction"), icon: Icon.Eye, onAction: handlePickScreenColor }),
                    Action({ title: t("pasteToActiveAction"), icon: Icon.Pencil, onAction: async () => { await Clipboard.paste(copyValue); } })
                ])
            });
        })));
    }
    else if (trimmed) {
        sections.push(List.Section({ title: t("sectionInvalid") }, [
            List.Item({
                id: "invalid",
                title: t("invalidTitle", { input: trimmed }),
                subtitle: t("invalidSub"),
                icon: Icon.ExclamationMark,
                detail: List.Item.Detail({ markdown: usageMarkdown() }),
                actions: ActionPanel({ title: t("sectionInvalid") }, [
                    Action({ title: t("pickScreenAction"), icon: Icon.Eye, onAction: handlePickScreenColor }),
                    Action({ title: t("readClipboardAction"), icon: Icon.CopyClipboard, onAction: handleReadClipboard })
                ])
            })
        ]));
    }
    else if (history.length === 0 && palette.length === 0) {
        sections.push(List.Section({ title: t("sectionStart") }, [
            List.Item({
                id: "hint",
                title: t("hintTitle"),
                subtitle: t("hintSub"),
                icon: Icon.Brush,
                detail: List.Item.Detail({ markdown: usageMarkdown() }),
                actions: ActionPanel({ title: t("sectionStart") }, [
                    Action({ title: t("pickScreenAction"), icon: Icon.Eye, onAction: handlePickScreenColor }),
                    Action({ title: t("readClipboardAction"), icon: Icon.CopyClipboard, onAction: handleReadClipboard })
                ])
            })
        ]));
    }
    const q = trimmed.toLowerCase();
    const historyMatches = history.filter((item) => !q || valid || item.hex.toLowerCase().includes(q));
    if (historyMatches.length > 0) {
        sections.push(List.Section({ title: t("sectionHistoryCount", { count: history.length }) }, historyMatches.map((item, idx) => {
            const c = parseColor(item.hex);
            const cssScaleVars = generateCssScaleVariables(c);
            return List.Item({
                id: `hist-${idx}-${item.hex.slice(1)}`,
                title: item.hex,
                subtitle: t("historyCoordSub", {
                    rgb: c.hasAlpha ? c.cssRgba : c.cssRgb,
                    x: item.x,
                    y: item.y
                }),
                icon: Icon.Clock,
                detail: List.Item.Detail({ markdown: colorDetailMarkdown(c) }),
                actions: ActionPanel({ title: item.hex }, [
                    Action({ title: t("copyHexAction"), icon: Icon.CopyClipboard, onAction: () => copy(item.hex) }),
                    Action({ title: t("viewFormatsAction"), icon: Icon.Eye, onAction: () => setInput(item.hex) }),
                    Action({ title: t("saveToPaletteAction"), icon: Icon.Star, onAction: () => save(c) }),
                    Action({ title: t("copyCssScaleAction"), icon: Icon.Code, onAction: () => copy(cssScaleVars) }),
                    Action({ title: t("clearHistoryAction"), icon: Icon.Trash, onAction: clearAllHistory })
                ])
            });
        })));
    }
    const paletteMatches = palette.filter((p) => !q || valid || p.hex.toLowerCase().includes(q) || p.name.toLowerCase().includes(q));
    if (paletteMatches.length > 0) {
        sections.push(List.Section({ title: t("sectionPaletteCount", { count: palette.length }) }, paletteMatches.map((item) => {
            const c = parseColor(item.hex);
            const cssScaleVars = generateCssScaleVariables(c);
            return List.Item({
                id: item.id,
                title: item.hex,
                subtitle: item.name !== item.hex ? item.name : (c.hasAlpha ? c.cssRgba : c.cssRgb),
                icon: Icon.Star,
                accessories: [{ text: item.savedAt }],
                detail: List.Item.Detail({ markdown: colorDetailMarkdown(c) }),
                actions: ActionPanel({ title: item.hex }, [
                    Action({ title: t("copyHexAction"), icon: Icon.CopyClipboard, onAction: () => copy(item.hex) }),
                    Action({ title: t("viewFormatsAction"), icon: Icon.Eye, onAction: () => setInput(item.hex) }),
                    Action({ title: t("copyCssScaleAction"), icon: Icon.Code, onAction: () => copy(cssScaleVars) }),
                    Action({ title: t("removeFromPaletteAction"), icon: Icon.Trash, onAction: () => remove(item) }),
                    Action({ title: t("clearPaletteAction"), icon: Icon.Trash, onAction: clearAllPalette })
                ])
            });
        })));
    }
    else if (loaded && palette.length === 0 && valid) {
        sections.push(List.Section({ title: t("sectionPalette") }, [
            List.Item({
                id: "palette-empty",
                title: t("paletteEmptyTitle"),
                subtitle: t("paletteEmptySub", { mod: modKey() }),
                icon: Icon.Star,
                detail: List.Item.Detail({ markdown: t("paletteEmptyMd") })
            })
        ]));
    }
    const barActions = [
        {
            id: "pick-screen-color",
            title: t("pickScreenAction"),
            style: "primary",
            onAction: () => void handlePickScreenColor()
        },
        {
            id: "read-clipboard",
            title: t("readClipboardAction"),
            style: "secondary",
            onAction: () => void handleReadClipboard()
        }
    ];
    const summaryText = color && valid
        ? `${displayHex(color)} · ${color.hasAlpha ? color.cssRgba : color.cssRgb} · WCAG ${color.wcag.whiteRating}/${color.wcag.blackRating}`
        : history.length > 0 || palette.length > 0
            ? t("summaryCounts", { history: history.length, palette: palette.length })
            : t("summaryEmpty");
    return List({
        navigationTitle: t("navTitle"),
        isShowingDetail: true,
        searchBarPlaceholder: t("searchPlaceholder"),
        searchText: input,
        onSearchTextChange: (val) => setInput(val),
        filterBar: {
            summaryText,
            actions: barActions
        }
    }, sections);
}
export function ColorPickerCommand() {
    return renderColorPickerWorkspace(false);
}
export function PickScreenColorCommand() {
    return renderColorPickerWorkspace(true);
}
/**
 * 全局极速屏幕取色（no-view 模式）：
 * 支持绑定全局快捷键，在任意应用桌面直接唤起全屏像素放大镜，拾取后自动复制 HEX、记录历史并弹出系统 HUD，不弹出主窗口。
 */
export async function quickPickColor() {
    try {
        const picked = await pickScreenColor(undefined, { restoreWindow: false });
        try {
            await saveColorHistory(picked);
        }
        catch {
            // 历史写入失败不阻断剪贴板复制与 HUD 提示
        }
        await Clipboard.copy(picked.hex);
        await showHUD(t("pickSuccessToast", { hex: picked.hex }));
    }
    catch (err) {
        if (isAbortError(err))
            return;
        if (isScreenRecordingPermissionError(err)) {
            await showHUD(t("pickPermTitle"));
        }
        else if (isUnavailableError(err)) {
            await showHUD(t("pickUnavailableMsg"));
        }
        else {
            await showHUD(`${t("pickFailedTitle")}: ${errorText(err)}`);
        }
    }
}
function ratingLabel(rating) {
    switch (rating) {
        case "AAA": return t("ratingAAA");
        case "AA": return t("ratingAA");
        case "AA Large": return t("ratingAALarge");
        default: return t("ratingFail");
    }
}
function contrastMarkdown(fg, bg, ratio, suggested) {
    const pass = (ok) => (ok ? t("pass") : t("fail"));
    return [
        `![${displayHex(fg)} / ${displayHex(bg)}](${generateContrastPreviewSvg(fg.hex, bg.hex)})`,
        "",
        t("contrastRatioMd", { ratio }),
        "",
        t("contrastBodyAA", { status: pass(ratio >= 4.5) }),
        t("contrastBodyAAA", { status: pass(ratio >= 7) }),
        t("contrastLargeAA", { status: pass(ratio >= 3) }),
        t("contrastLargeAAA", { status: pass(ratio >= 4.5) }),
        ...(suggested ? ["", t("contrastSuggestedMd", { hex: suggested.hex, ratio: suggested.ratio })] : []),
        "",
        ...(fg.hasAlpha || bg.hasAlpha ? [t("contrastAlphaNote"), ""] : []),
        t("contrastColorsNote", { fg: displayHex(fg), bg: displayHex(bg) })
    ].join("\n");
}
function contrastUsageMarkdown() {
    return [
        t("contrastUsageLine1"),
        "",
        "- `#333333 #FFFFFF`",
        "- `rgb(10, 132, 255) on white`",
        "",
        t("contrastUsageLine2")
    ].join("\n");
}
/** WCAG 对比度检测：前景色与背景色两种颜色之间的对比度 */
export function ContrastCheckCommand() {
    useLocale();
    const [input, setInput] = useState("");
    const parts = splitColorInputs(input.trim());
    const colors = parts.slice(0, 2).map((part) => parseColor(part));
    const invalidPart = parts.find((part, index) => index < 2 && !colors[index].isValid);
    const copy = async (value) => {
        await Clipboard.copy(value);
        await showToast(Toast.Style.Success, t("copiedToast", { val: value }));
    };
    const handlePickScreenColor = () => pickScreenColorWithFeedback((picked) => {
        setInput((prev) => {
            const currentParts = splitColorInputs(prev.trim());
            if (currentParts.length === 1 && parseColor(currentParts[0]).isValid) {
                return `${currentParts[0]} ${picked.hex}`;
            }
            return picked.hex;
        });
    });
    const pairItem = (id, fg, bg, title) => {
        const ratio = calculateContrast(fg.rgb, bg.rgb);
        const ratioText = `${ratio}:1`;
        const suggested = suggestAccessibleColor(fg.rgb, bg.rgb, 4.5);
        return List.Item({
            id,
            title,
            subtitle: t("contrastSub", { ratio: ratioText }),
            icon: Icon.Eye,
            accessories: [{ text: ratingLabel(evaluateRating(ratio)) }],
            detail: List.Item.Detail({ markdown: contrastMarkdown(fg, bg, ratio, suggested) }),
            actions: ActionPanel({ title }, [
                Action({ title: t("copyContrastAction"), icon: Icon.CopyClipboard, onAction: () => copy(ratioText) }),
                ...(suggested
                    ? [
                        Action({
                            title: t("copySuggestedAction", { hex: suggested.hex }),
                            icon: Icon.Checkmark,
                            onAction: () => copy(suggested.hex)
                        })
                    ]
                    : []),
                Action({
                    title: t("swapColorsAction"),
                    icon: Icon.ArrowClockwise,
                    onAction: () => setInput(`${displayHex(bg)} ${displayHex(fg)}`)
                }),
                Action({
                    title: t("pickScreenAction"),
                    icon: Icon.Eye,
                    onAction: handlePickScreenColor
                })
            ])
        });
    };
    let sections;
    let showDetail = true;
    if (parts.length > 2) {
        showDetail = false;
        sections = [List.Section({ title: t("sectionTooMany") }, [List.Item({
                    id: "too-many",
                    title: t("tooManyTitle"),
                    subtitle: t("tooManySub", { count: parts.length }),
                    icon: Icon.ExclamationMark
                })])];
    }
    else if (invalidPart) {
        showDetail = false;
        sections = [List.Section({ title: t("sectionInvalid") }, [List.Item({
                    id: "invalid",
                    title: t("invalidTitle", { input: invalidPart }),
                    subtitle: t("contrastInvalidSub"),
                    icon: Icon.ExclamationMark
                })])];
    }
    else if (colors.length === 2) {
        sections = [List.Section({ title: t("sectionPair") }, [
                pairItem("pair", colors[0], colors[1], t("pairTitle", { fg: displayHex(colors[0]), bg: displayHex(colors[1]) }))
            ])];
    }
    else if (colors.length === 1) {
        const white = parseColor("#FFFFFF");
        const black = parseColor("#000000");
        const fg = colors[0];
        sections = [List.Section({ title: t("sectionSingle", { fg: displayHex(fg) }) }, [
                pairItem("on-white", fg, white, t("onWhiteTitle")),
                pairItem("on-black", fg, black, t("onBlackTitle"))
            ])];
    }
    else {
        sections = [List.Section({ title: t("sectionStart") }, [List.Item({
                    id: "hint",
                    title: t("contrastHintTitle"),
                    subtitle: t("contrastHintSub"),
                    icon: Icon.Eye,
                    detail: List.Item.Detail({ markdown: contrastUsageMarkdown() }),
                    actions: ActionPanel({ title: t("sectionStart") }, [
                        Action({ title: t("pickScreenAction"), icon: Icon.Eye, onAction: handlePickScreenColor })
                    ])
                })])];
    }
    const hasPair = colors.length === 2 && !invalidPart && parts.length <= 2;
    const contrastSummaryText = hasPair
        ? t("pairTitle", { fg: displayHex(colors[0]), bg: displayHex(colors[1]) })
        : colors.length === 1 && !invalidPart
            ? t("sectionSingle", { fg: displayHex(colors[0]) })
            : t("contrastHintTitle");
    return List({
        navigationTitle: t("contrastNavTitle"),
        isShowingDetail: showDetail,
        searchBarPlaceholder: t("contrastSearchPlaceholder"),
        searchText: input,
        onSearchTextChange: (val) => setInput(val),
        filterBar: {
            summaryText: contrastSummaryText,
            actions: [
                {
                    id: "pick-screen-color",
                    title: t("pickScreenAction"),
                    style: "primary",
                    onAction: () => void handlePickScreenColor()
                },
                ...(hasPair
                    ? [
                        {
                            id: "swap-colors",
                            title: t("swapColorsAction"),
                            style: "secondary",
                            onAction: () => setInput(`${displayHex(colors[1])} ${displayHex(colors[0])}`)
                        }
                    ]
                    : [])
            ]
        }
    }, sections);
}
export const commands = {
    "quick-pick-color": quickPickColor,
    "pick-screen-color": PickScreenColorCommand,
    "convert-color": ColorPickerCommand,
    "contrast-check": ContrastCheckCommand
};
export default ColorPickerCommand;
