import React from "@ztools/declarative-ui";
import { Detail, Form, ActionPanel, Action, Icon, Color, showToast, Toast, Clipboard, useNavigation, useLocale, getHostTransport } from "@ztools/declarative-ui";
import { useMemo } from "@ztools/declarative-ui";
import { t } from "./i18n.js";
import { validateJson, formatJson, minifyJson, escapeJson, unescapeJson, sortJsonKeys, jsonToTsInterface, jsonToRustStruct, jsonToGoStruct, extractJsonPaths, fencedCode } from "./logic.js";
import { usePopoutValue } from "./popout-state.js";
import { createCompatFileInputProps } from "./host-compat.js";
let jsonFileSeq = 0;
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function unwrapHostResponse(raw, fallbackError) {
    if (isRecord(raw)) {
        if (raw.success === false || raw.ok === false) {
            const err = raw.error;
            const msg = isRecord(err) ? String(err.message || err.code || fallbackError) : String(err || fallbackError);
            throw new Error(msg);
        }
        if ("data" in raw && raw.data !== undefined) {
            return unwrapHostResponse(raw.data, fallbackError);
        }
    }
    return raw;
}
async function callJsonHostMethod(method, params, unsupportedMsg, fallbackError) {
    const hostTransport = typeof getHostTransport === "function" ? getHostTransport() : null;
    if (hostTransport && typeof hostTransport.call === "function") {
        const raw = await hostTransport.call(method, params);
        return unwrapHostResponse(raw, fallbackError);
    }
    const g = globalThis;
    const methods = g.window?.__ztoolsElectron?.transport?.methods ??
        g.__ztoolsElectron?.transport?.methods ??
        g.window?.ztools?.transport?.methods ??
        g.ztools?.transport?.methods;
    const fn = methods?.[method];
    if (typeof fn === "function") {
        jsonFileSeq = (jsonFileSeq + 1) % 1_000_000;
        const raw = await fn({
            messageId: `json_file_${Date.now()}_${jsonFileSeq}`,
            params
        });
        return unwrapHostResponse(raw, fallbackError);
    }
    const directCall = g.window?.ztools?.transport?.call ?? g.ztools?.transport?.call;
    if (typeof directCall === "function") {
        const raw = await directCall(method, params);
        return unwrapHostResponse(raw, fallbackError);
    }
    throw new Error(unsupportedMsg);
}
async function readTextFileFromHost(filePath) {
    const data = await callJsonHostMethod("filesystem_read_file", { path: filePath, encoding: "utf8" }, t("hostNoReadFile"), t("readFileFailed"));
    if (typeof data === "string")
        return data;
    if (isRecord(data) && typeof data.content === "string")
        return data.content;
    throw new Error(t("readFileInvalid"));
}
const SAMPLE_JSON_DATA = {
    name: "ZTools",
    version: "1.3.0",
    features: ["json-format", "codegen", "validation"],
    config: {
        indent: 2,
        strict: true
    }
};
/** JSONPath 索引在详情页里只展示前 N 项，取值过长时截断（复制动作给全量） */
const PATH_PREVIEW_LIMIT = 15;
const PATH_VALUE_MAX = 60;
/** 等宽字体下的显示宽度：中日韩等全角字符占两格，用于对齐路径列 */
function displayWidth(text) {
    let w = 0;
    for (const ch of text)
        w += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
    return w;
}
function pathIndexBlock(paths) {
    const shown = paths.slice(0, PATH_PREVIEW_LIMIT);
    const width = Math.max(...shown.map((p) => displayWidth(p.path)));
    const lines = shown.map((p) => {
        const value = p.displayValue.length > PATH_VALUE_MAX ? p.displayValue.slice(0, PATH_VALUE_MAX) + "..." : p.displayValue;
        return `${p.path}${" ".repeat(width - displayWidth(p.path))}  ${p.type.padEnd(7)}  ${value}`;
    });
    return `${t("pathIndexHeading", { count: shown.length })}\n${fencedCode(lines.join("\n"), "text")}`;
}
/**
 * 查看转换结果的二级详情页 (展示 JSON、TypeScript、Rust、Go 及 JSONPath)
 */
