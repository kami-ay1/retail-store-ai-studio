import { ref } from 'vue'

/** 页面错误与操作结果的统一通知。 */
export const notice = ref<{ text: string; type: 'error' | 'success' } | null>(null)

let successTimer: ReturnType<typeof setTimeout> | undefined

/** 成功提示只在真实接口完成后触发，短暂展示后自动关闭；错误提示保留到用户手动关闭。 */
export function notifySuccess(text: string) {
  notice.value = { text, type: 'success' }
  if (successTimer) clearTimeout(successTimer)
  successTimer = setTimeout(() => {
    successTimer = undefined
    if (notice.value?.type === 'success' && notice.value.text === text) notice.value = null
  }, 4000)
}
