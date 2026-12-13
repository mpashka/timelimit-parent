// @tag:screen-remarks

/**
 * Задача, которой принадлежит экран: замечание, оставленное карандашом на показе, ложится файлом в
 * её каталог. Экрана здесь нет — замечание едет в `FEEDBACK_TASK`.
 */
export const SCREEN_TASK: Record<string, string> = {
  header: 'tim-95',
  nav: 'tim-95',
  requests: 'tim-95',
  notify: 'tim-95',
  'view/categories': 'tim-95',
  'view/apps': 'tim-95',
  'view/devices': 'tim-95',
  'view/devices/apps': 'tim-95',
  'manage/sites': 'tim-18',
  family: 'tim-136',
  signin: 'tim-34',
  join: 'tim-29'
}

/** «Веб-админка в ежедневную работу» — задача, заведённая под отзывы владельца об админке. */
export const FEEDBACK_TASK = 'tim-70'

export function remarkOf (screen: string): string {
  return `${SCREEN_TASK[screen] ?? FEEDBACK_TASK}/${screen}`
}
