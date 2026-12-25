import { watch } from "vue";
import { t } from "@/i18n";
import { closeAllConfirms, showInAppConfirm } from "./useDeclarativeStack.js";

/**
 * 表单防误关：从列表等页面打开的表单里，用户打了字还没保存就要离开时，先问一次。
 *
 * - 只管用户主动离开（Esc、返回、弹出独立窗口、跳到别的页面）；插件自己调用 pop() 关闭表单不经过这里
 * - 根页面就是表单的插件（如 JSON 格式化）随用随走，没有「保存」这一步，不问
 * - 提交后表单还开着就当作没保存成功，弹过成功提示的除外（如「命令已复制」）。插件报错的方式很多
 *   （失败提示、字段报错、写在说明文字里），宿主认不全；成功只有关闭表单和成功提示两种，所以只认成功
 *
 * @param {object} options
 * @param {() => object|null} options.getForm 需要保护的表单组件实例；当前是根页面或不是表单时返回 null
 * @param {import("vue").Ref<Array>} options.stack 导航栈
 * @param {import("vue").Ref<Array>} options.toasts 正在显示的提示（同一时间最多一条）
 */
export function useUnsavedFormGuard({ getForm, stack, toasts }) {
  // 最近一次提交 { form, saving }，等到成功或失败提示后清掉
  let lastSubmit = null;
  let asking = false;

  /**
   * 执行动作前调用，返回动作结束时要调用的函数。
   * 提交之后又执行了别的动作就不再等结果：它弹的成功提示（如「已生成密码」）不能算作保存成功
   */
  function beginAction(isSubmit) {
    const form = isSubmit ? getForm() : null;
    const submit = form ? { form, saving: true } : null;
    lastSubmit = submit;
    form?.markSubmitted();
    return () => {
      if (submit) submit.saving = false;
    };
  }

  watch(
    () => [toasts.value[0]?.id, toasts.value[0]?.style],
    ([, style]) => {
      if (!lastSubmit || (style !== "SUCCESS" && style !== "FAILURE")) return;
      if (style === "SUCCESS") lastSubmit.form.markSaved();
      lastSubmit = null;
    }
  );

  // 确认框开着时表单被插件关掉（例如保存刚好完成）：问题已经不成立，一并收起
  watch(
    () => stack.value[stack.value.length - 1],
    () => {
      if (asking) closeAllConfirms();
    }
  );

  async function askDiscard(form) {
    asking = true;
    const discard = await showInAppConfirm({
      title: t("declarative.discard.title"),
      message: t("declarative.discard.message"),
      primaryAction: { title: t("declarative.discard.confirm"), style: "destructive" },
      dismissAction: { title: t("declarative.discard.cancel") }
    });
    asking = false;
    if (discard) {
      // 已经同意放弃：弹出独立窗口等分两步离开的操作，第二步不再重复问
      form.markSubmitted();
      form.markSaved();
    } else {
      // 继续编辑：光标回到刚才打字的地方（确认框打开时直接聚焦按钮，关闭后不会自己归还焦点）
      form.focusLastEdited();
    }
    return discard;
  }

  /**
   * 离开当前页面前调用。不需要问时直接返回 true；需要问时返回 Promise，结果为用户是否放弃。
   * 已经在问时返回 false：这一次离开不执行，避免确认后连退两层
   */
  function confirmLeave() {
    if (asking) return false;
    const form = getForm();
    if (!form) return true;
    // 保存进行中：已经交出去的内容不算，之后又打的字才算
    const saving = lastSubmit?.form === form && lastSubmit.saving;
    return form.hasUnsavedText(saving) ? askDiscard(form) : true;
  }

  return { beginAction, confirmLeave };
}
