/**
 * 中文数字与人民币大写的静态汉字表与解析规则（纯数据，不含界面与报错文案）
 */
export const LOWER_DIGITS = Object.freeze(["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"]);
export const UPPER_DIGITS = Object.freeze(["零", "壹", "贰", "叁", "肆", "伍", "陆", "柒", "捌", "玖"]);
export const LOWER_SMALL_UNITS = Object.freeze(["", "十", "百", "千"]);
export const UPPER_SMALL_UNITS = Object.freeze(["", "拾", "佰", "仟"]);
export const GROUP_UNITS = Object.freeze(["", "万", "亿", "兆"]);
export const CN_ZERO = "零";
export const CN_POINT = "点";
export const CN_NEGATIVE = "负";
export const CN_RMB_PREFIX = "人民币";
export const CN_YUAN = "元";
export const CN_YUAN_FORMAL = "圆";
export const CN_JIAO = "角";
export const CN_FEN = "分";
export const CN_WHOLE = "整";
export const CN_WHOLE_ALT = "正";
/** 小写读法里开头的“一十”读作“十” */
export const CN_LEADING_ONE_TEN = "一十";
/** 解析用：归一化后的小写数字 → 数值 */
export const PARSE_DIGITS = Object.freeze({
    零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9
});
export const SMALL_UNIT_VALUES = Object.freeze({
    十: 10n, 百: 100n, 千: 1000n
});
export const LARGE_UNIT_VALUES = Object.freeze({
    万: 10000n, 亿: 100000000n, 兆: 1000000000000n
});
/** 大写、繁体、异体字统一归一化为小写简体 */
export const NORMALIZE_MAP = Object.freeze({
    〇: "零", 壹: "一", 贰: "二", 貳: "二", 貮: "二", 两: "二", 兩: "二", 叁: "三", 參: "三",
    肆: "四", 伍: "五", 陆: "六", 陸: "六", 柒: "七", 捌: "八", 玖: "九",
    拾: "十", 佰: "百", 仟: "千", 萬: "万", 億: "亿", 點: "点",
    圆: "元", 圓: "元", 負: "负", 正: "整"
});
/** 归一化后的整数部分只能包含这些字 */
export const CN_INTEGER_RE = /^[零一二三四五六七八九十百千万亿兆]+$/;
/** 是否带十百千万亿兆单位 */
export const CN_HAS_UNIT_RE = /[十百千万亿兆]/;
/** 只由数字组成（小数部分、逐位写法） */
export const CN_DIGITS_ONLY_RE = /^[零一二三四五六七八九]+$/;
/** 是否为票据金额写法（含元角分整） */
export const CN_TICKET_MARK_RE = /[元角分整]/;
/** 票据金额：[整数][元][N角][零N分][整] */
export const CN_TICKET_RE = /^([零一二三四五六七八九十百千万亿兆]+)?(元)?(?:([零一二三四五六七八九])角)?(?:零?([零一二三四五六七八九])分)?(整)?$/;
/** 大写金额视图里的中文输入示例（中文界面才显示） */
export const CHINESE_INPUT_EXAMPLES = Object.freeze([
    "壹万贰仟叁佰肆拾伍元陆角柒分",
    "三千五百二十点五",
    "三百五"
]);