export function JsonDetailView({ formatted, tsInterface, rustStruct, goStruct, stats, jsonPaths, indent, indentLabel }) {
    useLocale();
    const resolvedIndentLabel = indentLabel ?? (indent === "tab" ? "Tab" : t("indentSpaces", { n: indent ?? 2 }));
    const rustCode = rustStruct || jsonToRustStruct(formatted);
    const goCode = goStruct || jsonToGoStruct(formatted);
    const paths = jsonPaths || extractJsonPaths(formatted);
    // 用户数据可能含 ```（如大模型返回的代码片段），围栏长度按内容动态选择，避免代码块被提前截断
    const markdown = [
        t("detailHeading"),
        t("detailFormatted"),
        fencedCode(formatted, "json"),
        t("detailTs"),
        fencedCode(tsInterface, "typescript"),
        t("detailRust"),
        fencedCode(rustCode, "rust"),
        t("detailGo"),
        fencedCode(goCode, "go"),
        ...(paths.length > 0 ? [pathIndexBlock(paths)] : [])
    ].join("\n\n");
    return (React.createElement(Detail, { markdown: markdown, navigationTitle: t("detailNavTitle"), metadata: stats ? (React.createElement(Detail.Metadata, null,
            React.createElement(Detail.Metadata.Label, { title: t("metaKeys"), text: t("metaKeysVal", { count: stats.keys }), icon: Icon.Key }),
            React.createElement(Detail.Metadata.Label, { title: t("metaDepth"), text: t("metaDepthVal", { depth: stats.depth }), icon: Icon.Pin }),
            React.createElement(Detail.Metadata.Label, { title: t("metaRawSize"), text: `${stats.byteSize} ${stats.byteSize === 1 ? "Byte" : "Bytes"}`, icon: Icon.Document }),
            React.createElement(Detail.Metadata.Label, { title: t("metaMinSize"), text: `${stats.minifiedSize} ${stats.minifiedSize === 1 ? "Byte" : "Bytes"}`, icon: Icon.Minus }),
            React.createElement(Detail.Metadata.Label, { title: t("metaSaved"), text: `${stats.compressionRatio}%`, icon: Icon.Checkmark }),
            React.createElement(Detail.Metadata.Separator, null),
            React.createElement(Detail.Metadata.TagList, { title: t("metaSyntax") },
                React.createElement(Detail.Metadata.TagList.Item, { text: t("metaSyntaxValid"), color: Color.SecondaryText, icon: Icon.Check })))) : undefined, actions: React.createElement(ActionPanel, { title: t("actionsTitle") },
            React.createElement(Action.CopyToClipboard, { title: t("copyFormatted", { indent: resolvedIndentLabel }), content: formatted, icon: Icon.CopyClipboard }),
            React.createElement(Action.CopyToClipboard, { title: t("copyTs"), content: tsInterface, icon: Icon.Code }),
            React.createElement(Action.CopyToClipboard, { title: t("copyRust"), content: rustCode, icon: Icon.Terminal }),
            React.createElement(Action.CopyToClipboard, { title: t("copyGo"), content: goCode, icon: Icon.Globe }),
            React.createElement(Action.CopyToClipboard, { title: t("copyMinified"), content: minifyJson(formatted), icon: Icon.Document }),
            React.createElement(Action.CopyToClipboard, { title: t("copySorted", { indent: resolvedIndentLabel }), content: sortJsonKeys(formatted, indent ?? 2), icon: Icon.List }),
            React.createElement(Action.CopyToClipboard, { title: t("copyEscaped"), content: JSON.stringify(formatted), icon: Icon.Code }),
            paths.length > 0 && (React.createElement(Action.CopyToClipboard, { title: t("copyJsonPaths"), content: paths.map((p) => `${p.path} = ${p.displayValue}`).join("\n"), icon: Icon.List }))) }));
}
/**
 * json-codegen 命令的结果页：只放类型代码，不再重复格式化 JSON
 */
