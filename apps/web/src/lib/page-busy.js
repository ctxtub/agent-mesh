// 页面上有没有不能打断的事：没写完的内容、正在进行的通话。自动刷新、自动跳去登录之前先问它。
const holds = new Set()

/** 登记一个检查函数，返回 true 表示现在不能打断；返回值用来撤销登记。 */
export function holdPage(check) {
  holds.add(check)
  return () => holds.delete(check)
}

const FIELDS = 'textarea, input:not([type="checkbox"], [type="radio"], [type="hidden"], [type="file"])'

export const pageBusy = (doc = document) => [...holds].some((check) => check()) || [...doc.querySelectorAll(FIELDS)].some((field) => field.value.trim() !== '')