export function JsonCodegenView({ tsInterface, rustStruct, goStruct }) {
    useLocale();
    const markdown = [
        "## TypeScript",
        fencedCode(tsInterface, "typescript"),
        "## Go",
        fencedCode(goStruct, "go"),
        "## Rust (serde)",
        fencedCode(rustStruct, "rust")
    ].join("\n\n");
    return (React.createElement(Detail, { markdown: markdown, navigationTitle: t("codegenNavTitle"), actions: React.createElement(ActionPanel, null,
            React.createElement(Action.CopyToClipboard, { title: t("copyTs"), content: tsInterface, icon: Icon.Code }),
            React.createElement(Action.CopyToClipboard, { title: t("copyGo"), content: goStruct, icon: Icon.Globe }),
            React.createElement(Action.CopyToClipboard, { title: t("copyRust"), content: rustStruct, icon: Icon.Terminal })) }));
}
function describeOutputError(err) {
    if (err instanceof RangeError)
        return t("rangeError");
    return err instanceof Error ? err.message : String(err);
}
const isText = (v) => typeof v === "string";
const isIndentStyle = (v) => v === 2 || v === 4 || v === "tab";
/**
 * JSON 格式化与校验主命令组件
 */
export default function JsonFormatCommand(props = {}) {
    const locale = useLocale();
    // json-codegen 命令：主动作直接生成类型代码并进入代码视图；其余入口是格式化
    const codegen = props?.featureCode === "json-codegen";
    // 输入与缩进风格随「独立窗口」一起带走；带来的值不合法（如旧版本存下的形状）时用默认值
    const [jsonText, setJsonText] = usePopoutValue("jsonText", () => "", isText);
    const [indent, setIndent] = usePopoutValue("indent", () => 2, isIndentStyle);
    const { push } = useNavigation();
    // 只在输入变化时重新校验与推导，避免切换缩进等重渲染时重复解析大段 JSON
    const derived = useMemo(() => {
        const validation = validateJson(jsonText);
        if (!validation.valid)
            return { validation, outputs: null, outputError: undefined };
        try {
            return {
                validation,
                outputError: undefined,
                outputs: {
                    indent2: formatJson(jsonText, 2),
                    indent4: formatJson(jsonText, 4),
                    minified: minifyJson(jsonText),
                    ts: jsonToTsInterface(jsonText),
                    rust: jsonToRustStruct(jsonText),
                    go: jsonToGoStruct(jsonText)
                }
            };
        }
        catch (err) {
            // 极深嵌套时缩进后的文本可能超过字符串上限（RangeError），如实提示而不是让整个页面崩溃
            return { validation, outputs: null, outputError: describeOutputError(err) };
        }
    }, [jsonText, locale]);
    const { validation, outputs, outputError } = derived;
    const unescaped = useMemo(() => (!codegen && jsonText.trim() ? unescapeJson(jsonText) : null), [codegen, jsonText, locale]);
    const handleSortKeys = async () => {
        const res = validateJson(jsonText);
        if (!res.valid) {
            await showToast(Toast.Style.Failure, t("syntaxErrorToast"), res.error);
            return;
        }
        try {
            const sorted = sortJsonKeys(jsonText, indent);
            setJsonText(sorted);
            await Clipboard.copy(sorted);
            await showToast(Toast.Style.Success, t("sortKeysDoneToast"));
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("formatErrorToast"), describeOutputError(err));
        }
    };
    const handleEscape = async () => {
        const res = escapeJson(jsonText);
        if (!res.ok) {
            await showToast(Toast.Style.Failure, t("escapeFailedToast"), res.error);
            return;
        }
        setJsonText(res.value);
        await Clipboard.copy(res.value);
        await showToast(Toast.Style.Success, t("escapeDoneToast"));
    };
    const handleUnescape = async () => {
        const res = unescapeJson(jsonText);
        if (!res.ok) {
            await showToast(Toast.Style.Failure, t("unescapeFailedToast"), res.error);
            return;
        }
        setJsonText(res.value);
        await Clipboard.copy(res.value);
        await showToast(Toast.Style.Success, t("unescapeDoneToast"));
    };
    const handleSubmit = async (values) => {
        const text = typeof values.jsonInput === "string" ? values.jsonInput : jsonText;
        if (!text.trim()) {
            await showToast(Toast.Style.Success, t("emptySubmitTitle"), t("emptySubmitMessage"));
            return;
        }
        const res = validateJson(text);
        if (!res.valid) {
            await showToast(Toast.Style.Failure, t("syntaxErrorToast"), res.error);
            return;
        }
        let fmt, ts, rust, go, paths;
        try {
            fmt = formatJson(text, indent);
            ts = jsonToTsInterface(text);
            rust = jsonToRustStruct(text);
            go = jsonToGoStruct(text);
            paths = extractJsonPaths(text);
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("formatErrorToast"), describeOutputError(err));
            return;
        }
        if (codegen) {
            push(() => React.createElement(JsonCodegenView, { tsInterface: ts, rustStruct: rust, goStruct: go }));
            return;
        }
        await showToast(Toast.Style.Success, t("formatDoneToast"));
        push(() => (React.createElement(JsonDetailView, { formatted: fmt, tsInterface: ts, rustStruct: rust, goStruct: go, stats: res.stats, jsonPaths: paths, indent: indent })));
    };
    const handleLoadClipboard = async () => {
        let text = "";
        try {
            text = await Clipboard.readText();
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("readClipboardFailed"), err instanceof Error ? err.message : String(err));
            return;
        }
        if (!text || !text.trim()) {
            await showToast(Toast.Style.Failure, t("clipboardEmpty"));
            return;
        }
        const res = validateJson(text);
        // 已有输入时只用合法 JSON 覆盖，避免误触把正在编辑的内容换成剪贴板里的无关文字
        if (!res.valid && jsonText.trim() && text !== jsonText) {
            await showToast(Toast.Style.Failure, t("clipboardInvalidKeep"), res.error);
            return;
        }
        setJsonText(text);
        if (res.valid) {
            await showToast(Toast.Style.Success, t("clipboardLoadedValid"));
        }
        else {
            await showToast(Toast.Style.Failure, t("clipboardLoadedInvalid"), res.error);
        }
    };
    const loadJsonFileByPath = async (targetPath) => {
        const trimmed = targetPath.trim();
        if (!trimmed)
            return;
        try {
            const content = await readTextFileFromHost(trimmed);
            setJsonText(content);
            const res = validateJson(content);
            if (res.valid) {
                await showToast(Toast.Style.Success, t("fileLoadedValid"));
            }
            else {
                await showToast(Toast.Style.Failure, t("fileLoadedInvalid"), res.error);
            }
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("readFileFailed"), err instanceof Error ? err.message : String(err));
        }
    };
    const handlePickJsonFile = async () => {
        try {
            const data = await callJsonHostMethod("window_show_open_dialog", {
                title: t("pickJsonFileTitle"),
                properties: ["openFile"],
                filters: [{ name: t("pickJsonFileFilter"), extensions: ["json", "jsonl", "txt"] }]
            }, t("hostNoDialog"), t("readFileFailed"));
            if (!isRecord(data) || data.canceled === true)
                return;
            const firstPath = (Array.isArray(data.filePaths) && typeof data.filePaths[0] === "string" ? data.filePaths[0] : "") ||
                (typeof data.filePath === "string" ? data.filePath : "");
            await loadJsonFileByPath(firstPath);
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("readFileFailed"), err instanceof Error ? err.message : String(err));
        }
    };
    const handleLoadSampleJson = async () => {
        const space = codegen ? 2 : indent === "tab" ? "\t" : indent;
        const sample = JSON.stringify(SAMPLE_JSON_DATA, null, space);
        setJsonText(sample);
        await showToast(Toast.Style.Success, t("sampleLoadedToast"));
    };
    const fileInputProps = createCompatFileInputProps(async (files) => {
        if (files[0])
            await loadJsonFileByPath(files[0]);
    }, {
        extensions: [".json", ".jsonl", ".txt"],
        onTextPaste: (text) => {
            if (text && text.trim()) {
                setJsonText(text);
            }
        }
    });
    return (React.createElement(Form, { ...fileInputProps, navigationTitle: codegen ? t("navTitleCodegen") : t("navTitleMain"), actions: React.createElement(ActionPanel, { title: t("quickActions") },
            React.createElement(Action.SubmitForm, { title: codegen ? t("submitCodegen") : t("submitFormat"), icon: codegen ? Icon.Code : Icon.Eye, onSubmit: handleSubmit }),
            codegen && outputs && (React.createElement(Action.CopyToClipboard, { title: t("copyTs"), content: outputs.ts, icon: Icon.Code })),
            !codegen && outputs && (React.createElement(Action.CopyToClipboard, { title: t("copyIndent2"), content: outputs.indent2, icon: Icon.CopyClipboard })),
            !codegen && outputs && (React.createElement(Action.CopyToClipboard, { title: t("copyIndent4"), content: outputs.indent4, icon: Icon.CopyClipboard })),
            !codegen && outputs && (React.createElement(Action.CopyToClipboard, { title: t("copyMinifiedShort"), content: outputs.minified, icon: Icon.Minus })),
            !codegen && outputs && (React.createElement(Action.CopyToClipboard, { title: t("copyTs"), content: outputs.ts, icon: Icon.Code })),
            outputs && (React.createElement(Action.CopyToClipboard, { title: t("copyRust"), content: outputs.rust, icon: Icon.Terminal })),
            outputs && (React.createElement(Action.CopyToClipboard, { title: t("copyGo"), content: outputs.go, icon: Icon.Globe })),
            !codegen && outputs && (React.createElement(Action, { title: t("sortKeysAction"), icon: Icon.List, onAction: handleSortKeys })),
            !codegen && outputs && (React.createElement(Action, { title: t("escapeAction"), icon: Icon.Code, onAction: handleEscape })),
            !codegen && unescaped?.ok && (React.createElement(Action, { title: t("unescapeAction"), icon: Icon.Document, onAction: handleUnescape })),
            React.createElement(Action, { title: t("pasteClipboard"), icon: Icon.Clipboard, shortcut: { modifiers: ["ctrl", "shift"], key: "v" }, onAction: handleLoadClipboard }),
            React.createElement(Action, { title: t("pickJsonFile"), icon: Icon.Folder, shortcut: { modifiers: ["ctrl"], key: "o" }, onAction: handlePickJsonFile }),
            React.createElement(Action, { title: t("loadSampleJson"), icon: Icon.Document, onAction: handleLoadSampleJson })) },
        React.createElement(Form.TextArea, { id: "jsonInput", title: t("inputTitle"), placeholder: codegen ? t("inputPlaceholderCodegen") : t("inputPlaceholderMain"), value: jsonText, autoFocus: true, onChange: (val) => setJsonText(val), error: outputError
                ? outputError
                : validation.valid || !jsonText.trim()
                    ? undefined
                    : validation.errorInfo
                        ? t("errorPosition", { line: validation.errorInfo.line, column: validation.errorInfo.column, message: validation.errorInfo.message })
                        : validation.error }),
        !codegen && React.createElement(Form.Dropdown, { id: "indentType", title: t("indentStyleTitle"), value: String(indent), onChange: (v) => setIndent(v === "tab" ? "tab" : v === "4" ? 4 : 2) },
            React.createElement(Form.Dropdown.Item, { title: t("indent2Item"), value: "2" }),
            React.createElement(Form.Dropdown.Item, { title: t("indent4Item"), value: "4" }),
            React.createElement(Form.Dropdown.Item, { title: t("indentTabItem"), value: "tab" }))));
}
export const commands = {
    "json-beautify": () => JsonFormatCommand(),
    "json-codegen": () => JsonFormatCommand({ featureCode: "json-codegen" })
};
